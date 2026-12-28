# cpTimer Modal Cloud Service (Vision + CFOP Analysis Engine)

Runs **only** the camera vision models (NVIDIA T4 GPU via `onnxruntime-gpu`), the native C++17 observation fitter + legal-move decoder (`cptimer_cloud`), and the native C++17 CFOP analysis engine (`cfop`).

No database, no user accounts, no UI — uploaded clips live only in an ephemeral temp file deleted immediately after decoding.

## Deploy on Modal (one-time)

```sh
pip install modal
modal setup
modal deploy cloud/modal_app.py
```

Modal prints your endpoint URL, e.g.:

```
https://av-01--cptimer-vision-api-api.us-east.modal.run
```

## Measured Live Smoke Test (T4 CUDA, 1 s / 20-frame clip)

- `GET /health` (cold): **3.45 s**
- `POST /v1/cfop` (warm, missed OLL-skip review): **0.60 s**
- `POST /v1/reconstruct` (1st CUDA load, 20 blank frames): **4.26 s** (`modelLoadMs: 1394.5`, `inferenceMs: 1469.6`, `providers: ['CUDAExecutionProvider', 'CPUExecutionProvider']`)
- `POST /v1/reconstruct` (warm T4, 20 blank frames): **0.69 s** round-trip (`totalMs: 209.2`, `inferenceMs: 141.5`, `decodeMs: 11.5`, `solveMs: 7.6`)

*(Blank frames only trigger `bbox` detection, not `pose` + full move search—test with a real filmed 3×3 solve to measure full end-to-end latency.)*

## Optional Auth & CORS

```sh
modal secret create cptimer-cloud \
  CPTIMER_API_TOKEN="your-random-secret" \
  CPTIMER_ALLOWED_ORIGINS="https://your-site.example,http://localhost:5174"
```

Attach `secrets=[modal.Secret.from_name("cptimer-cloud")]` in `@app.function(...)` if you want Bearer authentication enforced on `POST /v1/reconstruct` and `POST /v1/cfop`.

## Connect the Website

1. Open cpTimer → **Settings → Vision → Cloud GPU (Modal)**.
2. Enable **Use cloud GPU (Modal)** (explicit opt-in; local WebGPU/WASM remains the default when off).
3. Paste your Modal endpoint URL (and Bearer token if configured), then tap **Test connection**.
4. Record a 3×3 solve as usual — the website uploads the clip to `/v1/reconstruct`, saves the verified timeline, and uses `/v1/cfop` for CFOP decision reviews (grades, alternatives, missed OLL-skip/EO, cross minimum).

## Endpoints

- `GET /health` → service status & GPU tier
- `POST /v1/reconstruct` → multipart (`video`, `scramble`, `startMs`, `stopMs`, `topFace`, `frontFace`, `sampleFps`, `analyzeCfop`, `twoLook`)
- `POST /v1/cfop` → JSON (`{ state, moves, cross, twoLook }`)
