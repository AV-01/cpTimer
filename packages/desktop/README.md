# cpTimer Desktop

A desktop window for the local 3×3 timer, webcam reconstruction and CFOP review. It uses an installed Chromium or Chrome to render the app in window mode. A local process serves the app and runs the existing C++ analysis engine.

From the repository root, with Node.js (22.13+), npm, CMake and a C++17 compiler installed:

```sh
npm ci
npm run desktop
```

After building once, launch the existing build with `npm run desktop -- --skip-build`. The launcher looks for installed Chrome or Chromium. Set `CPTIMER_DESKTOP_CHROMIUM` to select a browser executable. Without a detected browser the launcher prints the local URL to open manually. For development, `--build-only` builds without launching and `--serve-only` starts the local service without opening a window. The default URL is `http://127.0.0.1:47321`. Keep the port and browser profile stable to access the same local solve history.

1. Use the **3×3** event and **Turn camera on**, then grant camera access.
2. Apply the displayed scramble. Keep the cube in frame.
3. Hold **Space**, release to start, and press a key to stop. The app saves the timed solve and recording and opens the solve view while reconstruction runs.
4. A solved reconstruction gets a **CFOP decision review**. Expand a decision to see the played moves, an alternative and the evidence for its grade. **Jump to decision** seeks the original replay.

Video, moves and solve history stay on the computer. Reconstruction uses the existing WebGPU or CPU WASM vision backend. The first run may download the pinned public model weights. If you have the pinned float32 checkpoints locally as `cube-bbox-640.onnx` and `cube-pose-256.onnx`, set `CPTIMER_DESKTOP_MODELS` to their directory for local provisioning. The app verifies the bytes and caches them. CFOP review runs on CPU. The local service listens only on loopback and receives cube state and notation for review.

For wide turns, reconstruction can combine an inferred cube rotation and an outer turn into one wide turn when the two have the exact same cube effect and the frames show one transition. A clearly observed intermediate position keeps the rotation separate. **Wide moves** in Vision settings controls whether the notation uses lowercase letters or `Rw`-style names. Use **Reconstruct again from video** to apply decoder updates to a saved clip.

A recording that cannot replay to solved remains available for inspection and retry. It does not receive a verified decision review.

For a local smoke test, start the desktop build with `--serve-only` and run `node scripts/check-desktop.cjs` with Playwright available. The test uses a fake camera for capture and a fixed move list to check the local engine and replay UI. `CPTIMER_PLAYWRIGHT_MODULE` and `CPTIMER_CHROMIUM` can point to existing test installations.
