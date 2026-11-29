const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const MODEL_API_URL = (process.env.MODEL_API_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");
const INDEX_PATH = path.join(__dirname, "public", "index.html");

const MAX_BODY_BYTES = 15 * 1024 * 1024;
const GRID_RES = 0.5;
const ADM4_RE = /^\d{2}\.\d{2}\.\d{2}\.\d{4}$/;

function sendJson(res, status, data) {
  const payload = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function snapToCentre(lat, lon) {
  const latC = Math.floor(lat / GRID_RES) * GRID_RES + GRID_RES / 2;
  const lonC = Math.floor(lon / GRID_RES) * GRID_RES + GRID_RES / 2;
  return { lat: Number(latC.toFixed(2)), lon: Number(lonC.toFixed(2)) };
}

function formatCellId(lat, lon) {
  const sign = lat >= 0 ? "+" : "";
  return `lat${sign}${lat.toFixed(2)}_lon${lon.toFixed(2)}`;
}

function yyyymmdd(date) {
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

function doyToIso(year, doy) {
  const d = new Date(Date.UTC(year, 0, doy));
  return d.toISOString().slice(0, 10);
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function proxyJson(res, targetUrl, { method = "GET", body = null, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers: body !== null ? { "Content-Type": "application/json" } : undefined,
      body,
      signal: controller.signal,
    });
    const text = await upstream.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    return sendJson(res, upstream.status, parsed);
  } catch (err) {
    const isTimeout = err.name === "AbortError";
    return sendJson(res, 502, {
      error: isTimeout ? "Model API timed out" : "Model API unreachable",
      detail: err.message,
      target: targetUrl,
    });
  } finally {
    clearTimeout(timer);
  }
}

function parseNasaPowerCsv(csvText, daysLimit) {
  const lines = csvText.split(/\r?\n/);
  const headerIdx = lines.findIndex((line) => line.startsWith("YEAR,"));
  if (headerIdx === -1) {
    throw new Error("Unexpected NASA POWER CSV format (missing YEAR header)");
  }
  const cols = lines[headerIdx].split(",").map((c) => c.trim());
  const idx = Object.fromEntries(cols.map((c, i) => [c, i]));
  const required = ["YEAR", "DOY", "T2M", "T2M_MAX", "T2M_MIN", "RH2M", "PRECTOTCORR", "WS2M", "GWETTOP"];
  for (const key of required) {
    if (idx[key] === undefined) {
      throw new Error(`Missing column ${key} in NASA POWER response`);
    }
  }

  const rows = [];
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split(",");
    const year = Number(parts[idx.YEAR]);
    const doy = Number(parts[idx.DOY]);
    const vals = {
      tmean: Number(parts[idx.T2M]),
      tmax: Number(parts[idx.T2M_MAX]),
      tmin: Number(parts[idx.T2M_MIN]),
      rh: Number(parts[idx.RH2M]),
      prcp: Number(parts[idx.PRECTOTCORR]),
      wind: Number(parts[idx.WS2M]),
      gwettop: Number(parts[idx.GWETTOP]),
    };

    const invalid = !Number.isFinite(year) || !Number.isFinite(doy) ||
      Object.values(vals).some((v) => !Number.isFinite(v) || v <= -990);
    if (invalid) continue;

    rows.push({
      date: doyToIso(year, doy),
      tmean: Number(vals.tmean.toFixed(2)),
      tmax: Number(vals.tmax.toFixed(2)),
      tmin: Number(vals.tmin.toFixed(2)),
      rh: Number(clamp(vals.rh, 0, 100).toFixed(2)),
      prcp: Number(Math.max(0, vals.prcp).toFixed(2)),
      wind: Number(Math.max(0, vals.wind).toFixed(2)),
      gwettop: Number(clamp(vals.gwettop, 0, 1).toFixed(4)),
    });
  }

  return rows.slice(-daysLimit);
}

function parseEndDate(param) {
  const endDate = param ? new Date(`${param}T00:00:00Z`) : new Date();
  if (Number.isNaN(endDate.getTime())) {
    throw new Error("Invalid end date, expected YYYY-MM-DD");
  }
  endDate.setUTCHours(0, 0, 0, 0);
  return endDate;
}

async function handleNasaPower(url, res) {
  const rawLat = Number(url.searchParams.get("lat") ?? -2.25);
  const rawLon = Number(url.searchParams.get("lon") ?? 113.75);
  const peatFrac = clamp(Number(url.searchParams.get("peat_frac") ?? 50), 0, 100);
  const days = clamp(Math.round(Number(url.searchParams.get("days") ?? 120)), 30, 400);

  if (!Number.isFinite(rawLat) || rawLat < -90 || rawLat > 90 || !Number.isFinite(rawLon) || rawLon < -180 || rawLon > 180) {
    return sendJson(res, 400, { error: "Invalid lat/lon coordinates" });
  }

  const centre = snapToCentre(rawLat, rawLon);
  let endDate;
  try {
    endDate = parseEndDate(url.searchParams.get("end"));
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
  // Fetch extra buffer days because NASA POWER daily values lag by ~2-5 days.
  const startDate = new Date(endDate.getTime() - (days + 14) * 86400000);

  const query = new URLSearchParams({
    parameters: "T2M,T2M_MAX,T2M_MIN,RH2M,PRECTOTCORR,WS2M,GWETTOP",
    community: "AG",
    longitude: centre.lon.toFixed(2),
    latitude: centre.lat.toFixed(2),
    start: yyyymmdd(startDate),
    end: yyyymmdd(endDate),
    format: "CSV",
  });

  const nasaUrl = `https://power.larc.nasa.gov/api/temporal/daily/point?${query.toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const resp = await fetch(nasaUrl, { signal: controller.signal });
    if (!resp.ok) {
      return sendJson(res, 502, { error: `NASA POWER returned ${resp.status}` });
    }
    const csvText = await resp.text();
    const history = parseNasaPowerCsv(csvText, days);
    if (history.length === 0) {
      return sendJson(res, 502, { error: "NASA POWER returned no complete daily rows for range" });
    }
    return sendJson(res, 200, {
      source: "NASA POWER",
      snapped_from: { lat: rawLat, lon: rawLon },
      cell: {
        cell_id: formatCellId(centre.lat, centre.lon),
        lat: centre.lat,
        lon: centre.lon,
        peat_frac: peatFrac,
        history,
      },
    });
  } catch (err) {
    return sendJson(res, 502, { error: "Failed to fetch NASA POWER", detail: err.message });
  } finally {
    clearTimeout(timer);
  }
}

function generateSyntheticCell(lat, lon, peatFrac, days, scenario, endDate) {
  const centre = snapToCentre(lat, lon);
  const startMs = endDate.getTime() - days * 86400000;
  const history = [];

  // Deterministic pseudo-random generator for reproducible test payloads.
  let seed = 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  for (let i = 0; i < days; i += 1) {
    const date = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    const progress = i / Math.max(1, days - 1);
    const noise = (nextRand() - 0.5) * 2;

    let tmean = 26.8 + noise * 0.9;
    let rh = 83 + noise * 4;
    let prcp = nextRand() < 0.45 ? nextRand() * 14 : 0;
    let wind = 1.1 + nextRand() * 0.9;
    let gwettop = 0.85 + noise * 0.04;

    if (scenario === "dry") {
      // Simulate progressive El Nino drying over the window.
      tmean += progress * 3.8;
      rh -= progress * 26;
      prcp = i > days - 45 ? (nextRand() < 0.05 ? 0.4 : 0) : (nextRand() < 0.25 ? nextRand() * 5 : 0);
      wind += progress * 1.1;
      gwettop = 0.82 - progress * 0.48 + noise * 0.02;
    } else if (scenario === "wet") {
      tmean -= 1.0;
      rh += 6;
      prcp = nextRand() < 0.7 ? 4 + nextRand() * 22 : 0.5;
      gwettop = 0.92 + noise * 0.03;
    }

    const tmax = tmean + 4.2 + Math.abs(noise) * 1.2;
    const tmin = tmean - 3.6 - Math.abs(noise) * 0.8;

    history.push({
      date,
      tmean: Number(tmean.toFixed(2)),
      tmax: Number(tmax.toFixed(2)),
      tmin: Number(tmin.toFixed(2)),
      rh: Number(clamp(rh, 20, 100).toFixed(2)),
      prcp: Number(Math.max(0, prcp).toFixed(2)),
      wind: Number(Math.max(0, wind).toFixed(2)),
      gwettop: Number(clamp(gwettop, 0.05, 1).toFixed(4)),
    });
  }

  return {
    source: `synthetic:${scenario}`,
    cell: {
      cell_id: formatCellId(centre.lat, centre.lon),
      lat: centre.lat,
      lon: centre.lon,
      peat_frac: peatFrac,
      history,
    },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = await fs.readFile(INDEX_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    } catch (err) {
      return sendJson(res, 500, { error: "Failed to read index.html", detail: err.message });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const upstream = await fetch(`${MODEL_API_URL}/health`, { signal: controller.signal });
      const modelHealth = await upstream.json();
      return sendJson(res, upstream.ok ? 200 : 502, {
        interface: "ok",
        model_api_url: MODEL_API_URL,
        model_api: modelHealth,
      });
    } catch (err) {
      return sendJson(res, 502, {
        interface: "ok",
        model_api_url: MODEL_API_URL,
        model_api: { status: "unreachable", detail: err.message },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  if (req.method === "GET" && url.pathname === "/api/model/info") {
    return proxyJson(res, `${MODEL_API_URL}/api/v1/model/info`);
  }

  if (req.method === "GET" && url.pathname === "/api/bmkg/forecast") {
    const adm4 = (url.searchParams.get("adm4") || "").trim();
    if (!ADM4_RE.test(adm4)) {
      return sendJson(res, 400, { error: "adm4 must match XX.XX.XX.XXXX (example: 31.71.03.1001)" });
    }
    return proxyJson(res, `${MODEL_API_URL}/api/v1/bmkg/forecast?adm4=${encodeURIComponent(adm4)}`, {
      timeoutMs: 20000,
    });
  }

  if (req.method === "GET" && url.pathname === "/api/test-data/nasa-power") {
    return handleNasaPower(url, res);
  }

  if (req.method === "GET" && url.pathname === "/api/test-data/synthetic") {
    const lat = Number(url.searchParams.get("lat") ?? -2.25);
    const lon = Number(url.searchParams.get("lon") ?? 113.75);
    const peatFrac = clamp(Number(url.searchParams.get("peat_frac") ?? 50), 0, 100);
    const days = clamp(Math.round(Number(url.searchParams.get("days") ?? 120)), 30, 400);
    const scenario = ["normal", "dry", "wet"].includes(url.searchParams.get("scenario"))
      ? url.searchParams.get("scenario")
      : "normal";

    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      return sendJson(res, 400, { error: "Invalid lat/lon coordinates" });
    }
    let endDate;
    try {
      endDate = parseEndDate(url.searchParams.get("end"));
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    return sendJson(res, 200, generateSyntheticCell(lat, lon, peatFrac, days, scenario, endDate));
  }

  if (req.method === "POST" && url.pathname === "/api/predict") {
    try {
      const raw = await readBody(req);
      JSON.parse(raw); // Fail fast on malformed JSON before forwarding.
      return proxyJson(res, `${MODEL_API_URL}/api/v1/predict`, {
        method: "POST",
        body: raw,
        timeoutMs: 120000,
      });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { error: err.message });
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`aol-ai-interface running at http://${HOST}:${PORT} (model API: ${MODEL_API_URL})`);
});
