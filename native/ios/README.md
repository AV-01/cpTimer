# CubeVision Native iOS Architecture & Handoff Guide

**Current Release:** `1.5.1 (8)` (`NativeANE`, commit `803f3f5` on branch `native/cube-vision`)  
**Bundle ID:** `com.cptimer.cubevision.v150` (`CFBundleDisplayName: CubeVision 1.5`)  
**Target:** iOS 17.0+, Swift 5, C++17, arm64 unsigned `.ipa` (for local sideloading via `iloader` and a free Apple account).  
**Rule #1:** Everything runs **100% offline on-device** (airplane mode on, Wi-Fi/cellular/Bluetooth off). No server calls, runtime model downloads, or embedded browser/JS bridge.

If you are polishing the UI, **edit SwiftUI views in `App/CubeVisionApp.swift`** while keeping the underlying capture, Core ML, `Accelerate`, and `Core/` C++17 engine contracts below intact.

---

## 1. End-to-End Pipeline Architecture

```
AVCaptureSession (720×1280 portrait 32BGRA, unmirrored, stabilization off)
  ├──► AVAssetWriter (.mov full-frame H.264 on disk, +600ms post-stop grace)
  └──► CubePipeline (20 Hz serial queue, 1 frame in-flight)
         └──► DeviceVision (Accelerate vImage dynamic tight crop → 192×192 RGB planar)
                └──► CVCubeModel (Core ML MLProgram, FP16 convs/backbone + FP32 tail, ANE-eligible)
                       └──► CubeCoreBridge (C ABI → pure C++17, zero copy / zero JSON per frame)
                              ├── CubeVisionFit  (NMS, landmark homography, 3D articulated pose + bbox)
                              ├── CubeDecoder    (orientation track, beam=80/standard, finish gates)
                              └── CubeCoach      (OLL/PLL recognition, CFOP splits, tips, diagnostics)
```

### Stage Timings (Physical iPhone Measurement in `1.5.0` b7, Low Power Mode ON)
From `/home/av/GoogleDrive/Downloads/60171453-2141-4001-AD31-512DA93CC700.json` (`612` live frames across a `30.65 s` solve):
- `crop` (`vImageScale_ARGB8888`): **1.19 ms mean** (`3.78 ms` max)
- `ML + tensor` (`packPlanarRGB` + Core ML prediction): **20.40 ms mean** (`29.65 ms` max)
- `C++ fit` (`cube_core_observe_neural_cropped` + 3D fit): **2.34 ms mean** (`12.95 ms` max)
- Post-stop solve search: **3.26 ms** (down from `>300 s` in `v1.3`)

Because each frame finishes in ~`24 ms` (`< 50 ms` 20 Hz interval), live frames are analyzed **concurrently during the solve**, leaving almost no wait after Stop.

---

## 2. File & Module Map

### Native Swift / Objective-C Layer (`native/ios/App/`)

| File | Responsibility | Notes / Invariants |
| --- | --- | --- |
| `CubeVisionApp.swift` | SwiftUI UI (`SolveScreen`, `resultScreen`, `detailsScreen`, `CubeNet`, `ReconstructionView`, `ReconstructionStatus`, `CubeScene`, `TPSGraph`, `CameraPreview`, `CameraGuide`) & `SolveController` | **Safe zone for UI polish.** Keep `showingResult = !interruption` *after* `try await camera.stop()` so `CameraPreview` stays live during the 600ms grace period. |
| `SolveCamera.swift` | `AVCaptureSession` (`.hd1280x720`, `kCVPixelFormatType_32BGRA`) + `AVAssetWriter` + sample buffer delivery | Enforces `videoRotationAngle = 90`, `isVideoMirrored = false` (cube turns are handed!), `preferredVideoStabilizationMode = .off`, and `600 ms` stop grace wait. |
| `CVModel.h` / `CVModel.m` | Objective-C Core ML wrapper & **Swift bridging header** (`SWIFT_OBJC_BRIDGING_HEADER: App/CVModel.h`) | Imports `"CubeCoreBridge.h"`. Pre-allocates reusable `_input` (`MLMultiArray [1,3,192,192] float32`) exposed via `inputFloatPointer`. Uses `MLComputeUnitsAll` (`CPUAndGPU` fallback, `CPUOnly` in simulator). Keep `NS_SWIFT_NAME` annotations (`init(path:edge:)`, `predictWithCurrentInput()`, `run(bytes:count:)`). |
| `DeviceVision.swift` | Zero-copy `Accelerate` (`vImageScale_ARGB8888`, `vImageConvert_ARGB8888toPlanar8`, `vImageConvert_Planar8toPlanarF`) + dynamic tight cube-tracking ROI | Starts on lower-half `GuidedRegion` (`y = height / 2`), then tracks the tight square bbox (`1.65×` fitted bbox, `2.05×` fallback, min `max(220, 0.34 * shortEdge)`) across the full `720×1280` frame. Performs one same-frame zoomed re-pass on initial `wide -> tight` lock; resets to lower-half after 2 consecutive misses. Static-frame gating is disabled so settled finish frames are never dropped. |
| `CubePipeline.swift` | Serial `DispatchQueue` orchestration (`20 Hz` live cadence, single in-flight frame), generation-based cancellation, AVAssetReader repair & tail scan | Calls `CubeCoreBridge.h` directly. If `Live search` rejects with `finish-not-observed` or `last-turn-not-observed`, checks the `.mov` and scans `[lastObsMs - 150, min(endMs, cutoff)]` before failing. Must pass `range.startMs = videoStartMs` to `observeRecording` so PTS math stays exact. |
| `SparseOpticalFlow.swift` | Bounded pyramidal Lucas–Kanade patch tracker | Preserved in `App/` with passing SPM tests (`Package.swift`, `SparseOpticalFlowTests.swift`); not used by the 20 Hz direct-ANE `DeviceVision` path. |

