# cpTimer / CubeVision — Improvement Queue

A living backlog of improvements and ideas suggested by the owner. Status is tracked honestly: only items verified in tests/CI are marked implemented; hardware, cloud-account, and long-term items remain open until tested on real devices/services.

---

## Active Queue (suggested improvements)

1. **Wide-move detection based on current POV** *(updated & unit-tested; validate on real clips)*
   - Owner note: *"wide moves should be based more on the current pov more than anything."*
   - **Implemented:** `packages/decoder/src/realVideo.ts` and `native/ios/Core/CubeDecoder.cpp` now support POV-continuity wide-move inference when no separate `regripAt` timestamp exists: if the solver's POV jumps by a single rotation (`changes.length === 1`) matching an exact wide turn in the previous POV, with exactly one settled pre-turn anchor within `220 ms` (no settled intermediate frame) and a settled post-turn frame within `85 ms`, it emits the wide move directly in the current POV.
   - **Still needed:** Validate on real multi-solve video clips (especially 15–30 fps) to tune `WIDE_POV_GAP_MS` against genuine fast regrips.

2. **More forgiving camera reconstruction** *(immediate engine priority — ongoing)*
   - Preserve satisfactory iOS speed while improving tolerance for lighting, colors, camera angles, hands/occlusion, and ordinary recording conditions on a regular non-smart cube.
   - Never replace missing evidence with a plausible solution.
   - Keep extraction latency below clip duration so backlogs don't grow; validate on a physical phone.

