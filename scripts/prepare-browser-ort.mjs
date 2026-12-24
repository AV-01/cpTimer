import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const dist = dirname(require.resolve('onnxruntime-web/webgpu'));
const target = fileURLToPath(new URL('../packages/app/public/vendor/ort/', import.meta.url));
await mkdir(target, { recursive: true });
const files = [
  // ORT 1.31's WebGPU bundle uses the asyncify runtime; the CPU bundle uses
  // the standard runtime. The jsep files are legacy and only bloat the PWA.
  'ort.webgpu.bundle.min.mjs',
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
  'ort.wasm.bundle.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];
await Promise.all(files.map((file) => copyFile(join(dist, file), join(target, file))));
