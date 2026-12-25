# Phone reconstruction quickstart

cpTimer runs the 3×3 reconstruction locally in the browser. The two pinned ONNX
models download once from their original public GitHub URLs and are stored in
the browser's Cache Storage; after that, solves and reconstruction can run
offline on that origin. Footage never leaves the device.

## Use it on an iPhone

1. Serve the built app over HTTPS. A temporary quick tunnel works for a demo
   (the URL changes when the tunnel restarts; use a stable HTTPS deployment for
   long-term PWA caching):
   ```sh
   npm ci
   npm run build
   python3 -m http.server 5181 --bind 127.0.0.1 --directory packages/app/dist
   cloudflared tunnel --url http://127.0.0.1:5181
   ```
2. Open the HTTPS URL in Safari and add it to Home Screen if you want it to feel
   like an installed app. WebGPU (Safari 26 or newer on iOS) is used for fast
   local reconstruction. If WebGPU is unavailable, cpTimer now falls back to a
   slower CPU WASM backend instead of stopping with a WebGPU error; it samples
   at 15 observations per second to reduce the cost.
3. Keep the page online for the first reconstruction. It downloads
   the WebGPU models (`cube-bbox-640.fp16.onnx` ~5.8 MB and
   `cube-pose-256.fp16.onnx` ~42.6 MB on GPUs advertising `shader-f16`, or
   the original `cube-bbox-640.onnx` ~11 MB and `cube-pose-256.onnx` ~85 MB
   otherwise), verifies
   their SHA-256 digests, and caches them. The app shell and both local ONNX
   Runtime WebGPU and WASM files are cached by the service worker, so a
   subsequent reload works offline. The status line always shows which backend
   ran: `Reading video (WebGPU)` or `Reading video (CPU WASM)`.
4. On the timer, tap **Turn camera on** and allow camera access. In Settings →
   Vision, keep **Reconstruct filmed solves** enabled. Set the solving
   orientation if you do not hold the cube with yellow on top and blue toward
   you (the default fallback).
5. Apply the displayed scramble (white top / green front reference), start the
   timer, and solve normally with the cube in frame. The timer records the clip
   and queues reconstruction automatically when the solve finishes. In the
   solve dialog, **Reconstruct from video** runs it manually; **Set Cuber POV**
   lets you match the starting orientation when the fallback is not enough.
6. The completed solve shows the reconstructed move list and CFOP timing
   breakdown. Everything is stored in this browser's IndexedDB.

## iPhone WebGPU fix

The first cpTimer build pinned `onnxruntime-web@1.23.2`, which predates the
Safari/iOS 26 WebGPU fixes in ONNX Runtime. On iPhone Safari the adapter is
present but the WebGPU execution provider could fail during session setup, so
the app silently fell back to the slow CPU WASM path or showed the camera
vision error.

The fork now:

- Uses `onnxruntime-web@1.33.0-dev.20261112-74f861c52`. This includes the
  WebKit asyncify memory fix (`#33563`, merged after 1.31.1) and the earlier
  Safari `device.adapterInfo` polyfill (`#26480`). ONNX Runtime's own tests and
  release notes report the native WebGPU + asyncify build consuming 5-7 GB on
  Safari/WebKit 26 before that fix.
- Requests the `GPUAdapter` once and sets `ort.env.webgpu.adapter` explicitly,
  matching the working Magic Stew worker setup and avoiding a second adapter
  request on Safari.
- Removes the unused 29 MB legacy `jsep` runtime files from the PWA precache.
- Reports the WebGPU failure reason in the reconstruction status when it does
  have to fall back to CPU WASM.
- Falls back to 2D `<canvas>` frame extraction when `VideoFrame.copyTo({format:
  'RGBA'})` is unsupported (Safari before WebKit's RGB `copyTo` conversion,
  which reports `layout size is invalid` because decoded frames have multiple
  YUV planes).
- Shows the app version (`v1.2.0`) in the top bar and Settings › About.
- Adds **Settings › Vision › Test WebGPU**, which reports whether the page and
  a Web Worker can obtain a WebGPU adapter, plus secure-context and
  standalone/PWA mode. The reconstruction status also includes the adapter
  failure reason when CPU WASM is used.
