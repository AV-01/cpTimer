# CubeVision handoff to AGY

## Start here

- Project: `/home/av/Projects/cpTimer`
- Repository: https://github.com/AV-01/cpTimer
- Branch: `native/cube-vision`
- Released source: `e0120f1ba05dbf6b933e7333e333826ae8c2b812`
- Native app: `native/ios/`
- Context: [README.md](README.md), [gpt_research.md](gpt_research.md)

**The goal is not yet demonstrated:** correct move reconstruction on a physical iPhone, completely offline, in under 10 seconds after Stop. Preserve CFOP reconstruction and deterministic coaching. The user values speed over a little accuracy, but an error, rejected solve or fabricated timeline is not a fast success.

The user has no Mac or paid Apple developer account. Build an unsigned arm64 iPhone IPA on GitHub's hosted Mac; the user signs/installs locally with iloader. All recording, inference, decoding and coaching must run on the phone. No runtime account, model download or cloud inference.

## Latest delivered app

**CubeVision 1.4.0 (6), FlowWorker**

- Local: `native/ios/CubeVision-1.4.0-b6-e0120f1-FlowWorker.ipa`
- Release: https://github.com/AV-01/cpTimer/releases/tag/cubevision-ios-v1.4.0-b6
- Download: https://github.com/AV-01/cpTimer/releases/download/cubevision-ios-v1.4.0-b6/CubeVision-1.4.0-b6-e0120f1-FlowWorker.ipa
- Size: 71,754,700 bytes
- SHA-256: `86331258fc8ea234764e91506ae7783dee4b1510758ded7a2176d12b54472329`
- Bundle ID: `com.cptimer.cubevision.v140`
- Home-screen name: `CubeVision 1.4`
- UI shows version, build, source commit and profile.

Previous 1.1/1.2/1.3 IPAs remain in `native/ios/`; 1.2 and 1.3 have preserved GitHub releases. Do not overwrite them. Use a new version/build, source-tagged IPA filename and release tag. A new bundle ID allows side-by-side comparison, subject to free signing's active-app limit. Coordinate changes in `project.yml`, `package-ipa.py` and `native-ios.yml`.

## What the user actually reported

| Run | Reported result |
| --- | --- |
| iPhone PWA/WebGPU | 174.0 s total: read 160.7 s, solve 13.2 s; 95 timeline moves |
| Chromium PWA/CPU WASM | 204.0 s total: read 194.7 s, solve 9.2 s; 78 timeline moves; WebGPU adapter returned null |
| Earlier native build | Roughly 100 s, then rejected the reconstruction; user believes the rejection was wrong |
| Native 1.3, 192px pose, detector off, GPU allowed fp32 | More than 300 s, still processing a 47.5 s solve |
| Native 1.4 | No physical-phone performance or accuracy report yet |

These are user observations, not emulator measurements or paired benchmarks. Do not rerun a slow baseline merely to confirm it, assume its stage breakdown, or attribute everything to the model without timings.

The user tested the competitor with airplane mode on and Wi-Fi/cellular/Bluetooth off. Treat that as evidence of offline operation; do not default to cloud speculation.

## Architecture now implemented

1. **Capture:** AVFoundation, front/back portrait camera, full-frame local 720p movie, media-clock timestamps and a one-second post-stop grace recording. The foreground app disables screen idle dimming.
2. **Framing:** full-window preview, upper half dimmed, lower half active. Analyze the raw frame's lower-half rectangle, aspect-fit into 192×192 with black padding. Do not stretch geometry or confuse preview aspect-fill coordinates with raw pixels.
3. **Native vision:** reusable FP32 model input, direct Apple Core ML, no native ONNX Runtime fallback. Sparse pyramidal Lucas–Kanade tracks between neural anchors. Flow targets 20 Hz; neural refresh is forced within 500 ms and on tracking loss, capped at 10 Hz. Failed intermediate measurements are unknown, not copies of old solved states.
4. **Tracking checks:** nearby textured anchors for flat sticker centers, forward/backward consistency, current RGB patch checks, seed-relative coverage and cube-geometry validation. Geometry rejection can request neural recovery. Same-frame recovery is one observation, not two independent finish confirmations.
5. **Numerical runtime:** bundled TypeScript fitting/search/coach runs in a WebKit dedicated worker, replacing embedded `JSContext`. Crop, tensor preparation, Core ML and flow stay native. Only model outputs/features cross the bridge, not full camera frames or input tensors.
6. **Backpressure:** at most one app-owned capture frame in flight. Keep compact live observations; repair missing timestamp intervals from sequential video decoding rather than re-running inference over the entire clip. Cached retries reuse observations.
7. **Cancellation:** terminate the worker from its responsive host page, reject pending calls and recreate worker state. `stopLoading()` is not a substitute for interrupting synchronous search.
8. **Results:** legal replay against the scramble, CFOP/coach, real facelet history, orbitable SceneKit cube, timestamp seek/step/playback speed and TPS graph. Replay uses discrete state keyframes, not continuous layer-turn animation.