### Pure C++17 Native Core (`native/ios/Core/`)

Compiled directly into the app target (`CLANG_CXX_LANGUAGE_STANDARD: c++17`, `libc++.tbd`, `HEADER_SEARCH_PATHS: [$(SRCROOT)/Core]`). Zero WebKit or JavaScriptCore dependency remains (`CoreRuntime.swift` and `CoreRuntimeTests.swift` were deleted; `core.ts` / `build-core.mjs` remain only as legacy reference outside Xcode).

| File | Ported From | Key Primitives |
| --- | --- | --- |
| `CubeEngine.hpp/.cpp` | `packages/engine` | 46-byte `CubieState`, 54-byte `FaceletArray`, 18-family move tables, 24 `ROTATIONS`/`CAM`, `parseAlg`/`formatMove`, `generateRandomScramble`, OLL-57/PLL-21 tables, `stripRotations`, `segmentCFOP`. |
| `CubeVisionFit.hpp/.cpp` | `packages/vision` | `readPoseOutput` (with normalized 6-color `probs[6]` mapped from YOLO order `['W','Y','O','R','B','G']` → WCA `['W','R','G','Y','O','B']`), `fitLandmarkFace`, `poseFromQuad`, `descend`, `fitArticulated` (`fast` path without pixel `lineScore`), `projectWireframe`, `assignStickerPoints`, `ModelObservationTracker` (emits `boxMin/Max` bounds for dynamic ROI tracking, handles `CropTransform` + `rebasePose`). |
| `CubeDecoder.hpp/.cpp` | `packages/decoder` | `withOrientationTrack`, arena-based `decodeObservations` (`beam=80` fast / standard thorough), `decodeFastVideo`, `decodeRealVideo`, `fitLastLayer`, `gripsFor`, `buildCameraTimeline`, `checkFinishEvidence`, `computeMissingRanges`, `reconstructSolve`. |
| `CubeCoach.hpp/.cpp` | `packages/coach` | `summarizeSolve`, `analyse`, `diagnose`, `coreReportToJson`, `diagnosticsToJson`, `observationSnapshotToJson`. |
| `CubeCoreBridge.h/.cpp` | `native/ios/core.ts` | Stable C ABI (`cube_core_*`) for Swift, atomic `std::atomic<bool>` cancel flag, `cube_core_observe_neural_cropped` (`CubeTrackedBoxC`), `cube_core_last_t_ms`. |

### Core ML Export & Packaging (`native/ios/`)

- **`prepare-models.mjs` / `pose_model.py` / `prepare-models.py`:** Downloads pinned YOLO26m-pose (`joongpa/magic-stew`), adapts anchors/attention shapes from 256px → `192×192`, converts ONNX → PyTorch (`onnx2torch`) → TorchScript → Core ML ML Program (`minimum_deployment_target=ct.target.iOS17`). `_fp16_selector()` casts `conv` and backbone/neck ops to `fp16` while keeping `softmax`, `matmul`, `real_div`, and post-final-conv head ops in `fp32`, and asserts all `conv` ops are `fp16`.
- **`project.yml`:** XcodeGen spec (`CubeVision` app + `CubeVisionTests`).
- **`package-ipa.py` / `test_package_ipa.py`:** Validates Mach-O arm64 iPhone executable, bundle ID (`com.cptimer.cubevision.v150`), presence of `cube-pose-192.mlmodelc`, absence of `.onnx`, refuses overwriting existing IPAs, and writes verified `.ipa`.

---

## 3. Preserved Engine Invariants (Do Not Break During UI Polish)

1. **Keep `CameraPreview` mounted during `camera.stop()`:**  
   In `SolveController.stop`, `showingResult` must only become `true` *after* `try await camera.stop()` returns. Dismantling `CameraPreview` (`AVCaptureVideoPreviewLayer`) before `stop()` finishes can halt frame delivery during the `600 ms` grace capture window (`capture.lastFrameMs < stopMs`).
