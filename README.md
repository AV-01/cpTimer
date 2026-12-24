# cpTimer

A local-first speedcubing timer with WCA scrambles, solve history, statistics, smart-cube input, and video replay and export.

## Run locally

Requires Node.js 22 or later and npm.

    npm ci
    npm start

Open the URL printed by Vite. Solves, settings, and recordings are stored in your browser. For a production build, run **npm run build** and serve **packages/app/dist** at the root of an HTTPS origin. **npm run check** runs the TypeScript checks and tests.

## Solve reconstruction

Reconstruct a recorded 3×3 solve from its solve dialog. Inference runs locally in the browser: WebGPU is used when available, and browsers without WebGPU fall back to slower CPU WASM at 15 observations per second. The two pinned stock checkpoints download anonymously and directly from their original public GitHub URLs when needed, and their exact byte lengths and SHA-256 are verified before use. Validated bytes are cached in this browser per origin and pinned SHA-256 for later reconstructions and reloads. cpTimer does not bundle, proxy, or rehost model weights, and solve footage stays in the browser. An internet connection is needed for the initial model downloads. You can also run the [standalone reconstructor](https://github.com/sixtyfour1016/cube-solve-reconstruction) separately and import its JSON.

## License

cpTimer's original source is licensed under [AGPL-3.0-only](LICENSE). Third-party code and assets retain their own terms; see [Third-party notices](THIRD_PARTY_NOTICES.md). The app's info button opens the generated notice page.

cpTimer is an independent project. Its csTimer backup importer supports the csTimer format, and the interface was inspired by csTimer.