**Hardware caveat:** model compute policy is CPU/GPU allowed, FP32. It does not prove actual GPU placement and does not request ANE. The previous full-FP16 candidate failed raw coordinate/probability parity; do not silently relax those gates or claim ANE access. WebKit's JIT tier and phone speedup are also not measured.

The PWA implementation remains separate. Avoid unrelated browser-pipeline changes while diagnosing native performance. General Files/Photos import remains a researched product direction, not a delivered native UI feature.

## Important files

| Path | Responsibility |
| --- | --- |
| `native/ios/App/CubeVisionApp.swift` | SwiftUI flow, timer, camera toggle, awake behavior, results, CFOP/coach, replay, local exports |
| `native/ios/App/SolveCamera.swift` | Capture, portrait/unmirrored geometry, writer, timestamps, grace period |
| `native/ios/App/DeviceVision.swift` | Lower-half crop/letterbox, tensor preparation, neural/flow scheduling and timings |
| `native/ios/App/SparseOpticalFlow.swift` | Bounded native LK kernel, patch validation and feature coverage |
| `native/ios/App/CVModel.h`, `CVModel.m` | Direct Core ML wrapper, typed compute policy, output ownership and warmup diagnostics |
| `native/ios/App/CoreRuntime.swift` | Offline WebKit page/worker bridge, CSP, cancellation, error propagation and process-death handling |
| `native/ios/App/CubePipeline.swift` | Ordered async work, capture gating, video gap repair, decoding, persistence diagnostics |
| `native/ios/core.ts` | Native TS entry, feature fitting, evidence gates, missing ranges, solve/report/state history |
| `native/ios/prepare-models.mjs`, `prepare-models.py`, `pose_model.py` | Pinned model input, 192px graph adaptation and Core ML export |
| `native/ios/build-core.mjs` | Bundles the numerical TS core |
| `native/ios/project.yml`, `package-ipa.py` | Native identity/resources and arm64 iPhone IPA validation |
| `.github/workflows/native-ios.yml` | Hosted Mac compilation, model parity, native tests, packaging and screenshot |
| `native/ios/Package.swift` | Fast Foundation-only tests of the production LK source, without booting iOS |
| `native/ios/Tests/` | Actual Apple runtime, worker, replay and flow correctness tests |
| `packages/app/test/native-core.test.ts` | Native decoder/finish/CFOP/state-history contracts |

## Verification already completed

Final successful CI: https://github.com/AV-01/cpTimer/actions/runs/51858748104

- TypeScript type checks and 22 scoped tests passed.
- Three Python packaging checks passed, including refusing IPA overwrites and rejecting simulator binaries.
- Five standalone native flow tests passed on the hosted Mac.
- arm64 iPhone and simulator builds passed.
- iOS Simulator: 16 tests, one optional real-clip test skipped, zero failures. Includes actual Core ML raw parity, secure local worker startup, CSP, interruption/recovery, synthetic video refusal and cached retries.
- IPA CRC, platform/identity/version/commit, bundled core equality and compiled 192px model verified. No ONNX, XCTest bundle or development provisioning profile shipped.
- Simulator screenshot inspected: version/build/commit visible, but camera permission dialog obscured the loading screen. **No real camera interaction or full solve/replay UI was visually exercised.**

A separate Linux Node/V8 check replayed 484 cached labeled observations in 1.42 s, matched the independent 77-move canonical BLE sequence and verified 97 displayed states for 96 timeline tokens, including rotations. This excludes video reading, new inference and optical flow. It is not an iPhone benchmark.

