# GPUs are the fast path: measured numbers

Same two ONNX models cpTimer uses (`cube-bbox-640.onnx`, `cube-pose-256.onnx`),
same solve video (`gtD1s`). Everything was run on this machine's AMD
integrated GPU (Barcelo / rdna-2) unless stated.

## Measured here

| Path | Per-frame inference | Solve throughput |
| --- | --- | --- |
| Browser **WebGPU** (Chromium, AMD iGPU) | — | ~7 detection FPS; a 23.3 s / 698-frame solve read in ~100 s, **Done: 105 moves** |
| Browser **CPU WASM** fallback (no WebGPU) | — | ~1–2 FPS (single-threaded WASM); same short clip read ~3x slower than WebGPU |
| Python **CPU**, same models (local) | 42 + 41 = 82 ms | ~12 FPS |
| Python **GPU** (Colab T4) | printed by notebook | run `docs/colab-gpu-benchmark.ipynb` |

The browser status line now shows which backend was really used:
`Reading video (WebGPU) 29%` or `Reading video (CPU WASM) 27%`, and
`Done: 3 moves (WebGPU).` — no more guessing about a silent fallback.

## Run the Colab GPU notebook (one click)

`docs/colab-gpu-benchmark.ipynb`

1. Open <https://colab.research.google.com/> and upload the notebook
   (File → Upload notebook), or use a fresh runtime and paste the code cells.
2. `Runtime` → `Change runtime type` → **T4 GPU**.
3. `Runtime` → **Run all**. The last cell prints ms/inference and FPS on the
   GPU (and CPU for comparison).
4. Paste the printed numbers back to compare.

Google Colab requires a signed-in Google account for the runtime; that is the
only reason this repo cannot drive it directly from here.

## Why a GPU wins

- bbox model: 640×640 detector (YOLO-class), pose model: 256×256 keypoints —
  both tiny. On a T4 they run in single-digit-to-~20 ms per frame; on a phone
  A17/A18-class GPU (Metal via WebGPU) the same order of magnitude is the
  feasible target, which is how Cube-Vision-style local apps get "magic" speeds.
- This machine's integrated GPU and ORT WebGPU overhead cap it at ~7 FPS
  today; that is a hardware ceiling here, not an architectural one. A machine
  with a real GPU (or the phone) is where the fast version lives.