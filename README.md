# aol-ai-interface (Test FE + BE)

Temporary plain-HTML frontend and zero-dependency Node.js backend proxy for testing `aol-ai-model` (`peatfire.api`) in a browser before building the full Next.js application.

## Why This Exists

- `aol-ai-model` exposes a FastAPI server (`http://127.0.0.1:8000`) without CORS headers, and `POST /api/v1/predict` requires **90–365 consecutive days** of daily weather history per 0.5° grid cell.
- `aol-ai-interface` (`http://127.0.0.1:3000`) serves a plain HTML test console, proxies all model API endpoints (avoiding CORS), and provides helper endpoints to fetch live **NASA POWER** history or generate **synthetic** weather data with one click.

---

## Prerequisites

- **Node.js** `>= 20` (tested on `v22.22.2`; uses built-in `http` and `fetch`, so no `npm install` is needed)
- **Python** `3.12` with `aol-ai-model` cloned alongside this repo (e.g. `..\aol-ai-model`)

If `aol-ai-model\.venv` has not been set up yet:

```powershell
cd ..\aol-ai-model
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

---

## Running Locally

Open **2 terminals**:

### Terminal 1 — Start the AI Model API (`aol-ai-model`)

```powershell
cd ..\aol-ai-model
.\.venv\Scripts\Activate.ps1
uvicorn peatfire.api:app --app-dir src --host 127.0.0.1 --port 8000
```

Wait until Uvicorn prints that startup is complete (Swagger docs are also available at `http://127.0.0.1:8000/docs`).

### Terminal 2 — Start the Test Interface (`aol-ai-interface`)

```powershell
cd ..\aol-ai-interface
npm start
```

Open **`http://127.0.0.1:3000`** in your browser.

---

## How to Test in the Web UI

### 1. Check Server & Model Status
1. On page load, `GET /api/health` runs automatically. Confirm it shows:
   - `OK (HTTP 200) — model_loaded: true`
2. Click **`Fetch /api/model/info`** to inspect model version (`v1`), validation/test metrics, the active alert rule (`p_hotspot_5d >= 0.3324`), and known caveats.

### 2. Test Prediction with Real Weather Data (NASA POWER)
1. Pick a **Preset** (e.g., `Palangka Raya`, `Sampit`, `Kapuas`, `Sintang`) or enter custom `Lat`, `Lon`, and `Peat %`.
2. Keep **`Days`** at `365` (recommended by the model; `< 90` days triggers an unreliability warning, `90–364` days triggers a stability warning).
3. Choose an **`End Date`**:
   - **`Today`**: pulls recent weather (during wet season, predictions will typically be `Low`).
   - **`2023-09-30 (El Nino)`** or **`2019-09-20 (El Nino)`**: pulls real historical dry-season NASA POWER data so you can verify how the model flags elevated risk and alerts on real fire-season conditions.
4. Click:
   - **`Load Live NASA POWER (1 Cell)`** to fetch 1 cell, or
   - **`Load All 4 Presets (NASA POWER)`** to fetch all 4 Kalimantan presets at once (batch test).
5. The JSON payload appears in the **Step B** `<textarea>` (you can inspect or edit values manually).
6. Click **`Run Predict (POST /api/predict)`**.

### 3. Test Prediction Offline / Edge Cases (Synthetic)
If NASA POWER is slow/offline, or you want to test extreme scenarios:
1. Select a **Synthetic Scenario**:
   - `normal` — typical baseline Kalimantan weather
   - `dry` — progressive 45-day drought / El Niño drying (triggers `Critical` / `alert: true`)
   - `wet` — heavy rainfall / high soil moisture
2. Click **`Generate Synthetic (1 Cell)`** or **`Generate All 4 Presets (Synthetic)`**.
3. Click **`Run Predict (POST /api/predict)`**.