Local repeatable checks:

```sh
npm run typecheck
npx vitest run packages/app/test/native-core.test.ts packages/decoder/test/fastVideo.test.ts packages/coach/test/analyse.test.ts
python3 -m unittest discover -s native/ios -p 'test_package_ipa.py'
node native/ios/build-core.mjs
```

On a Mac with Xcode:

```sh
swift test --package-path native/ios --configuration release --jobs 2 --filter SparseOpticalFlowTests
```

Pushes to `native/cube-vision` trigger native CI. Do not dispatch duplicate builds while a push run is active. Compile simulator tests before booting the VM: concurrent simulator boot and SDK compilation caused severe hosted-Mac contention. The cold replay test has a bounded 120-second correctness allowance; do not interpret that as a phone latency target.

## Next investigation: use the new phone diagnostics

First look for a 1.4 recording plus **Share local diagnostic report**. If the user has not provided one, be explicit that physical throughput and the remaining bottleneck are unknown.

- Separate crop, ML+tensor, native flow, JS/bridge, worker-only fit and final search time.
- Check pose/flow calls, coverage gaps, busy drops, live versus repaired frames, video timestamps, OS, low-power and thermal state.
- Determine whether flow actually replaces inference on real stickers. Flat areas, fingers, blur, exposure changes, newly visible faces and anchor/sticker rotation differences can force refresh.
- Determine whether live processing keeps up. Sparse neural calls do not help if fitting/bridge or Core ML still consumes the frame budget.
- Audit full input-to-result latency, accuracy and repeated-run thermal behavior. A small clean kernel benchmark cannot prove the application target.
- Investigate an incorrect rejection against actual pixels and timestamps; do not fix it by inventing solved evidence or simply widening the beam.

Finish verification currently requires two distinct finish frames, an observed unsolved state and visible evidence distinguishing the final turn. Cached observations from the full movie include post-stop movement: **the final movie PTS is not Stop**. The labeled fixture's estimated Stop is about 47,024.86 ms from its published BLE/video clock fit, not 48,300 ms. Treating the latter as Stop correctly revoked the finish and caused a misleading harness failure.

## Local reference material

- User's screen recording: `/home/av/GoogleDrive/Downloads/ScreenRecording_12-25-2026 12-19-31_1.MP4`
- Independent labeled clip: `/home/av/cubed-core/workspace/release-assets/gtD1s_decoder-demo-clip_f3919-f9722.mp4`
- BLE labels: `/home/av/cubed-core/apps/lab-web/public/demo/gtd1/ble-ground-truth.json`
- Cached prior observations: `/tmp/guided-192-full-observations.json`
- Verification harness: `/tmp/verify-flowworker-reconstruction.mts`

Temporary paths are not durable; check availability. Cached observations use the prior calibrated guide, not proof of the new live flow path. Keep private recordings local; CI uses synthetic inputs, not uploaded user footage.

Reference timestamps: 26 s scramble/net and lower-half guide; 48 s timer; 69–70 s stopped result 38.10; 74/80/84 s reconstructing 27/63/87%; complete by 88 s. This recording establishes UI behavior, not internal algorithms or a sub-10-second completion. It does not contradict the user's separate offline test.

## Working constraints

- **Do not use GPT-6.1 Sol as a subagent.** The user explicitly objected to its cost. Terra was available as `openai-codex/gpt-6.1-terra`; verify availability before using it. Avoid unnecessary fan-out.
- Prefer narrow, falsifiable changes and scoped checks. Do not keep re-running the reported slow case as a baseline.
- Never label a compute-unit setting as measured GPU/ANE execution or extrapolate simulator/Linux speed to the phone.
- Preserve original recordings and explicit failure diagnostics. No fabricated moves, copied finish confirmations, hidden cloud calls or timeout-as-success.
- Keep all models available after installation, offline on first launch. Free signing/renewal is separate from offline processing.
- Keep the UI minimal but the reference workflow recognizable, with clear versioning and front/back camera control.
- Maintain CFOP and coach; preserve older IPAs and release tags. Commit source coherently and publish only a verified, distinctly named build.