3. **Stockfish-style 3×3 CFOP analysis engine** *(VLS/OLL-skip & cross minimum shipped; ongoing deepening)*
   - **Implemented in `packages/cfop/`:**
     - **Missed OLL-skip & last-slot (VLS / EO) blunder detection:** `compareLastSlot` checks practical alternative 4th-pair inserts (triggers, sledgehammer/hedgeslammer, common WV/VLS inserts across 4 `y` × 4 `U` setups) and flags `"oll-skip"` (or `"eo-oriented"` when played EO wasn't done), independently replayed and verified in `cfop_tests`.
     - **Cross efficiency:** `outerHtmCrossMinimum` is now displayed directly on Cross decisions in `DesktopReview.tsx` alongside played token count.
     - **Slow OLL/PLL recognition callouts:** `TrainerView.tsx` now highlights the top 5 slowest-recognizing cases (`median recognitionMs`) for OLL and PLL from real reconstructed solves (bringing `acubemy.com`-style recognition tracking to regular non-smart cubes).
   - **Still needed:** Expand last-slot repertoire, refine human-ergonomics objective weights, and collect user feedback on grade thresholds.

4. **Better UI** *(cross-platform — first pass shipped; visual polish ongoing)*
   - **Implemented:**
     - iOS CubeVision: added **Dark / Light / System** appearance toggle (`Details → Appearance`) wired through `SolveScreen`, `SolveHistoryView`, and `LastLayerTrainerView`.
     - Desktop/web: polished `DesktopReview` cards/chips/callouts, added top-bar **Trainer** and **Apps & downloads** actions, and styled `DownloadsDialog`.
   - **Still needed:** Full aesthetic/layout pass on physical iPhone and desktop after owner review.

5. **Solve history & stats** *(shipped; ongoing)*
   - iOS `1.6.2 (b11)` saves times before reconstruction with `ao5`, `ao12`, `ao100`, best single, mean, and recent-times chart.
   - Desktop/web already includes full solve history, `mo3`, `ao5`, `ao12`, `ao100`, trend chart, and histogram.

6. **OLL & PLL trainer polish** *(shipped on both platforms; physical iPhone check pending)*
   - **Implemented:**
     - Desktop/web: exposed existing F2L/OLL/PLL trainer in the top bar, updated copy for camera/video reconstructions, added **Slowest recognition** callouts, and added spaced-repetition overdue/status drill weighting.
     - iOS: added `LastLayerTrainer` (`21 PLL` + `57 OLL`, auto-tracking from verified non-flagged solves, `ll-trainer.json` persistence, tap timer, swipe Learned/Learning) **plus** a pure-Swift 3×3 simulator (`LastLayerCube`) rendering mathematically verified top-view **OLL/PLL case diagrams** (`testAll57OllAnd21PllDiagramsVerifyWithSimulator` passes for all 78 cases).
   - **Still needed:** Verify the new iOS trainer UI and diagrams on a physical iPhone; split recognition vs. execution timing on iOS if/when per-step move timestamps are surfaced from `CubeCoach`.

7. **Multi-platform downloads & prebuilt desktop installers** *(b11 published; portable workflow added)*
   - **Implemented:**
     - Published **`cubevision-ios-v1.6.2-b11`** pre-release (`CubeVision-1.6.2-b11-930e2e6-TableHands.ipa`), preserving `v1.6.0-b9` and `v1.5.1-b8` untouched.
     - Updated **Apps & downloads** modal (`DownloadsDialog.tsx`) to link directly to `b11`, `b9`, and `b8`.
     - Added `.github/workflows/desktop-release.yml` to build portable desktop bundles (precompiled `cfop` + static `site/` + launcher script) for **Linux (`linux-x64`)**, **Windows (`windows-x64`)**, and **macOS (`macos-arm64`)**.
   - **Still needed:** Trigger `desktop-release.yml` to verify/publish bundles; signed `.AppImage`/`.deb`/`.exe`/`.msi` installers require packaging/signing setup.

8. **Cheap & fast optional cloud reconstruction server** *(benchmark scaffold ready; needs owner account to measure)*
   - **Implemented:** Added `docs/CLOUD-RECONSTRUCTION.md` (opt-in privacy architecture, upload reduction guidance, ranked provider comparison incl. AWS/Azure/GCP/Modal) and `scripts/modal_worker.py` (Modal T4/L4 benchmark scaffold using pinned fp16 ONNX checksums, immediate clip deletion).
   - **Still needed:** Run `modal run scripts/modal_worker.py --video <clip>` on a real 15 s clip (cold & warm) to replace scaled estimates with measured cloud timings and cost per solve.

9. **TableHands (hands-on-table camera timer) real-phone verification** *(requires physical iPhone)*
   - Compare zone-free learned resting-pose `TableHands` on a physical iPhone against the preserved **`1.5.1 (8)` NativeANE** baseline (with TableHands both off and on).
   - Measure timer-event accuracy, `postStopMs`, stage timings, busy drops, and thermal state.

---

## Competitor Features to Evaluate (from timer survey)

- **Stackmat G3–G5 audio / USB-serial input** (csTimer, BlockKeeper, Cubic Timer) for competition prep.
- **Bluetooth smart timers** (GAN Halo / MoYu AI / QiYi Smart Timer) paired with camera reconstruction.
- **Native iOS Bluetooth smart cube support** (CoreBluetooth) to match web/desktop `cubing/bluetooth` (GAN, GoCube, Giiker, etc.).
- **Optional cross-device cloud sync / backups** (CubeDesk, Cubic Timer Google Drive).
- **1v1 live races, weekly online competitions, streaks & social features** (CubeDesk, Last Cube X, acubemy) — defer until core reconstruction and engine are solid.

---

## Platform & Long-Term Product Directions

- **Desktop application:** expand webcam capture, recorded-video reconstruction, and local CFOP decision review across Linux, Windows, and macOS.
- **Website / PWA:** measure browser GPU and media limits rather than assuming native-only performance; keep WASM fallback.
- **Android application:** test real Android hardware and camera/inference backends directly.
- **Other puzzles & methods:** expand toward 2×2, 4×4, and other puzzles with puzzle-specific geometry/tests; add **Roux phase breakdowns** and non-CFOP analysis tracks.
- **Ongoing competitor & cuber-needs research:** track methodology, limitations, and real user requests rather than chasing UI bloat.
- **Preserve significant versioned IPAs:** keep `1.5.1 (8)` NativeANE, `1.6.0 (9)` TableHands, `1.6.1 (10)`, and `1.6.2 (11)` distinguishable and intact.
