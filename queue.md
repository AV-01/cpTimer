# cpTimer / CubeVision — Improvement Queue

A living backlog of improvements and ideas suggested by the owner. Items here are queued for review, design, or testing—not yet shipped unless explicitly noted.

---

## Active Queue (suggested improvements)

1. **Wide-move detection based on current POV**
   - Owner note: *"wide moves should be based more on the current pov more than anything."*
   - Today (`packages/decoder/src/realVideo.ts`, `native/ios/Core/CubeDecoder.cpp`), a rotation + outer turn only collapses into a wide move when they occur within `85 ms`, have no settled intermediate frame, have a settled post-turn frame, and match a wide move's exact cube effect.
   - Explore using the **current solver POV / grip orientation** directly (and camera/cube pose continuity) as the primary signal for wide vs. regrip + outer turn, keeping strict evidence checks so missing frames never fabricate moves.

2. **More forgiving camera reconstruction** *(immediate engine priority)*
   - Preserve satisfactory iOS speed while improving tolerance for lighting, colors, camera angles, hands/occlusion, and ordinary recording conditions on a regular non-smart cube.
   - Never replace missing evidence with a plausible solution.
   - Keep extraction latency below clip duration so backlogs don't grow; validate on a physical phone.

3. **Stockfish-style 3×3 CFOP analysis engine**
   - Continue deepening cross, F2L, same-pair, pair-order, OLL, PLL, and AUF evaluation against the solver's actual choices.
   - **Missed OLL-skip & last-slot (VLS / EO) blunder detection:** inspired by r/Cubers feedback (*"tells you exactly when you blundered and missed the OLL skip"*, Valk Last Slot / Last Pair → OLL, and highlighting more efficient cross solutions). When inserting the last F2L pair, check if a practical alternative insert (e.g., sledgehammer/EO-preserving or VLS/WV-style trigger) would have forced an **OLL skip** or better last-layer orientation.
   - **Slow OLL/PLL recognition callouts + cross efficiency:** surface which OLL/PLL cases cost the most recognition time alongside shorter/cleaner cross alternatives. *(Note: `acubemy.com` offers smart-cube analytics for this—our edge is bringing it to regular non-smart cubes via camera reconstruction.)*
   - Settle scoring/objective decisions clearly separating exact counts, heuristic rankings, and estimated human execution cost.
   - Keep the evaluator independent of vision (`packages/cfop`).

4. **Better UI** *(cross-platform)*
   - Full UI/UX pass to make both desktop/web and iOS CubeVision look and feel significantly cleaner, more modern, and easier to navigate (visual polish, spacing, hierarchy, streamlined workflows, and a **light mode** for iOS CubeVision).

5. **Solve history & stats** *(ongoing)*
   - Build on the new local solve history (`ao5`, `ao12`, `ao100`, best single, mean, recent-times chart) on iOS and desktop.

6. **OLL & PLL trainer polish**
   - Desktop/web already has the full F2L/OLL/PLL trainer (exposed in the top bar); iOS now has `LastLayerTrainer` (`21 PLL` / `57 OLL` + auto-tracking from verified solves).
   - Next improvements: test the iOS trainer UI on a physical iPhone, add visual case diagrams on iOS, split recognition vs. execution where timing allows, and tie spaced-repetition / weakness drills directly to CFOP engine grades.

7. **Multi-platform downloads & prebuilt desktop installers**
   - Publish **CubeVision `1.6.2 (b11)`** (and newer CI builds) to GitHub Releases and update the **Apps & downloads** dialog links in `packages/app`.
   - Investigate prebuilt installers/packages for **Linux** (`.AppImage` / `.deb`) and **Windows** (`.exe` / `.msi`), plus macOS if desired, instead of requiring source builds (`npm ci && npm run desktop`).

8. **Cheap & fast optional cloud reconstruction server** *(for low-end devices)*
   - Keep local/offline processing as the default; make any cloud path explicit opt-in with retention/training consent separate from processing consent and immediate clip deletion.
   - Benchmark end-to-end latency (**upload + cold start + decode + inference + C++ solver**, warm & cold) and cost per correct reconstruction—top candidates from the survey:
     - **Modal (L4 / T4)** — best cold-start scale-to-zero starting point
     - **Azure Container Apps (Serverless T4)** — cheapest big-cloud serverless T4 rate
     - **Google Cloud Run (L4)** — strong serverless L4 option
     - **AWS EC2 `g6.xlarge` / `g4dn.xlarge`** — fastest always-warm option (avoid AWS Lambda Managed Instances for scale-to-zero due to 1–3+ min EC2 cold starts + 9.75% fee)
   - Reduce mobile upload size (trim to solve window / downsample on-device) before comparing providers.

9. **TableHands (hands-on-table camera timer) real-phone verification**
   - Compare zone-free learned resting-pose `TableHands` on a physical iPhone against the preserved **`1.5.1 (8)` NativeANE** baseline (with TableHands both off and on).
   - Measure timer-event accuracy, `postStopMs`, stage timings, busy drops, and thermal state.

---

## Competitor Features to Evaluate (from timer survey)

- **Stackmat G3–G5 audio / USB-serial input** (csTimer, BlockKeeper, Cubic Timer) for competition prep.
- **Bluetooth smart timers** (GAN Halo / MoYu AI / QiYi Smart Timer) paired with camera reconstruction.
- **Native iOS Bluetooth smart cube support** (CoreBluetooth) to match web/desktop `cubing/bluetooth` (GAN, GoCube, Giiker, etc.).
- **Spaced-repetition alg trainer & targeted weakness drills** (acubemy).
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
