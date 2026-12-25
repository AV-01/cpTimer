# Cube-Vision: offline iPhone reconstruction in under 10 seconds

**Decision:** Lead with standalone iOS; preserve the PWA as the reference and web
experience. Neither has demonstrated `<10 s` on a physical iPhone. Sections
1–7 retain the original research scope; the native implementation update below
supersedes their proposed JavaScriptCore hosting choice.

## Native 1.4 update: tracking, runtime, and the reference recording

**Observed baseline:** the user reports native 1.3 taking more than 300 s, still
unfinished, for a 47.5 s solve with guided square, 192px pose, detector off and
Apple Core ML GPU-allowed fp32. This is phone evidence, not an emulator run.
Without the diagnostic stage/count report it cannot be assigned entirely to
Core ML or divided by an assumed frame count to infer a model latency.

**Code findings:** numerical pose fitting and legal search still ran inside the
app's `JSContext`; changing Core ML compute units did not accelerate them.
Capture backpressure could also lead to an entire second inference pass.
The old RGB difference gate was not optical flow. A smaller fixed model input
already existed, so merely drawing a smaller preview was not another model
speedup. The exact device contribution of each cost remains unmeasured.

**Implemented path:** native lower-half aspect-fit crop and native sparse
pyramidal Lucas–Kanade tracking, with forward/backward checks, current-color
patch validation, coverage and geometric rejection. Valid flow emits current
features, not duplicate observations. Core ML refreshes at 2–10 Hz depending on
tracking health; flow observations target 20 Hz. A failed track between neural
slots emits unknown evidence. A same-frame flow rejection plus neural recovery
counts as one frame, not two solved confirmations. Patch motion can disagree
with sticker-center motion during rotations; the cube fit then requests
reacquisition. Fingers, exposure shifts, flat stickers and newly visible faces
can still force frequent neural calls.

For a 47.5 s clip the nominal 20 Hz observation budget is approximately 950
attempts, not all 1,425/2,850 source frames at 30/60 fps. A stable 2 Hz neural
schedule is about 95 calls versus about 475 at the previous 10 Hz: **80% fewer
calls in that favorable case**, not an 80% wall-time guarantee. With repeated
loss there may be no neural-call saving, and tracking/fit overhead can dominate.
Use actual PTS/counts; first/last samples and grace change these totals.

For imports, the applicable bound remains
`T ≈ Topen + Ndecoded·Cdecode + Nattempted·(Ccrop + Cflow + Cfit/bridge) + Nneural·Cmodel + Tsearch/save`,
allowing only demonstrated overlap. Source frames skipped by vision may still
need decoding. For recording, live service must keep up with the selected
cadence without growing a frame queue; only missing intervals are repaired
after Stop. There is one app-owned capture frame in flight, not a backlog of
full frames. No phone thermal or throughput numbers are inferred from Linux
or simulator measurements.

