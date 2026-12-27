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
https://<your-user>--cptimer-vision-api-api.modal.run
```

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