2. **Coordinate Alignment (`CameraGuide` vs `GuidedRegion`):**  
   `GuidedRegion` crops the lower half (`y = height / 2`) of the raw `720×1280` portrait frame for initial cube acquisition (`Test: testGuideMatchesNativeCropForPortraitAndLandscape`). Once locked, `DeviceVision` tracks the cube across the full `720×1280` frame. Keep `CameraGuide` clearly indicating the lower-half start zone, and keep `SolveCamera.orientPortrait` unmirrored (`90°`, `isVideoMirrored = false`, stabilization off).
3. **Strict Verification Gates (Never Fake a Solve):**  
   `checkFinishEvidence` requires `>= 2` non-`midTurn` frames with a uniform face (`>= 5` stickers matching its center at confidence `>= 0.65`) and zero color contradictions, plus `sawUnsolved` and last-turn verification against the scramble. On failure, surface the diagnostic JSON + `.mov` cleanly via `detailsScreen`.
4. **Cancellable Async State & Orientation Picker:**  
   Keep `cancelReconstruction()` calling `pipeline.cancel()` (which increments `generation` and sets `cube_core_cancel`), `SolveController.retry(thorough:)` reusing cached `replaySource`, and the `top`/`front` orientation inputs (`U/D/F/B/R/L`).
5. **Version & Identity Preservation:**  
   Existing IPAs (`1.1.0`, `1.2.0`, `1.3.0-b5`, `1.4.0-b6`, `1.5.0-b7`, `1.5.1-b8`) must not be overwritten. When shipping a new build, bump `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION` in `project.yml`, the `.ipa` filename & artifact name in `.github/workflows/native-ios.yml`, and verify `package-ipa.py` + `test_package_ipa.py` match `PRODUCT_BUNDLE_IDENTIFIER` (keeping `com.cptimer.cubevision.v150` avoids burning another slot under free Apple signing's 3-app limit unless side-by-side install is needed).

---

## 4. Build, CI & Verification Commands

### Local Checks (Linux / Mac)
```sh
# 1. C++17 strict compile + contract tests
clang++ -std=c++17 -O3 -Wall -Wextra -Werror -Inative/ios/Core -c native/ios/Core/*.cpp

# 2. IPA validation unit tests
python3 -m unittest discover -s native/ios -p 'test_package_ipa.py'

# 3. Reference TypeScript types & decoder/coach unit tests
npm run typecheck
npx vitest run packages/app/test/native-core.test.ts packages/decoder/test/fastVideo.test.ts packages/coach/test/analyse.test.ts
```

### GitHub Actions CI (`.github/workflows/native-ios.yml`)
Pushes to `native/cube-vision` run two jobs:
1. **`models` (`ubuntu-latest`):** exports `cube-pose-192.mlpackage` + `parity.json` (`torch`, `coremltools`, `onnx2torch`).
2. **`build` (`macos-26-intel`):** runs `coremlcompiler`, `xcodegen`, SPM `SparseOpticalFlowTests`, arm64 `Release-iphoneos` compile, Simulator `CubeVisionTests` (`15` tests: `CubeVisionTests`, `NativeCoreTests`, `NativeModelParityTests`, `SimulatorReplayTests`, `SparseOpticalFlowTests` + optional `CUBEVISION_REPLAY_CLIP`), and packages the unsigned IPA (`CubeVision-v1.5.1-b8-NativeANE`).

Latest verified CI parity (`51882404815`, Simulator CPU):
- `cube-pose-192` case 0 (`zeros`): max coordinate error `0.32748413` (`< 3`), probability error `0.0014046431` (`< 0.05`)
- `cube-pose-192` case 1 (`synthetic`): max coordinate error `0.3136139` (`< 3`), probability error `0.00050103664` (`< 0.05`)

---

## 5. Known Accuracy Limits & Next Targets (When Ready)
- **Why dynamic tight crop mattered:** Wide `720×640 -> 192×171` shrank the cube too much; on a 33s solve clip (`210077af`), dynamic tight cropping raised mean detected stickers per found frame from `5.5` to `13.9` and recovered `11` consecutive `18/18` finish frames (`0` red/orange confusion) vs `0/10` on wide crop.
- **Remaining accuracy avenues (for later evaluation using physical-phone `.json` + `.mov` captures):**
  - `lineScore` pixel-edge refinement in `CubeVisionFit` is currently disabled in fast tracking (`useLines` only in `packages/vision` TS); enabling lightweight edge scoring or adaptive confidence/soft-probability weighting in C++ is straightforward once real solve captures show failure modes.
  - Red vs. orange / harsh backlighting sensitivity of the un-retrained upstream `joongpa/magic-stew` weights (`192px` checkpoint).
  - Evaluating `cube-pose-256` on ANE if extra margin on small stickers outweighs `~1.78×` inference time (`~36 ms` estimated vs `~20 ms`).