### 4. Reading the Prediction Output
For each cell in `predictions`:
- **`risk_class_t_plus_3` (M1)**: Drought Code risk class at `t+3` (`Low`, `Medium`, `High`, `Critical`).
- **`risk_level`**: Officer display label (`Rendah`, `Sedang`, `Tinggi` — `High` and `Critical` are merged into `Tinggi`).
- **`p_hotspot_5d` (M2)**: Calibrated probability (`0`–`1`) of a MODIS hotspot (confidence `>= 30`) in the next 1–5 days.
- **`alert`**: `true` when `p_hotspot_5d >= 0.3324`.
- **`top_drivers`**: Top 3 SHAP features influencing `p_hotspot_5d` (`raises` or `lowers`).
- **`forecast` (M3)**: 5-day predicted `dc` (Drought Code) and `gwettop` (surface soil wetness `0`–`1`).
- **`warnings`**: Non-empty if history is `< 365` days.

### 5. Test BMKG Village Forecast (Display Only)
1. Enter a BMKG village code (`adm4`, format `XX.XX.XX.XXXX`), for example:
   - `62.71.01.1001` (Pahandut, Palangka Raya)
   - `31.71.03.1001` (Kemayoran, Jakarta Pusat)
2. Click **`Fetch BMKG Forecast`** to verify the 3-hourly forecast table and BMKG attribution text.
   - Note: BMKG forecast is for **display only** and is never sent into `/api/predict`.

---

## Testing via CLI (`PowerShell` / `curl`)

With both servers running:

```powershell
# 1. Health check
Invoke-RestMethod http://127.0.0.1:3000/api/health

# 2. Fetch 365 days of 2023 El Nino NASA POWER data and run prediction
$data = Invoke-RestMethod "http://127.0.0.1:3000/api/test-data/nasa-power?lat=-2.25&lon=113.75&peat_frac=65&days=365&end=2023-09-30"
$body = @{ cells = @($data.cell) } | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/predict" -ContentType "application/json" -Body $body | ConvertTo-Json -Depth 6

# 3. Test offline dry synthetic scenario
$synth = Invoke-RestMethod "http://127.0.0.1:3000/api/test-data/synthetic?lat=-2.25&lon=113.75&peat_frac=65&days=365&scenario=dry"
$synthBody = @{ cells = @($synth.cell) } | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/predict" -ContentType "application/json" -Body $synthBody | ConvertTo-Json -Depth 6
```

---

## API Reference (`aol-ai-interface`)

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Plain HTML test console ([public/index.html](public/index.html)) |
| `GET` | `/api/health` | Interface status + proxies `GET /health` from `aol-ai-model` |
| `GET` | `/api/model/info` | Proxies `GET /api/v1/model/info` |
| `GET` | `/api/bmkg/forecast?adm4=...` | Validates `adm4` and proxies `GET /api/v1/bmkg/forecast` |
| `GET` | `/api/test-data/nasa-power` | Query: `lat`, `lon`, `peat_frac`, `days` (`30`–`400`), `end` (`YYYY-MM-DD`) |
| `GET` | `/api/test-data/synthetic` | Query: `lat`, `lon`, `peat_frac`, `days`, `scenario` (`normal`\|`dry`\|`wet`), `end` |
| `POST` | `/api/predict` | Proxies `POST /api/v1/predict` (up to `500` cells) |

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port for `aol-ai-interface` |
| `HOST` | `127.0.0.1` | Bind address for `aol-ai-interface` |
| `MODEL_API_URL` | `http://127.0.0.1:8000` | Base URL of the running `aol-ai-model` FastAPI server |

## Troubleshooting

- **`Model API unreachable` (HTTP 502):** Make sure Terminal 1 (`uvicorn peatfire.api:app ...`) is running on `127.0.0.1:8000` before testing.
- **`history X days; 365 recommended` warning:** Increase `Days` to `365` before loading test data.
- **NASA POWER timeout or missing recent days:** NASA POWER lags by ~2–5 days; `server.js` automatically fetches a 14-day buffer and skips incomplete `-999` rows. If NASA POWER is temporarily unreachable, use **Generate Synthetic** to test offline.
- **BMKG returns `400` or `502`:** Verify the `adm4` code matches `XX.XX.XX.XXXX` (e.g., `31.71.03.1001`) and that `api.bmkg.go.id` is reachable from your network.