- Runs model inference, frame preprocessing and temporal tracking in a
  dedicated Web Worker instead of the page's main thread, matching the upstream
  Magic Stew architecture. On iOS Safari, ORT WebGPU creates hundreds of
  `GPUBindGroup` objects per inference and WebKit frees them only at GC; keeping
  inference in a worker avoids the page process accumulating them alongside
  video decoding and DOM work.
- Warms both sessions with a zero-input inference before reading the solve,
  compiles shaders and settles steady-state GPU buffers before the first frame.
  Session options disable ConstantFolding so WebAssembly memory is not inflated
  by copied initializers, and use `simple` buffer caching for static shapes.
- Drops the retained in-memory copy of downloaded model bytes after session
  creation, and records every reconstruction stage to `localStorage` so a
  crashed Safari tab can report the last reached stage in
  **Settings › Vision › Test WebGPU** after reopening.
- Reports timing, backend and a compact observation summary for failed
  reconstructions too: frame count, cube-found count, visible side counts,
  sticker confidence, mid-turn/motion counts, five sampled colour grids, and
  each decoder attempt's preset, solved/replay status, move count, score and
  log. The failure dialog offers **Download diagnostics** (JSON), also
  available in Settings › Vision.
- If the fast decoder misses, retries automatically with the standard decoder
  (colour-confusion estimation and whole last-layer algorithm fitting) before
  reporting failure. The status shows `Working out the moves (thorough pass)…`.
- v1.1.6+ records the oriented canvas preview (`canvas.captureStream(30)`),
  avoiding iOS MediaRecorder rotation metadata mismatches.
- v1.1.8 speed pass:
  - WebGPU sampling targets 20 observations/sec (CPU WASM stays at 15), with a
    frame-grid-aware scheduler so 30 fps camera recordings keep a 20 fps
    average instead of dropping to 15.
  - Safari's canvas frame path (used when `VideoFrame.copyTo` cannot convert
    YUV to RGBA) downsizes upright frames to a 720 px long side before
    transferring them to the worker. A 1080×1920 recording transfers 1.17 MB per
    frame instead of 8.29 MB and the worker no longer area-resamples a full
    phone frame for the 640 px detector.
  - Reuses the detector and pose input tensors across frames, avoiding a
    ~5 MB + ~0.8 MB allocation per observation, and removes per-pixel array
    allocations from the area resampler and motion-target history.
  - Reacquires the detector bounding box every fifth observation instead of
    every third (the pose-fit loss still forces an immediate reacquire).
  - The fast decoder tries an uncalibrated pass first and only runs the two
    colour-confusion passes when that does not reach a solved replay.
  - The completion line now includes the read/solve split, e.g.
    `Done: 13 moves (WebGPU) (44.6s; read 39.6s, solve 5.0s).`
  - v1.1.9 additionally overlaps main-thread decoding/canvas extraction with
    worker GPU inference (one frame in flight, strictly ordered in the worker)
    and applies the 720 px frame cap on every upright browser path, not only
    Safari's canvas fallback.
  - v1.2.0 adds **float16 WebGPU models** converted with ORT's
    `convert_float_to_float16` (float32 I/O kept): the pose checkpoint shrinks
    85 MB → 42.6 MB and bbox 11 MB → 5.8 MB. On an adapter exposing
    `shader-f16`, cpTimer loads fp16 first and falls back to the original fp32
    models if session creation or warmup fails. A standalone WebGPU run on this
    AMD integrated GPU measured pose **126.8 → 86.1 ms/run** and bbox
    **104.8 → 95.5 ms/run**, with session creation **2.8 → 0.5 s**. The 5.3 s
    solve tail still reconstructed to the same **13 moves** (read 36.6 → 33.7 s).

After pulling a new build on iPhone, close/reopen the PWA or reload twice so
the service worker picks up the new hashed JS and the new ORT runtime.

## Upstream alternative: Magic Stew

The same model author publishes a more aggressively optimized local browser
application, **Magic Stew**: <https://github.com/joongpa/magic-stew>, live at
<https://joongpa.github.io/magic-stew/timer/>. It uses local WebGPU ONNX
inference plus Rust/WASM pose fitting and move search, a live camera timer with
a 30-second search limit, worker-pool scheduling, and offline PWA caching. Like
cpTimer it keeps footage on-device and downloads the model weights once.

