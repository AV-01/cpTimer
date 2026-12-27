# cpTimer — local phone cube tracker

cpTimer is a local-first speedcubing timer with browser-based 3×3 move
reconstruction. **Cube-Vision** is the next target: reconstruct the correct
move sequence on an **iPhone 15 in under 10 seconds**, with airplane mode on
and Wi-Fi, Bluetooth, and cellular off. Time recording from Stop to the saved
timeline, and imported local video from Reconstruct to the saved timeline.
No uploads, server inference, or agent calls at runtime.

## Product direction and idea backlog

**Current design task: a Stockfish-style 3×3 CFOP analysis engine.** Start with
the [detailed design and T3 handoff](docs/CFOP-ENGINE-DESIGN.md), which records the
scope, proposed architecture, repository boundaries, validation gates and open
decisions. The owner requested a sketch to review before implementation.
Native iOS speed is satisfactory; more forgiving vision and desktop/web/Android
reach remain separate product directions, not a reason to add unrelated UI.
The latency tables below include historical browser and older native runs, not
a new measurement of the current iOS app. Marketing is owner-led.

The following captures the owner's ideas. Future directions are not claims of
shipped capabilities or validated accuracy.

1. **A Stockfish-style engine for Rubik's Cube solving — 3×3 CFOP design review.**
   Evaluate cube positions and alternative continuations, and compare an actual
   solve with those alternatives. Shortest solutions and practical human speed
   are different objectives. Keep the evaluator independent of vision and the
   existing rule-based coach. The [full sketch](docs/CFOP-ENGINE-DESIGN.md)
   proposes a separate library in this repository, with manually supplied moves
   or verified reconstructions as inputs; no engine implementation is implied.
2. **More forgiving camera reconstruction — immediate engine priority.**
   Preserve satisfactory iOS speed while improving tolerance of lighting,
   colors, camera angles, hands/occlusion and ordinary recording conditions.
   Recover the moves actually performed with a regular cube, without requiring
   a smart cube; do not replace missing evidence with a plausible solution.