**Runtime:** SwiftUI remains the native product UI; only the reused numerical
TS core runs in a local WebKit dedicated worker. The bundled bootstrap, blob
worker and model require no server, network resource or online license.
Navigation/resource policy blocks external content. A responsive page can
terminate its worker during synchronous search and recreate it for the next
solve; `stopLoading()` alone is not treated as cancellation. WebContent death
fails pending requests rather than hanging. [Apple's process-termination
callback](https://developer.apple.com/documentation/webkit/wknavigationdelegate/webviewwebcontentprocessdidterminate(_:))
and [WebKit's execution-tier documentation](https://docs.webkit.org/Deep%20Dive/JSC/JavaScriptCore.html)
support this process/runtime distinction, **not a guaranteed JIT tier or
measured phone speedup**. Runtime secure-context and OS information are exported;
the worker's document uses an offline HTML string with an HTTPS base URL.

**Hardware:** the parity-qualified fp32 Core ML graph still allows CPU/GPU,
not ANE. The full-fp16 candidate previously exceeded unchanged coordinate and
probability error limits. This release isolates tracking/runtime work instead
of weakening those gates to print an ANE label. It exports ML+tensor,
crop/flow, bridge time, worker-only fit/search timing, drops, OS, low-power and
thermal state. Allowed compute units remain distinct from measured placement.

**Reference facts:** frame 26 s shows scramble/net over the upper dimmed camera
and a full-width lower solve region. Frame 48 s shows an active timer.
At 69–70 s the result is 38.10 and reconstruction is still cancellable.
At 74/80/84 s its progress is 27/63/87%; by 88 s it is marked complete.
Therefore this particular recording does **not** demonstrate under-10-second
post-stop completion: it remains unfinished at least 15 s after the visible
69 s result. That is not an excuse for the native 300 s failure or evidence
against the user's separate offline test. The screen does not identify the
competitor's detector, model, optical-flow implementation or hardware.
No cloud inference is assumed.

The visible timer/guide/result/CFOP/replay flow is reimplemented with original
native UI and cpTimer's verified move states, not proprietary assets. The
player seeks real facelets and shows timestamped keyframes; it does not claim
continuous layer animation. Native 1.4 is versioned separately from 1.3;
preserved IPAs, source-tagged filenames and in-app build/commit identify it.
Core ML parity, optical-flow drift/occlusion cases, worker interruption,
cached replay and UI must pass before packaging. Physical-device latency,
general accuracy and sustained thermal behavior remain separate acceptance
gates, not simulator claims.

A Linux Node/V8 replay of 484 **cached** labeled observations took 1.42 s for
search plus state verification, matched the independent 77-move canonical BLE
sequence, and verified all 97 displayed states for its 96 timeline tokens
(including rotations). Stop was estimated at 47,024.86 ms using the fixture's
published BLE/video clock fit; the final movie PTS includes post-stop movement
and is not Stop. This checks decoder/CFOP/replay compatibility, **not new video
inference, optical-flow accuracy, WebKit speed or iPhone end-to-end latency**.

## 1. Baselines and scope

| User-reported run | Timeline moves | Total | Read | Solve | Read share |
| --- | ---: | ---: | ---: | ---: | ---: |
| iPhone, WebGPU | 95 | 174.0 s | 160.7 s | 13.2 s | 92.36% |
| Chromium, CPU WASM | 78 | 204.0 s | 194.7 s | 9.2 s | 95.44% |

Chromium reported `navigator.gpu exists but requestAdapter() returned null (secure=true, standalone=false)`. These are separate runs, not a paired comparison of models, accuracy, or throughput. The supplied lines do not identify the exact clip lengths, frame counts, builds, model precision, cache state, retry count, or thermal state. The 48.36 s `gtD1s` fixture below is a **planning case**, not the assumed input for either report.

Reference hardware: physical iPhone 15, with the exact iOS build and app version recorded. Airplane mode **and** Wi-Fi, Bluetooth, and cellular off. Measure in-app recording from Stop through the saved reconstructed timeline; measure import from Reconstruct on a selected local clip through the saved timeline, including any remaining staging/copy, model load, and retries. Report import selection/staging separately too; no hiding a transcode or inference pass before the timed action. Record launch-to-ready and processing during capture separately. An error, timeout, or wrong reconstruction is not a sub-10-second success. The target is for a declared video envelope, not arbitrary duration, codecs, or visual evidence.

## 2. What `read` actually measures

| Stage | Current source evidence | What to isolate on the phone |
| --- | --- | --- |
| Setup | [`useVideoReconstruct.ts:127`](packages/app/src/camera/useVideoReconstruct.ts#L127) starts `read` before the observer. [`browser-model-observe.ts:28`](packages/app/src/camera/browser-model-observe.ts#L28) creates a worker; [`vision.worker.ts:121`](packages/app/src/camera/vision.worker.ts#L121) loads models and warms both sessions. | Worker/ORT startup, cache load and verification, session creation, warmup, fallback attempts. Distinguish cold launch from warm session, and offline cache from a network download. |
| Demux/decode | [`browser-model-observe.ts:31`](packages/app/src/camera/browser-model-observe.ts#L31) opens the Blob, inspects the video track, and iterates MediaBunny `VideoSampleSink` near the requested PTS with `hardwareAcceleration: 'prefer-software'`. Scheduling drops *decoded samples* before model work, not necessarily before codec work. | First-sample wait, keyframe preroll, packet/sample counts, decode-only scan throughput, codec/PTS, and hardware preference A/B. A preference is not a measurement of which decoder ran. |
| Extraction and transfer | [`browser-model-observe.ts:64`](packages/app/src/camera/browser-model-observe.ts#L64): `copyTo` to RGBA for eligible frames or canvas draw and `getImageData`; rotation/flip may take extra full-frame canvases. [`browser-vision-client.ts:72`](packages/app/src/camera/browser-vision-client.ts#L72) transfers a full backing buffer; a subview is sliced. | Time and bytes on the actual path, including conversion, scaling, allocation, worker transfer and queue wait; do not assume `getImageData` is always a GPU stall rather than a CPU-backed canvas read. |
| Tensor prep | [`vision.worker.ts:184`](packages/app/src/camera/vision.worker.ts#L184) reuses FP32 planar input tensors; [`vision.worker.ts:252`](packages/app/src/camera/vision.worker.ts#L252) builds detector and pose crops plus a crop for fitting. | Isolate crop/letterbox, packing, upload and staging. FP16 weights do not remove FP32 input packing or copies. |
| Inference and outputs | Pose runs on most selected cube observations; detector is typically every fifth while tracking is good, and can run every frame on loss. Current live mode uses the detector each call ([`vision.worker.ts:283`](packages/app/src/camera/vision.worker.ts#L283)). | Detector/pose counts and latencies, queue submission versus result-ready/readback; wall clock around `run` is not GPU kernel time. Record the actual provider and precision. |
| Post/GC | The ordered worker fits pose and samples stickers before producing `FrameObservation`; the observer retains compact observations and transfers ahead while draining the previous result. | Fit vs result parse, allocation/GC stalls, app and GPU process high-water when observable, queue high-water; separate exclusive work from overlapped wall time. |
| Solve/save | [`useVideoReconstruct.ts:146`](packages/app/src/camera/useVideoReconstruct.ts#L146) measures decoder-worker calls, including a standard retry if needed. Result shaping and storage follow. | Fast vs EM/thorough retry, replay, startup, persistence and UI separately. A fast decoder on clean observations need not stay fast after gating discards evidence. |

The timestamp sampler aims at **20 observations/s on WebGPU** and **15/s on WASM**, not all 30/60 source frames. There are two overlapped sides, not independently additive stage wall times: one frame can be running while the next is prepared/posted. No internal timing in the two completion lines identifies where within `read` the time went. No per-stage iPhone latency below is a measurement.

## 3. Hard bounds and a phone budget

For the reported iPhone run, even replacing `read` with zero leaves **13.2 s of solve**. The measured run cannot meet the target by speeding up only the reader. Even ignoring overhead, task latency needs more than a **17.4×** reduction. Keeping Chromium’s measured 9.2 s solve would leave **less than 0.8 s** for everything else, before overhead; desktop WASM is compatibility, not a phone fast path.

Proposed allocation: **0.60 s** startup/open and pipeline edges, **6.50 s** steady read, **2.00 s** final decoding/replay, **0.40 s** finish/persist/UI; **9.50 s** planned total and **0.50 s** headroom to the strict limit. Charge startup here even if model loading is labeled `read` today. These are budgets, not predictions. Imported video has no capture time to amortize against.

For clip duration `D`, nominal constant source rate `F`, and all source frames visited, use `N ≈ ceil(D × F)` for planning; real `N` comes from PTS including preroll/finish grace. Max steady cost is `6500/N` ms per source frame, shared across serial work, or required of **each** perfectly overlapped lane before contention and fill/drain. An end-to-end real-time playback scan alone takes `D` seconds; it fails for `D ≥ 10 s`. A sequential decoder reading faster than real time is not subject to that floor.

| Clip | 30 fps frames | 30 fps budget | 60 fps frames | 60 fps budget |
| --- | ---: | ---: | ---: | ---: |
| 15 s | 450 | 14.44 ms | 900 | 7.22 ms |
| 30 s | 900 | 7.22 ms | 1,800 | 3.61 ms |
| 48.36 s | 1,451 | 4.48 ms | 2,902 | 2.24 ms |

One exact **serial** stage allocation for a 30 s clip; millisecond values rounded. For another clip divide each stage’s total by its actual source-frame count. Inference is averaged over all input frames, not over candidates only.

| Steady stage | Whole-clip allocation | At 30 fps | At 60 fps |
| --- | ---: | ---: | ---: |
| Demux/decode | 0.75 s | 0.833 ms | 0.417 ms |
| ROI extraction, copies, readback and transfer | 0.75 s | 0.833 ms | 0.417 ms |
| Tensor preparation and upload | 0.45 s | 0.500 ms | 0.250 ms |
| Detector/pose inference and output wait | 3.45 s | 3.833 ms | 1.917 ms |
| Fit, observe, and track | 0.65 s | 0.722 ms | 0.361 ms |
| Scheduling/GC and other steady overhead | 0.45 s | 0.500 ms | 0.250 ms |
| **Total** | **6.50 s** | **7.222 ms** | **3.611 ms** |

This allocation is a forcing function, not a claim that each stage needs that split. For 30 s at 60 fps, always running an illustrative 10 ms heavy inference costs **18 s of inference alone**; no producer overlap saves that design. Conversely, two truly overlapped lanes sustaining 2.5 and 3.5 ms per decoded frame would spend about **6.3 s** in the steady path, yielding **9.3 s** with the 3 s non-steady allocation. Both are conditional. No timing establishes either lane rate on Safari, and WebKit specifies no minimum decode/inference throughput. Neither an impossibility proof for *every* browser implementation nor an iPhone success claim follows from these data.

### Motion gate, copies, and live work

- **Gate before expensive work.** Compare two compensated 64×64 luma ROIs (4,096 samples per frame, 8 KiB for two packed 8-bit luma planes). Stabilize in cube coordinates or compare against global/background motion, normalize exposure, and use hysteresis. Keep pre-/post-turn evidence, a periodic sharp-frame anchor, a forced reacquire on low confidence/pose loss, and explicit coverage gaps. Fast repeated same-face turns, subpixel/isoluminant changes, finger motion, and automatic exposure can fool the gate. Tune against labeled missed turns, not `cubeFound` or inference count.
- **Break-even:** if the gate costs `G` on every decoded frame and heavy work `H` is incurred on fraction `q` after anchors/reacquires, it saves `N × ((1−q)H−G)` versus running `H` on every frame. If `G=0.20 ms`, `H=10 ms`, `q=0.35`, savings are **11.34 s** of serial service over 1,800 frames, not 11.34 s off the observed baseline. With all always-on work *including* `G` at 2.50 ms, serial steady cost is `1800 × (2.50+3.50) ms = 10.80 s`; serial needs `q ≤ 11.11%` to fit 6.50 s. Ideal overlap needs `q ≤ 36.11%` plus a fast producer; GPU producer/inference contention can erase that advantage. A detector-only gate saves much less: stable tracking already pays the detector about 20% of observations. Do not count the same skipped call twice.
- **Discarding an observation is not discarding an encoded frame.** Inter-frame references can require decoding frames skipped by the vision scheduler. Avoid per-frame seeks; keep decode sequential and bound packet/decode queues. `VideoFrame.copyTo` copies, including if it accepts YUV-to-RGBA. [WebCodecs](https://www.w3.org/TR/webcodecs/) does not demux containers. In a new web spike, compare the existing software preference with default and `prefer-hardware` on the same supported config; verify it actually decodes. Use [WebGPU external textures](https://gpuweb.github.io/gpuweb/#dom-gpudevice-importexternaltexture) only if decoded `VideoFrame` imports work in the shipping context. Fused crop/resize and GPU-resident tensors could avoid a CPU upload/readback round trip; a textured sample or `copyExternalImageToTexture` is not a guarantee of zero internal copies or zero sync. Confirm color/range, rotated frames, feature limits, worker availability, ORT device/tensor interoperability, and resource lifetime. Close each `VideoFrame`/sample promptly; keep staging bounded and avoid waiting for a tiny gate readback on every dispatch if it serializes the GPU. [Safari 26’s WebGPU announcement](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/#webgpu) is not evidence that these combinations run on a specific iOS patch or in both Safari and an installed PWA.
- **Memory arithmetic, not a platform ceiling.** Packed 1080p RGBA is 8,294,400 B/frame; 8-bit NV12 is roughly 3,110,400 B before stride/decoder surfaces. A 405×720 portrait RGBA image is 1,166,400 B, or **23.33 MB/s** of one buffer allocation at 20/s; at 60/s, **69.98 MB/s**. Rotated imports can miss the current upright downscale fast path. The current two FP32 input tensors total about **5.70 MB**, excluding staging, activation memory, weights, and additional crops. Track whole-process high-water, not just JS heap; no universal WebKit jetsam limit is established. Proposed invariant: no clip-length-scaled full pixel buffers, at most two app-owned frames in flight beyond codec pools, bounded ROI/tensor scratch and beam history. Keep original media on disk and compact records, not frames, for replay and gap repair.
- **Live capture moves work earlier; it doesn't make it free.** At 30/60 fps a per-frame serial capture callback has 33.33/16.67 ms, and safe sustained utilization must leave room for recording, UI, and thermal degradation. If analysis offers 10 candidates/s but sustained service falls to 8/s, a 30 s solve would leave 60 queued candidates and at least 7.5 s of draining at unchanged speed (10.5 s with the 3 s fixed allocation). Instead keep a small, timestamped queue, record the original independently, track skipped intervals, and repair bounded gaps from disk after Stop. If repair cannot fit or evidence is missing, show incomplete. Use an incremental beam only if parity and delayed-decision tests pass; otherwise budget actual final solve time. Compare capture-only to capture-plus-analysis over successive solves at fixed brightness, ambient temperature, and power mode. Native can log `ProcessInfo.thermalState`, capture drops and latency drift; Safari cannot infer temperature from a single slow run, so record throughput/drop drift and profiling data when available. No no-throttling claim without this test.

## 4. Chromium `requestAdapter()` null: diagnostic matrix

[`requestWebGpuAdapter`](packages/app/src/camera/webgpu-diagnostics.ts#L30) returns this exact message when the default, high-performance and forced-fallback requests all resolve to null with no captured exception. [`vision.worker.ts:156`](packages/app/src/camera/vision.worker.ts#L156) calls it before ORT WebGPU model/session creation, so model bytes, `shader-f16`, `requestDevice()` rejection and device loss cannot explain **this** reported failure. `secure=true` clears the secure-context requirement; `standalone=false` is an informational display-mode heuristic (not a window-state measurement in a worker). It is not an install requirement. A forced fallback request may also return null. See [WebGPU adapter selection](https://gpuweb.github.io/gpuweb/#dom-gpu-requestadapter) and [Chromium’s troubleshooting guide](https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips).

| Result | Interpretation and next observation |
| --- | --- |
| `navigator.gpu` missing | Different failure: note secure origin, Chromium build/platform, and context before probing the adapter. |
| Window, blob worker and real vision worker all null | Broad refusal, exact cause unknown. Record `chrome://gpu` feature status, Problems Detected, actual driver/backend and GPU process messages; check acceleration in `chrome://settings/system`, managed settings in `chrome://policy`, and whether the process is headless, remote, or virtualized. |
| Window succeeds, workers fail | Check default against default in each context before diagnosing a worker-specific issue. Window tries all three requests; the short-lived blob worker tries default only and may fail to start under CSP. |
| Blob worker succeeds, actual worker null | Environment/timing/worker-path mismatch, not universal hardware denial. Compare the actual worker's diagnostics immediately with the idle probe in the same profile and origin. |
| Adapter succeeds; `requestDevice()`/ORT setup fails | New failure phase: record exact exception, requested features/limits, provider/import/session/warmup stage and fp16 → fp32 → WASM transition. The existing Settings probe stops at adapter acquisition. |
| Device initially works, then lost | Separate incident; correlate `device.lost` reason and GPU process logs with run stage. Current startup fallback does not promise automatic recovery mid-read. |

Minimal reproduction on the affected machine: (1) save redacted **Settings → Vision → Test WebGPU** output and actual run journal; (2) save Chromium version, launch mode, OS and relevant GPU/acceleration/policy status (strip personal fields); (3) repeat with normal visible, stock Chromium, same origin and no GPU overrides, optionally after a clean relaunch; (4) if needed, compare another normally supported machine or profile while changing one variable. Capture per-option `null`/throw/result in a temporary diagnostic, and only probe device/session when an adapter exists. Do not override blocklists or disable sandboxes. WASM remains useful for functionality; this incident does not show a Safari WebGPU bottleneck or determine the iPhone architecture.

## 5. Ranked architectures and failure modes

Ranked for the **joint capture and import** target on iPhone, weighting correctness over an attractive cold-start demo. Latency entries are design envelopes, not forecasts.

| Rank | Architecture | iPhone latency case | Thermal / memory | Blur / occlusion accuracy | Implementation risk |
| --- | --- | --- | --- | --- | --- |
| 1 | **Standalone iOS hybrid:** AVFoundation buffers, gated tiny keypoint model, geometric/color fitting, legal move beam | Live overlap is strongest; for 30 s/60 fps import, illustrative serial 1.50 ms base + 35% × 5.00 ms heavy work gives 5.85 s read and 8.85 s total with the proposed fixed budget. Same costs at 48.36 s/60 yield 12.43 s; that envelope needs lower duty/cost or real overlap. | Hardware decode where supported, bounded pixel buffer pool, Metal preprocessing, Core ML scheduling; capture/encode/preview still compete for shared power and memory. | Best control over exposure, timestamp coverage and gap repair. Cannot recover a fully hidden turn. | High: native product, model/port parity, signing, licensing and capture QA. |
| 2 | **Salvaged PWA hybrid:** one sequential decode, measured GPU-resident 192–256 px ROI path, sparse pose/reacquire, local beam | Conditional 9.3 s overlapping case above, not a promise. Live analysis can help recording only; imports need fast sequential scan. | Much less pixel traffic if import is validated; WebKit process pressure, cache eviction, GPU contention and context loss remain. | Same vision model can be shared, but capture cadence/exposure control and device-specific import path may offer less usable evidence. | Medium/high: fewer distribution changes, substantial rewrite of the hot path; Safari version/context QA. |
| 3 | **Classical-first tracker with confidence-triggered neural reacquire**, CPU/Metal/WebGPU as measured | Attractive clean-clip control. For 30 s/60 fps, all-in base must stay under 3.61 ms/frame before any neural bursts; if base costs 2 ms and reacquire costs 10 ms extra, at most 16.11% of frames can reacquire in the serial budget. | No large model on steady path; repeated geometry/refits can still heat the CPU. Keep feature/PnP iterations bounded. | Lowest resilience in uncontrolled light, blur, occlusion and shake; useful controlled mode and ablation, not sole default. | Medium: no training for steady path, but hard corner correspondence, calibration and recovery tuning. |

The computational plan is shared: distortion-aware keypoints and PnP/RANSAC for **cube body pose**, fit a turning layer separately, project stereo-free visible face grids, sample robust inner sticker patches in calibrated Lab (HSV can be a cheap prior), and emit uncertainty and nulls for hidden stickers. Coplanar points and cube symmetry can admit several poses; use geometry/temporal priors and confidence, not a guessed pose. Score legal stay/turn/regrip hypotheses using the existing cube-state rules; bounded Viterbi-style beam tracks competing orientations and states. A one-step beam with 16 states and 19 stay/face-turn choices over 120 events visits up to 36,480 transition candidates *before* orientation expansion, scoring, and multi-turn gap handling; not a latency estimate. A state that solves can still have an incorrect move order or canceling turns. Imported clips without a known scramble need a validated complete starting state and orientation (for example, explicit user entry); a single visible facet does not recover hidden stickers.

For the learned path use a tiny **keypoint/visibility** head, possibly a [MobileNetV3-Small backbone](https://arxiv.org/abs/1905.02244), not an off-the-shelf classifier. Train and compare paired 192/256 crops, temporal features only where useful, and a low-rate full-frame reacquirer. At fixed topology 192² is 56.25% of 256²; the nominal RGB tensor alone is 216 vs 384 KiB FP16, or 108 vs 192 KiB INT8. Latency does not scale like input bytes: operator support, activations, crop and data transfer dominate some graphs. Keep FP32 as parity reference, try FP16 first, then test representative INT8 quantization-aware training or calibration and determine whether operators actually use low-precision compute. Weight compression is not equivalent to INT8 activations or guaranteed acceleration. Verify browser [execution-provider operator coverage](https://onnxruntime.ai/docs/execution-providers/WebGPU-ExecutionProvider.html) on the pinned runtime and profile native placement with [Core ML performance tools](https://developer.apple.com/videos/play/wwdc2024/10161/?time=927). The feature flags and bundle sizes alone are insufficient.

| Stressor | Classical CV | Tiny neural + web | Standalone native hybrid |
| --- | --- | --- | --- |
| 3–5 turns/s, short strokes | Blurred corners yield unstable PnP and mixed stickers; defer to sharp endpoints and optional reacquire. | Crop downsample erases small displacement; supervise mid-turn/visibility and retain bursts around ambiguous events. | Choose shorter exposure in adequate light and validate real frame PTS/coverage. Low light forces noisy or long exposures; Core ML cannot unblur missing evidence. |
| Fingers/hidden layers | Reject contaminated sticker patches; multiple consistent visible poses needed to relock. | Model may confidently track fingers or infer nonexistent corners; train on hands, use confidence/geometry checks and nulls. | Same visibility failure; preserve full clip, retry only ambiguous windows, show unresolved if no evidence. |
| Lighting/white balance | Orange/red swaps, speculars and shadows; normalized Lab and robust calibrated centers can drift. | Training domain shift or quantized confidence drift; compare by illuminant, cube palette and HDR/SDR. | Where supported lock exposure/white balance after setup if useful; handle imported matrix/range/HDR metadata and regress sticker colors. |
| Handheld motion/regrips | Background and rolling-shutter skew mimic face turns; compensate global/cube-body motion before gating. | ROI can leave frame or stabilize on a hand; widen/reacquire on low confidence, keep rotation as a separate hypothesis. | Mount/guide framing first; optional IMU for own recordings only, synchronize to media PTS. Imported clips may have no usable motion metadata. |

At 5 TPS there are about 6 source frames per turn at 30 fps, 12 at 60, but only 3 observations/turn at 15 fps before losses. TPS does not determine the duration of the active stroke or the exposure: an illustrative 90° in 40 ms at a 30 px radius smears about 10 px at 1/120 s exposure. More samples are helpful only if they contain usable evidence. Competing histories indistinguishable in the captured views must remain ambiguous; neither native nor web can guarantee an exact sequence on every clip.

## 6. Standalone iOS deliverable

- **Product surface:** SwiftUI timer with local scramble/start orientation, camera preview and framing guide, Stop/reconstruct, Files/Photos import with trim and starting-state entry, timestamped replay, solve history, and clearly labeled ambiguous intervals. Keep video, moves and diagnostics in app storage (no uploads/analytics/account). Import non-destructively, export only by explicit user action, support cancellation/deletion and clean temporary assets. Don’t make a permanent move timeline on unresolved evidence.
- **Record and analyze:** AVFoundation capture session; record a local `.mov` via [`AVCaptureMovieFileOutput`](https://developer.apple.com/documentation/avfoundation/avcapturemoviefileoutput) and use `AVCaptureVideoDataOutput` for preview-side analysis when that output combination is supported on the chosen format/device. Test 30 and 60 fps SDR/lens/orientation and concurrent recording plus analysis. If the combination isn't viable, evaluate `AVAssetWriter` with a bounded capture path; never imply analysis queue drops are harmless to the original recording. Start/stop and exposure metadata go in a small sidecar; use media timestamps (`CMSampleBuffer` PTS) mapped onto solve markers, respect orientation and detect discontinuities. Keep capture callbacks short, use [AVFoundation's drop/backpressure guidance](https://developer.apple.com/library/archive/technotes/tn2445/_index.html), and log recording and analysis losses separately. Handle permission denial, interrupted capture and storage exhaustion without reporting success.
- **Import entirely local:** use a Files [security-scoped URL](https://developer.apple.com/documentation/swiftui/view/fileimporter(ispresented:allowedcontenttypes:oncompletion:)) or Photos selection. Require a materialized local movie; for PhotoKit asset access [disable network access](https://developer.apple.com/documentation/photos/phvideorequestoptions/isnetworkaccessallowed). iCloud-only/provider placeholders are unavailable offline, not eligible for a silent download. Scope access to reading or stage a bounded on-disk copy when required; do not transcode by default. Start with locally decodable H.264/HEVC in MOV/MP4, then validate exact format support. Use [`AVAssetReader`](https://developer.apple.com/documentation/avfoundation/avassetreader) with a bounded decode queue; validate duration, preferred transform/mirroring, actual PTS/variable-rate and edit/slow-motion time mappings, color range/matrix, and skip audio for vision. Handle corrupt, unsupported, or unvalidated HDR/edited clips explicitly. Import needs its own latency gate; it cannot borrow idle capture time.
- **On-device stack:** capture and import converge on timestamped `CVPixelBuffer` input. Use [Core Video’s Metal texture mapping](https://developer.apple.com/documentation/corevideo/cvmetaltexturecachecreatetexturefromimage(_:_:_:_:_:_:_:_:_:)) where buffer layout permits it; fuse luma diff and crop/resize/color conversion into bounded GPU or CPU passes. Core ML for a small keypoint model, optional Vision wrapper for orientation/image request plumbing when parity and cost justify it, CPU for geometry/legal beam and UI state. [Core ML compute units](https://developer.apple.com/documentation/coreml/mlcomputeunits) allow CPU/GPU/Neural Engine but neither `.all` nor `.cpuAndNeuralEngine` forces every op onto ANE. Measure placement, preprocessing copies, contention, thermal state and CPU fallback with Instruments and target-device model reports. CPU fallback is for availability, not promised fast; force it in offline qualification. No network fallback.
- **Install versus run:** ship every required model and fallback with the signed install, including the [Xcode-compiled Core ML resource](https://developer.apple.com/documentation/coreml/integrating-a-core-ml-model-into-your-app), version/model metadata, and offline algorithms. No on-demand asset, Safari cache, OTA fetch, server license check, or model warm-up download. Normal App Store distribution and TestFlight acquisition require connectivity; TestFlight is temporary. Test a cold first launch after a fresh online install, then repeat after force quit and reboot with radios off. If **installation itself** must also work without networking at the site, evaluate a pre-signed `.ipa` over USB with [registered devices and Apple Configurator/Device Hub](https://developer.apple.com/documentation/xcode/distributing-apps-to-your-development-devices). Registration, pairing/trust and signing assets may need advance setup and working credentials; verify install **and** launch with no network for that signing/device policy. This is a restricted deployment path, not an offline App Store or an unprovisioned-device guarantee. Test expiry and reinstall separately from the runtime SLA.

| cpTimer asset | Reuse boundary |
| --- | --- |
| [`FrameObservation`](packages/contracts/src/observation.ts#L50), [`TimedMove`](packages/contracts/src/cube.ts#L50), cube notation and fixed-face convention | Share versioned schemas and golden fixtures, preserve PTS-relative timing, side ordering, null stickers, motions and coordinate conventions. Native vision emits that contract. |
| [`decodeVideoRequest`](packages/app/src/camera/decode.worker.ts#L52), [`decodeFastVideo`](packages/decoder/src/fastVideo.ts#L171), engine, timer/finish rules and coach | Reference implementation and parity vectors first. Evaluate bundling the pure TS modules and minimal dependencies in JavaScriptCore, with a single batch/coarse bridge, to establish parity without a WebView; port measured hot spots or the decoder to Swift only when required. Keep legality/replay and exact timeline tests. Reusing code as-is does not fix the 13.2 s tail. |
| `ModelObservationTracker`, crop conventions, labels, model pins, `gtD1s` ground truth | Reuse semantics and authorized fixtures, not browser RGBA plumbing. Check model conversion/input-output and numerical parity; treat checkpoints as references until redistribution and derived-weight rights are verified. No assumption that public URLs grant App Store rights. |
| React/Vite/PWA, MediaRecorder/MediaBunny, ORT Web/worker glue, IndexedDB | Replace with native capture/import, pipeline scheduling and local storage; sync only via an explicit export/import format if needed. No web container required for the deliverable. |

Original cpTimer code is [AGPL-3.0-only](LICENSE); review [third-party notices](THIRD_PARTY_NOTICES.md) and the exact fork assets before distribution. Reuse, bundling, linked modules and ports can have source/notice obligations; confirm App Store terms compatibility or appropriate permissions before committing to release. Bundled ONNX files in this fork do not establish redistribution rights for a converted Core ML package, training data, or solve footage.

## 7. Cross-examination and decision gates

Three independent reports were run in parallel on `agentfanclub/deepseek-v4.1-flash` (ID confirmed with `omp models`; completed responses verified by provider/model metadata). Verdicts below distinguish the useful findings from claims that exceeded the evidence.

| Audit | Accepted | Corrected or still unverified |
| --- | --- | --- |
| A — mobile reader | Setup is charged to read; frame copies and gating placement matter; the live worker isn't a real-time design by default. | Don't divide the reported solve time by a guessed frame count or project 2× read wall time at 60 fps: decode work can double while selected observations remain near 20/15 fps. 1080p copy traffic is a worst-path example, not what the upright 720 px cap normally transfers. Skipping an observation does not by itself reset `lastBox`; actual fit loss does. Neither Safari zero-copy nor thermal stability has been tested. |
| B — Chromium | The observed error is real-worker adapter acquisition, before device/session creation. The idle blob-worker probe checks default only. | `standalone=false` is not a diagnostic cause. No exact OS/driver or policy cause can be assigned without the affected host data. Do not use overrides to turn the reproduction into a different environment. |
| C — architecture | `FrameObservation` is a usable native boundary; pose and sticker evidence are complementary. Bundle the model, separate distribution from offline operation, and test exact moves. | The figures are **seconds and labeled**, not milliseconds; allowing tens of seconds for final decode is incompatible with the objective. 60–240 fps as a blanket recommendation is unvalidated and can worsen heat/exposure. A MobileNetV3 backbone can learn keypoints with the right head; AVFoundation/Core ML does not guarantee zero copies or ANE placement. |

Next authorized implementation round, in this order:

1. **Baseline on the same labeled footage.** Collect device/iOS/browser version, source dimensions/codec/PTS duration, decoded/selected/missed counts, cold/warm model and worker phases, paired reader lane times, solver attempts and persistence. Hold `FrameObservation` fixtures fixed to prove a `<2.0 s` final decoder/replay budget or evaluate incremental search separately; don't treat a late thorough retry as a fast result. Retain the existing reader/decoder as correctness oracle.
2. **Time-box the PWA gate.** On physical iPhone 15, run an offline 30 s/60 fps import plus 48.36 s stress case, exercising the actual worker texture/model pipeline and an equivalent CPU path. Kill the PWA fast-deliverable claim if required import paths are unsupported, cold startup or steady times miss budget, queued memory grows, or speed trades away turns. The PWA remains useful regardless. Don't infer feasibility from a GPU demo or cache-only hot run.
3. **Qualify native as a product, not a kernel.** Run record and local-import flows separately. Use 15/30 s at 30/60 fps, 48.36 s stress, rotated/VFR imports, clean through 3–5 TPS blur, occlusion, shake, lighting/cube variants, and cloud-only/unsupported rejection. Repeat cold first launch (no prelaunch online), warmed and ten consecutive solves at fixed conditions; log drops, gaps, peak memory, latency drift and thermal state. Pre-register supported fixtures and how to count missing evidence. Compare against synchronized smart-cube logs plus independently annotated rotations and timestamps using pre-recorded local fixtures (no Bluetooth needed during tests); report exact per-sequence match, canonical move edit rate, per-move timing error and rejection/false-success separately. Use a stated timing tolerance (e.g. ±100 ms) and report p50/p95/max to saved timeline plus count of correct, `<10 s` results over **all** supported trials, not successful cases only. Treat any supported fixture that misses the target as a launch blocker until fixed or its scope is explicitly agreed. Physical iPhone qualification is still outstanding.

If a PWA passes the same cold/heat/offline/accuracy gates **and** online provisioning and cache recovery are acceptable, keep it for broader reach. If installation-time model availability without browser cache or stronger capture/import control is a product requirement, lead with the standalone native deliverable even if web can be fast. In either case the release benchmark must cover the whole user action, not an inference loop.