Try Magic Stew on the phone if cpTimer's reconstruction latency is too high. It
is still labeled early beta, and the live camera timer path has not been
independently measured on an iPhone. A local build was verified end-to-end on
the same public `gtD1s` solve sped up 2x (23.3 s, 698 frames): it reached
**Full reconstruction** in ~72 s total on this AMD integrated-GPU Linux machine
(~10.5–11 detection FPS, 81 moves, 3.58 average TPS), and the final rendered
cube was solved. That was verified with both GPU and CPU preprocessing using
the GL compositor. With Chromium's Vulkan compositor, video preview triggered
this machine's amdgpu hard recovery/reset before reconstruction; the GL
compositor avoids that Linux driver issue. iPhone Safari uses Metal, so the
Apple GPU path remains promising but unmeasured.

## Desktop timer with phone camera

The camera panel also has **Use phone camera**: set `CPTIMER_PHONE_ORIGIN` to an
HTTPS origin reachable by the phone before building/starting (for example a
Cloudflare tunnel URL), open cpTimer on localhost, and scan the QR code. The
phone supplies its rear camera over WebRTC; the timer and reconstruction remain
on the laptop. This needs the matching HTTPS origin and network for signaling.

## Accuracy and performance notes

- The decoder is a legal cube-state beam search over 24 whole-cube orientations,
  not a free-running move classifier. It uses the exact starting scramble and
  verifies that the reconstructed sequence replays to solved before saving.
- This fork targets 20 observations per second with WebGPU and
  15 observations per second with the CPU WASM fallback, and skips frames
  outside the solve window. On the 48.36 s, 120 fps public demo (`gtD1s`) this
  preserved the same 77 fixed-frame moves after algebraic simplification; the
  raw timeline also included cancelling regrip/face-turn noise.
- Local reconstruction speed is hardware- and browser-dependent. On the AMD
  integrated GPU Linux test machine, a 48 s 120 fps clip took several minutes
  to fit and decode at 30 fps sampling with WebGPU. A browser with no WebGPU
  adapter successfully used the CPU WASM fallback on a short solve tail and
  verified the reconstructed moves to solved; expect CPU fallback to be much
  slower than WebGPU on a full solve. Performance on an iPhone 15 is not
  measured here.
- The v1.1.4 Web Worker + ROI-reuse build was regression-checked on the same
  public solve sped up 2x (24.2 s, ~700 sampled frames) on the AMD integrated
  GPU: WebGPU reading took ~123 s and move decoding ~40 s, producing the same
  **105 moves (WebGPU)** as the main-thread build. A no-WebGPU Chromium run
  completed a 1.5 s tail on CPU WASM (`Done: 6 moves`). The Safari worker path
  itself has not been measured on physical iPhone hardware here; the crash
  journal in Settings › Vision › Test WebGPU exists to identify the exact stage
  if a device tab still reloads.
- v1.1.9 was regression-checked end to end on the full original 48.36 s,
  120 fps `gtD1s` clip at 20 fps WebGPU sampling with the 720 px frame cap and
  fifth-frame detector cadence: 968 observations (965 cube-found), read 290.2 s
  and solved in 26.2 s on the AMD integrated GPU, producing a 95-move timeline
  (14 rotations, 81 face turns; 77 fixed-frame turns after cancelling adjacent
  same-face turns) and replaying to solved. The iPhone 15 run remains the
  measurement that matters for latency.
- The model's accuracy depends on cube visibility, lighting, framing, and a
  correct starting orientation. Hidden stickers are inferred through the cube
  constraints; a long fully hidden interval can still produce an abstention or
  an incorrect pass. Review the result rather than treating a solved replay as
  proof that every move matched physical reality.
- `WEBGPU_SAMPLE_INTERVAL_MS` and `CPU_SAMPLE_INTERVAL_MS` in
  `packages/app/src/camera/browser-model-observe.ts` control the observation
  rates. Detector reacquisition cadence is `framesSinceDetect >= 4` in
  `packages/app/src/camera/vision.worker.ts`; the 720 px frame cap is
  `MAX_FRAME_SIDE = 720` in `browser-model-observe.ts` and applies on every
  upright browser path.