3. **Hands-on-table timing — optional input, now in TableHands.**
   Rest both hands to ready, lift them to start, and return them to stop.
   Keep this modular and toggleable, with manual timing still available.
   See [Native iPhone app](#native-iphone-app) for the shipped behavior and
   camera-based contact-estimation limits.
4. **Desktop application — platform direction.**
   Bring the cube-vision engine to laptops/desktops, including webcam capture
   and recorded-video processing. Reuse the engine rather than creating a
   separate reconstruction algorithm for each operating system.
5. **Website/browser reconstruction — platform direction.**
   Investigate a capable desktop/mobile website alongside native apps.
   Treat browser GPU and media limitations as things to measure, not proof
   that this can only exist as an installed app.
6. **Android application — platform direction.**
   Extend reconstruction beyond iPhone, testing real Android hardware and
   camera/inference backends rather than assuming iOS performance transfers.
7. **Other puzzles and solving methods — research direction.**
   Expand toward 2×2, 4×4 and other cubes/puzzles, with puzzle-specific geometry,
   state, moves and correctness tests. Investigate different solving methods
   without making CFOP a requirement of reconstruction. Additional puzzle
   selectors or static scanning do not establish solve-reconstruction support.
8. **Affordable optional cloud processing — permitted direction to evaluate.**
   Low-cost GPU/server processing is acceptable if useful for weaker devices
   or difficult footage. Measure complete upload/queue/processing latency and
   cost per correct reconstruction. Preserve local/offline operation; any
   cloud path must be explicit opt-in, with retention and training consent
   separate from processing consent. No cloud backend is implied by this idea.
9. **Ongoing competitor and cuber-needs research — engineering input.**
   Study other reconstruction tools, their methodology, limitations and what
   users actually ask for. The owner's
   [MacBook-webcam reconstruction reference](https://www.reddit.com/r/Cubers/comments/1ysw4t3/automatic_solve_reconstruction_from_a_macbook/)
   is a reference for methodology and feature discussion. Distinguish prototype
   demonstrations and advertised support from validated reconstruction.
   Use findings to guide engine work, not a UI feature race.
10. **Preserve significant versions — release requirement.**
    Keep previous versioned IPAs intact and new builds distinguishable.
    **1.5.1 (8), NativeANE** remains the significant pre-hands-free baseline;
    **1.6.0 (9), TableHands** is the separately versioned hands-free release.
    See [Native iPhone app](#native-iphone-app) for the preserved baseline.

Next, review the [3×3 CFOP engine design](docs/CFOP-ENGINE-DESIGN.md) before
implementing it. Preserve the working vision pipeline; no new UI or unrelated
features are part of this design task.

### Future CubeVision features

- Reduce extraction latency below clip duration so recordings can be processed without a growing backlog. Validate on a physical phone.
- Add an algorithm trainer once extraction is fast enough for repeated drills.
- Add Roux phase breakdowns as a future analysis track.
- Deepen cross and F2L analysis.
- Streamline the interface and add a light mode.

## Desktop timer

Run the local timer, webcam recording, move reconstruction and CFOP decision review in a Chromium app window. See the [desktop setup](packages/desktop/README.md).

## Current latency

| User-reported run | Timeline moves | Total | Read | Solve |
| --- | ---: | ---: | ---: | ---: |
| iPhone, WebGPU | 95 | 174.0 s | 160.7 s (92.36%) | 13.2 s |
| Chromium, CPU WASM | 78 | 204.0 s | 194.7 s (95.44%) | 9.2 s |
| Native 1.3, 192px / detector off / GPU allowed; 47.5 s recording | — | >300 s, still processing | Not isolated | Not isolated |

Chromium reported `navigator.gpu exists but requestAdapter() returned null
(secure=true, standalone=false)`. These are separate runs, not paired
throughput or accuracy tests. Clip duration, frame counts, iPhone model
precision and cache state are not supplied. `read` includes worker/model
startup, demux/decode, frame extraction, inference and observation fitting.
The measured iPhone **solve alone exceeds 10 s**, so faster vision is necessary
but not sufficient.

## Proposed phone-first architecture

1. **Lead with standalone iOS for Cube-Vision.** Record locally through
   AVFoundation and analyze bounded camera buffers during capture. Also import
   device-local movies via Files/Photos and read them sequentially from disk.
   The two modes share motion-gated ROI processing, a small Core ML keypoint
   model, sticker/pose fitting and a legal-move decoder. Preserve the video
   for resolving uncertain windows; mark unresolved moves rather than guess.
2. **Bundle models and fallback with the signed app.** No account, model
   download, web cache or network check to reconstruct on first launch.
   Normal App Store/TestFlight installation needs connectivity; if the install
   itself must be offline, verify wired installation and first launch of a
   pre-signed build on pre-registered devices. Cloud-only imports are not
   available with radios off.
3. **Keep the existing PWA as the web experience and reference.** Give a
   smaller motion-gated Safari/WebGPU path one on-device feasibility test.
   Don't promise zero-copy import, ANE placement, or thermal stability before
   measuring them; WASM stays a compatibility fallback. Use classical CV as a
   clean-footage comparison and lightweight tracker, not the default source of
   truth under occlusion.

[Research and go/no-go criteria](gpt_research.md) contains the stage budgets,
Chromium diagnosis, architecture ranking and standalone native app scope. It
predates the native implementation below; the PWA remains separate.

## Native iPhone app

The previous **1.6.0 (9), TableHands** release from `native/ios` on `native/cube-vision` was
a standalone SwiftUI app for local signing with iloader. Its visible name is
**CubeVision 1.6**. The next build, **1.6.1 (10)**, replaces the fixed hand zones with a resting pose learned from both visible open hands each solve. It uses Apple Vision landmarks to detect the lift and open-hand return, with a manual tap fallback. The bundle ID stays `com.cptimer.cubevision.v150` to reuse
the existing free-signing slot; 1.6 replaces that installed app rather than
occupying another slot. Free signing's active-app limit and renewal requirements
still apply; no Apple credentials enter CI.

**Preserved pre-hands-free baseline: 1.5.1 (8), NativeANE.** This significant
native milestone replaced the WebKit/JavaScript reconstruction worker with a
C++17 engine, introduced the mixed-precision Core ML path, and added dynamic
tight cube cropping and post-stop finish capture. Its original
`CubeVision-1.5.1-b8-803f3f5-NativeANE.ipa` is archived unchanged in the
[NativeANE baseline prerelease](https://github.com/AV-01/cpTimer/releases/tag/cubevision-ios-v1.5.1-b8),
at commit `803f3f5576514a77dd443174f35633535dd89e85` from successful
[CI run 51882404815](https://github.com/AV-01/cpTimer/actions/runs/51882404815).
Older releases and versioned IPAs remain preserved too.

**TableHands is an optional input feature, not a new physical-phone performance
or accuracy result.** It is **OFF by default** and runs entirely
on-device without network access. With it disabled, no hand-pose requests run
and the existing cube reconstruction path remains unchanged. Simulator and
synthetic tests cannot establish real-hand reliability, phone ANE placement,
camera throughput or thermal behavior.

- **Optional table-hands timer:** in **Details → Table hands**, enable the
  camera input and keep both palms and the cube visible. A stable half-second
  of open hands learns their resting pose and arms the timer. Confirmed lift
  or gripping motion starts timing, and a stable open-hand return stops it.
  Tracking loss cannot start or stop a solve. The screen still supports a
  manual stop. Camera landmarks approximate the gesture and timing depends
  on frame cadence. Provisional recording starts at arming so the timer can
  use the original camera timestamp for the lift.
- **Record:** front/back unmirrored portrait camera, lower-half acquisition guide,
  scramble/net overlay and the original full-frame 720p movie on disk. Hand
  detection shares the camera feed but does not supply cube observations.
- **Compute:** Accelerate prepares a dynamic tight cube crop for the bundled
  192×192 Core ML pose model. Convolution/backbone operations use fp16 while
  sensitive tail operations remain fp32; Core ML allows all compute units.
  This is ANE-eligible policy, not proof of physical-device ANE placement.
  Pose fitting, legal-move search and coaching run directly in native C++17,
  with no runtime WebKit/JavaScript bridge, ONNX fallback or model downloads.
  The earlier full-fp16 parity failure is not silently substituted.
- **Finish and review:** retain live observations, repair missing timestamp
  ranges and capture a short post-stop grace window for finish evidence.
  Retrying orientation/search reuses observations. Two distinct finish frames,
  an observed unsolved state and last-turn evidence remain required.
  Cancellation, colored CFOP/coach, timestamped cube replay, playback controls
  and TPS graph remain available; sharing clips/diagnostics is explicit.

- **Solve history:** the iPhone app stores finished times locally, including
  times whose reconstruction fails or is cancelled. The chart button opens
  recent results, best single, mean, ao5, ao12, and ao100. Saved reviews can
  be reopened from their history rows. Existing capture times are imported
  where their capture metadata is still available.

The `Native iPhone device build` workflow compiles/tests the same source on a
hosted Mac, then packages `CubeVision-1.6.2-b11-<commit>-TableHands.ipa`.
Its `CubeVision-v1.6.2-b11-TableHands` artifact is unsigned for iloader. The
packager checks embedded version **1.6.2**, build **11**, the retained bundle ID,
arm64 iPhone executable and compiled model, and refuses to overwrite an IPA.
SwiftPM runs scoped flow, `TableHandsTests` and `SolveTimingTests` checks; iOS
Simulator covers native-core/replay, Apple raw-output parity and the hands-free
toggle settings UI. Original media is not required
in CI, and no user recording is uploaded by the build.

**Handoff:** compare 1.6 against the preserved 1.5.1 baseline on a physical phone,
with TableHands both off and on. Measure timer-event accuracy against observed
hand actions separately from reconstruction correctness, `postStopMs`, stage
timings, busy drops and thermal state. A timeout, cancellation, rejection or
wrong timeline is not a fast success. See [research](gpt_research.md) for budgets,
failure modes and evidence limits.

## Current primary implementation

- Fork: `AV-01/cpTimer` of `sixtyfour1016/cpTimer`.
- App version: **v1.2.0** (`packages/app/src/version.ts`). Pipeline history:
  `7e0d580` (fp16/fp32 fallback), `a821bf2` (frame speed pass), `4e6b66e`
  (pipeline overlap), `4807a17` (full regression docs).
- Build and serve from the repository root:
  ```sh
  npm run typecheck
  npm run build
  python3 -m http.server 5181 --bind 127.0.0.1 --directory packages/app/dist
  ```
- For the physical iPhone, use a stable HTTPS origin (see
  [phone quickstart](docs/PHONE-TRACKER.md)) and confirm the version badge
  before timing. Changing the origin or clearing Safari site data removes
  access to the old origin's model cache; provision models before an offline
  run of the current PWA.

## Architecture / how reconstruction works

All computation is local in the browser.

### Recording and UI

- cpTimer records the solve in the browser. Since v1.1.6 it records the
  **oriented preview canvas** (`canvas.captureStream(30)`) rather than the raw
  camera track, avoiding iOS MediaRecorder rotation/stretch metadata bugs.
- The solve dialog shows the footage, reconstructed timeline, and the local
  Coach/CFOP breakdown. Everything is stored in IndexedDB on the device.
- Scramble, timer, solve history, and the CFOP/coach analysis are local; the
  coach is deterministic cube analysis, not an LLM.

### Frame reading / vision (`packages/app/src/camera/`)

- `browser-model-observe.ts`:
  - Reads the solve window with `mediabunny` (`VideoSampleSink`, currently
    requesting `prefer-software`). PTS sampling skips vision work on decoded
    samples; it does not guarantee the codec can skip those frames.
  - Samples **20 observations/sec on WebGPU** and **15/sec on CPU WASM** using a
    frame-grid-aware scheduler (preserves ~20 fps on 30 fps recordings).
  - Skips frames outside the solve window.
  - Extracts RGBA frames; if `VideoFrame.copyTo` cannot convert YUV to RGBA
    (Safari), paints the decoded frame to a canvas instead.
  - Caps upright frames to a **720 px long side** before transferring to the
    worker (reduces a 1080×1920 frame from ~8.3 MB to ~1.17 MB and avoids full
    1080p JS resampling).
  - Keeps one frame in flight: main-thread decode/extraction overlaps worker
    GPU inference; the worker serializes frames in order.
- `browser-vision-client.ts`: owns the vision worker; transfers frame buffers;
  exposes backend (`webgpu`/`wasm`) and WebGPU error.
- `vision.worker.ts`:
  - Loads ONNX Runtime Web (vendored under `packages/app/public/vendor/ort/`).
  - Tries WebGPU; if the adapter exposes `shader-f16`, tries the fp16 checkpoints
    first and falls back to fp32 if session creation or warmup fails. If no
    WebGPU adapter or setup fails, falls back to CPU WASM with a visible error
    reason.
  - Uses `onnxruntime-web/webgpu` and explicitly sets `ort.env.webgpu.adapter`
    from one `requestGPUAdapter()` call. Safari fixes require ORT
    `1.33.0-dev.20261112-74f861c52` (see `package.json`); old 1.23.2 fails on
    iOS/Safari WebGPU and had a WebKit asyncify memory blowup.
  - Runs two models:
    - **bbox** (`cube-bbox-640.onnx` / `.fp16.onnx`): YOLO-class cube detector,
      640×640 input, dynamic batch/height/width, output `[batch, 5, anchors]`.
    - **pose** (`cube-pose-256.onnx` / `.fp16.onnx`): keypoint/pose model,
      256×256 input, output `[1, 16, 1344]`.
  - Once a cube is detected, reuses the padded box for four frames and
    reacquires the detector every fifth observation (immediate reacquire if
    pose fit loses the cube).
  - Reuses detector/pose input `Tensor`s and Float32 buffers across frames.
  - Runs `ModelObservationTracker` to fit the articulated cube and emit
    `FrameObservation`s (visible sides, stickers, pose, `midTurn`, `cubeBox`).
- Model preprocessing (`packages/vision/src/model-image.ts`,
  `model-target.ts`): OpenCV-compatible area letterbox/crop; optimized scalar
  loops with cached motion-target resampling weights.

### Decoder (`packages/decoder/src/`, `packages/app/src/camera/decode.worker.ts`)

- Legal cube-state beam search over 24 camera orientations, using the exact
  starting scramble and requiring a replay to a solved cube before saving.
- It is **not** a free-running move classifier; hidden stickers are inferred by
  cube constraints.
- `decodeFastVideo` (`packages/decoder/src/fastVideo.ts`): fast path for clean
  phone footage. Since v1.1.8 the first pass is **uncalibrated (`em: 0`)**; only
  if that does not reach solved does it run the two colour-confusion EM passes.
  If still unsolved, `useVideoReconstruct` retries with the `standard`
  decoder (last-layer algorithm fitting / whole-algorithm constraints) and shows
  `Working out the moves (thorough pass)…`.
- `cameraPoseTrack`, `gripsFor`, `cameraTimeline`, and finish checks convert
  fixed-frame turns into the solver timeline and detect AUF/finish penalties.
- Diagnostics (`reconstruction-journal.ts`, `webgpu-diagnostics.ts`):
  - Settings → Vision → Test WebGPU shows adapter/worker checks and the last
    reconstruction journal.
  - Failed solves show **Download diagnostics** with timing, backend, frame/cube
    stats, sampled colour grids, and decoder attempt logs.
  - Completion line includes `read Xs, solve Ys`.

### Models / caching / deployment

- Original fp32 pins are in `packages/app/src/camera/model-download.ts`
  (`STOCK_MODELS`): upstream public Magic Stew model URLs, exact byte lengths
  and SHA-256 digests.
- fp16 variants (`STOCK_MODELS_FP16`) live in
  `packages/app/public/models/` (~47 MB total):
  - `cube-bbox-640.fp16.onnx` — 5,846,385 bytes,
    SHA-256 `b9dd9b7a9093444cd18195c03545be4115d012c851b24ceb3b4b7f01c1b1eca7`
  - `cube-pose-256.fp16.onnx` — 42,581,266 bytes,
    SHA-256 `c2bd9ee048c634553a8bdc4eccacf96599e48b3fd8277079a38d8568180048d8`
  - Converted with `onnxruntime.transformers.float16.convert_float_to_float16(...,
    keep_io_types=True)` from the original checkpoints. Model ops are primarily
    Conv/Mul/Sigmoid/Concat/Add/Resize; float32 I/O is kept so the existing
    tensor code works.
- `downloadVerifiedModel` fetches anonymous, no-store, redirect-disallowed
  bytes, verifies byte length + SHA-256, and stores them in Cache Storage
  `cptimer-verified-models-v1` keyed by origin + SHA. Models are not precached
  by the PWA service worker (only app shell/ORT are); they are cached at runtime.
- `vite.config.ts` PWA precache patterns include JS/CSS/HTML/WASM/JSON/etc., not
  `.onnx`; keep it that way for the large models.
- On non-`shader-f16` adapters or fp16 setup failure, the app uses the original
  fp32 models from GitHub raw URLs.

## What has been tried / history

### Earlier approaches in `/home/av/cubed-core`

- Built a local Python/ONNX cubing pipeline (`cubed-core`), including a headless
  CPU worker (`0dda0aa feat: add headless single-video decode worker`) and a
  Colab-oriented worker/notebook. That work was slow and not phone-native, so
  focus shifted to a browser-local tracker.
- A Colab T4 benchmark confirmed the raw model inference is not inherently slow:
  - bbox 640×640: **8.6 ms/run → 116.1 fps**
  - pose 256×256: **7.0 ms/run → 142.9 fps**
  - both per frame: **15.6 ms → 64.1 fps**
  - Real 2227-frame clip on T4: wall 38.3 s (58.2 fps end-to-end including
    decode+GPU), bbox 6.5 ms, pose 6.9 ms.
  - Python CPU same models ~82 ms/frame (~12 fps).
  - Notebook: `docs/colab-gpu-benchmark.ipynb`; results in
    `docs/GPU-BENCHMARK.md`.

### Magic Stew exploration

- Found **Magic Stew** (`joongpa/magic-stew`, live
  `https://joongpa.github.io/magic-stew/timer/`), same model author as the
  checkpoints, with Rust/WASM pose fitting/move search and WebGPU workers.
- Local build verified a 2× `gtD1s` solve end-to-end: reached **Full
  reconstruction** in ~72 s on this AMD integrated GPU, 81 moves, final cube
  solved, using GPU and CPU preprocessing with the GL compositor. Chromium's
  Vulkan compositor triggered an amdgpu reset on video preview here; iPhone
  Safari/Metal was not measured. Magic Stew is early beta and its UX confused
  the user, so cpTimer remained the primary app.

### cpTimer fork milestones and failures

1. **Found cpTimer**, an open-source local speedcubing timer with browser-side
   WebGPU reconstruction. Started from upstream commit
   `0c66422`; fork commit `7c42ca4` added 30 fps sampling, outside-window skip,
   and ORT offline caching.
2. **CPU fallback** (`257f0b4`): original code hard-failed with "WebGPU is
   unavailable"; now tries WebGPU, falls back to CPU WASM at 15 fps, and reports
   the reason. This got reconstruction working on the laptop CPU (slow but
   functional).
3. **Safari/iOS failures and fixes**:
   - `WebGPU API not exposed` on Firefox / no adapter on laptop Chromium: app
     falls back to CPU; use Chromium with WebGPU flags for laptop GPU.
   - iPhone "Browser camera vision could not start": that error was calibration
     (skippable); reconstruction worked separately on WebGPU.
   - `layout size is invalid`: Safari `VideoFrame.copyTo({format:'RGBA'})`
     rejects multi-plane YUV with a one-plane layout; fixed (`1e4bd16`) by
     falling back to canvas `drawImage` + `getImageData` when `copyTo` rejects.
   - Safari page repeatedly reloaded / crashed during "Reading video (WebGPU)":
     moved model inference + preprocessing + tracking off the main thread into
     a dedicated worker (`48b4f11`), upgraded ORT to `1.33.0-dev...` for
     Safari/WebKit fixes, requested one GPU adapter and passed it explicitly,
     disabled ConstantFolding to avoid WASM memory blowup, used `simple` buffer
     caching modes, warmed both sessions before reading, dropped model bytes
     after session creation, and added a crash-surviving localStorage journal.
   - iPhone orientation bug: MediaRecorder saved portrait footage stretched
     sideways; v1.1.6 records the oriented preview canvas instead, verified with
     a synthetic 540×960 camera stream saving 540×960.
   - First iPhone real solve with v1.1.6 WebGPU: **Done: 82 moves (WebGPU)
     (208.4 s)** — successful but too slow. That is the baseline the speed
     work has been targeting. (The split was not yet visible then.)
   - A prior failed reconstruction on iPhone reported "did not replay to a
     solved cube"; v1.1.7 added detailed failure diagnostics and an automatic
     thorough-decoder retry. Most likely earlier failure involved the old
     stretched recording; use a fresh recording after v1.1.6.
4. **Speed pass v1.1.8 (`a821bf2`)**:
   - WebGPU sampling 30 → 20 observations/sec (CPU stays 15) with a grid-aware
     scheduler.
   - 720 px frame cap; Safari canvas path downscales before transfer.
   - Reused input tensors; removed per-pixel array allocations in resampling;
     detector reacquisition every 5th observation instead of 3rd.
   - Quick uncalibrated decode pass before EM passes.
   - Completion line shows `read`/`solve` split.
5. **v1.1.9 (`4e6b66e`)**: pipeline overlap of main-thread frame extraction and
   worker GPU inference (strict worker promise queue); 720 px cap applied to all
   upright browser paths. Full original 48.36 s `gtD1s` regression at 20 fps:
   968 observations, read 290.2 s, solve 26.2 s on AMD iGPU, 95-move timeline
   (14 rotations + 81 face turns; 77 fixed-frame turns after algebraically
   cancelling adjacent same-face turns), solved.
6. **v1.2.0 (`7e0d580`)**: fp16 model variants + automatic fp32 fallback.
   - Standalone WebGPU benchmark on AMD iGPU: pose **126.8 → 86.1 ms/run**,
     bbox **104.8 → 95.5 ms/run**, session creation **2784 → 482 ms**.
   - App tail (5.3 s): 13 moves preserved; read **36.6 → 33.7 s**.
   - fp16 full 2× clip solved (92-move timeline, 78 fixed-frame turns after
     cancellation; note the 2× clip at 20 fps is half the original temporal
     resolution, so this is not a direct equality comparison to the 77-turn
     original fp32 run).
   - An original-48s fp16 regression was still running when the user asked to
     wrap up; do not claim its result until observed.
7. **CPU fallback regression** on v1.1.9: 5.3 s tail, 15 fps → 81 observations,
   `Done: 13 moves (CPU WASM) (51.4s; read 49.2s, solve 2.1s)`.

### Important test fixtures / references

- Original full 120 fps `gtD1s` demo:
  `/home/av/cubed-core/workspace/release-assets/gtD1s_decoder-demo-clip_f3919-f9722.mp4`
  (1080×1920, 48.36 s, 120 fps).
- Ground truth metadata:
  `/home/av/cubed-core/apps/lab-web/public/demo/gtd1/ble-ground-truth.json`
  (scramble `R' L2 F L2 U R D F' U2 L B2 D2 F2 L2 B2 R2 U F2 B2 L2 D`,
  77 canonical moves, first move frame 120, last frame 5563).
- 2× sped-up copy: `/tmp/omp-uploads-2402-801f464a/f-ajIUh0/fixture-full.mp4`
  (23 MB, ~24.2 s; used for faster local regressions).
- Short tail test: `/tmp/tail.mp4` + `/tmp/tail_scramble.txt` (5.36 s clip,
  expected 13 moves).
- Model analysis tooling installed ad hoc:
  `PYTHONPATH=/tmp/cptimer-onnx-tools` (onnx, onnxruntime,
  onnxconverter_common), models in `/tmp/cptimer-models/`. These are outside
  the repo and may disappear.

## Verified / measured facts (current state)

- Full original `gtD1s` 48.36 s at 20 fps WebGPU (v1.1.9): 968 observations
  (965 cube-found), `read 290.2 s`, `solve 26.2 s`, 77 fixed-frame turns after
  cancellation, replay solved; AMD integrated GPU.
- `gtD1s` tail 5.3 s at 20 fps fp16 WebGPU (v1.2.0): 108 observations,
  `Done: 13 moves (WebGPU) (38.7s; read 33.7s, solve 4.9s)`.
- `gtD1s` tail 5.3 s at 20 fps fp32 WebGPU (v1.1.9): same 13 moves,
  read 36.6 s, solve 4.9 s.
- CPU WASM tail: same 13 moves, read 49.2 s, solve 2.1 s.
- Colab T4: both models 15.6 ms/frame → 64.1 fps pure inference.
- Earlier iPhone v1.1.6 WebGPU run: `Done: 82 moves (WebGPU) (208.4 s)`,
  without a stage split. The newer user-reported split is in
  [Current latency](#current-latency).
- The supplied iPhone completion line does not identify `shader-f16` support
  or which model precision ran.

## Known limitations / open questions

1. **Phone stage timings are missing.** The latest split establishes the read
   bottleneck, but not its cause. Record the actual clip, decoded and selected
   frame counts, model precision, cold/warm state, individual read costs,
   decode retry count and temperature/latency drift on a physical iPhone.
2. **20 fps / 720 px are quality tradeoffs.** They were chosen for speed and
   validated on demos, but may reduce accuracy on very fast turns or heavy
   occlusion. A Fast/Accurate toggle has not been implemented.
3. **fp16 numeric differences.** The converted models differ slightly from fp32
   (random-input mean abs diff: bbox 0.033, pose 0.0079). Real-clip testing so
   far: tail 13 moves identical; 2× full solved with 78 simplified turns vs 77
   on the original fp32 run (different temporal sampling). Validate on more
   real solves before treating fp16 as exact.
4. **Model download source.** fp16 models are served as `/models/...` from the
   app build and verified by SHA. fp32 fallback downloads from the original
   upstream GitHub URLs. If the tunnel URL changes, the cached model key is
   origin-specific and must be downloaded again.
5. **Decoder performance.** Current beam search runs locally in a worker; the
   quick path skips EM passes, but deeper decoder optimization is still
   untouched.
6. **Safari-specific behavior.** iOS WebGPU/fp16 quirks cannot be exercised
   from this Linux machine; device testing is required.
7. **No CFOP-stage tracking accuracy claims.** The Coach output is deterministic
   post-processing of the reconstructed move list; per-move accuracy against
   ground truth has not been established for phone footage.

## Agent handoff

- **Device measurement first.** Use the same labeled clips and iPhone for the
  capture, import, cold-launch and sustained-heat tests in
  [the decision gates](gpt_research.md#7-cross-examination-and-decision-gates).
  Measure decoder retries on fixed observations too. Record exact moves and
  timestamps against ground truth; replay-to-solved alone is not accuracy.
- **Reuse the boundary, not browser plumbing.** Keep `FrameObservation`,
  `TimedMove`, fixed-face conventions, cube engine, decoder/replay and fixture
  parity tests. A native deliverable replaces MediaRecorder, the frame reader,
  ORT Web worker and IndexedDB. Evaluate a bundled pure-TypeScript decoder in
  JavaScriptCore for parity before a timed port. Check AGPL/third-party and
  model/fixture redistribution terms before shipping a native bundle.
- **Keep reports distinguishable from measurements.** Three DeepSeek audits
  supplied the read, adapter and architecture reviews; `gpt_research.md`
  reconciles them. Native capture/import, the Safari GPU-resident path, the
  sub-10-second target and offline installation remain to be tested on-device.
  For Chromium, start with Settings → Vision → Test WebGPU and the app journal,
  then correlate results with `chrome://gpu` in a normal window without
  blocklist overrides.
- **Current deployment:** `packages/app/dist` is generated. Build on source
  change; the tracked fp16 models are copied to `dist/models`. Temporary
  fixtures, browser profiles and quick tunnels in prior notes are not
  project dependencies.

Historical verification after the fp16 changes:
  - `npm run typecheck` passed
  - `npx vitest run packages/app/test/model-download.test.ts packages/decoder/test/fastVideo.test.ts` → 13 passed
  - fp16 tail end-to-end: 13 moves, solved
  - live tunnel served `/models/cube-pose-256.fp16.onnx` HTTP 200 (42,581,266 B).

---

## Upstream cpTimer README

# cpTimer

A local-first speedcubing timer with WCA scrambles, solve history, statistics, smart-cube input, and video replay and export.

## Run locally

Requires Node.js 22 or later and npm.

    npm ci
    npm start

Open the URL printed by Vite. Solves, settings, and recordings are stored in your browser. For a production build, run **npm run build** and serve **packages/app/dist** at the root of an HTTPS origin. **npm run check** runs the TypeScript checks and tests.

## License

cpTimer's original source is licensed under [AGPL-3.0-only](LICENSE). Third-party code and assets retain their own terms; see [Third-party notices](THIRD_PARTY_NOTICES.md). The app's info button opens the generated notice page.

cpTimer is an independent project. Its csTimer backup importer supports the csTimer format, and the interface was inspired by csTimer.
