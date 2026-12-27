# Optional Cloud Reconstruction — Architecture & Benchmark Plan

> **Status:** Design & benchmark scaffold only. No paid cloud backend is deployed; local/offline reconstruction remains the default.

## Privacy & Consent Requirements

1. **Explicit opt-in only:** On-device/local reconstruction stays the default. Nothing is uploaded unless the user explicitly opts in per-session or per-solve.
2. **Separate consent:** Processing consent (temporarily reconstructing a single clip) is kept strictly separate from any retention or model-training consent.
3. **Immediate deletion:** Uploaded clips are held only in ephemeral scratch storage for the duration of inference and deleted immediately after the move timeline is returned.
4. **No silent fallbacks:** If a cloud job fails or is cancelled, preserve the recorded time and show the failure rather than fabricating a solution.

## Reducing Upload Latency (biggest real-world win)

On mobile data, uploading a raw 10–20 MB 720p clip can easily exceed the entire GPU inference time:
- Trim strictly to `[startMs - 150, stopMs + 300]` before uploading.
- Downscale to **≤ 720 px** long side and encode compactly (e.g. 20–30 fps H.264/HEVC) so a 15 s solve is closer to ~2–5 MB.
- For low-end devices, consider shipping sampled frames or key-window crops once measured.

## Provider Ranking (Speed + Cost)

*(All non-Colab timings are estimates until measured with `scripts/modal_worker.py`.)*

| Rank | Platform | Cold start (from 0) | Active GPU rate (approx.) | Best use |
| --- | --- | --- | --- | --- |
| 1 | **Modal (L4 / T4)** | ~2–6 s | T4 ~$0.000150/s, L4 ~$0.000206/s (+ CPU/RAM; $30/mo credit) | Best scale-to-zero starting point |
| 2 | **Azure Container Apps (Serverless T4)** | ~10–30+ s | T4 ~$0.000073–0.000090/s (+ vCPU/RAM) | Cheapest major-cloud serverless T4 |
| 3 | **AWS EC2 `g6.xlarge` / `g4dn.xlarge`** | 0 s (warm) | L4 ~$0.80/hr, T4 ~$0.53/hr (Spot cheaper) | Fastest guaranteed steady-state |
| 4 | **Google Cloud Run (L4)** | ~5–15 s | L4 ~$0.0001867/s (+ vCPU/RAM) | Clean serverless L4 on GCP |
| 5 | **RunPod Serverless (T4 / L4)** | ~5–20 s | T4 ~$0.58–0.75/hr, L4 ~$0.69–0.75/hr | Standard Docker Flex workers |
| 6 | **AWS Lambda Managed Instances (GPU)** | ~1–3+ min | EC2 On-Demand + 9.75% fee | Avoid for interactive scale-to-zero |
| — | **CPU VPS (Hetzner / Oracle Free)** | 0 s | $0–€5.50/mo | API, queue & C++17 CFOP engine only |

## Repo Measured Baselines

- **Colab T4** (`README.md`): `bbox` **8.6 ms** + `pose` **7.0 ms** = **15.6 ms/frame (~64 fps)**; real 2,227-frame clip finished in **38.3 s wall (58.2 fps)** including decode + GPU.
- **Laptop CPU** (`docs/GPU-BENCHMARK.md`): **82 ms/frame (~12 fps)**.
- **CFOP C++17 engine (`packages/cfop`)**: sub-second on CPU for standard reviews.

## Running the Modal Benchmark Scaffold

Requires a Modal account (`pip install modal && modal setup`):

```sh
modal run scripts/modal_worker.py --video path/to/solve.mp4
CPTIMER_MODAL_GPU=L4 modal run scripts/modal_worker.py --video path/to/solve.mp4
```

The script bakes the pinned fp16 ONNX checkpoints (`packages/app/public/models/`) into the image to avoid runtime downloads, times **model load**, **decode**, **bbox + pose inference**, **total wall time**, and prints estimated active compute cost per solve.
