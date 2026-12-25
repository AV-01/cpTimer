import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { STOCK_MODELS } from '../../packages/app/src/camera/model-download.ts';

// Source ONNX weights are build inputs only. The phone receives compiled Apple
// models, not ORT and not a fallback to unsupported mixed-float ONNX partitions.
const output = resolve(process.argv[2] ?? fileURLToPath(new URL('./Generated/SourceModels', import.meta.url)));
await mkdir(output, { recursive: true });
async function verify(path, model) {
  let bytes = 0;
  const hash = createHash('sha256');
  try {
    for await (const part of createReadStream(path)) { hash.update(part); bytes += part.length; }
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return bytes === model.bytes && hash.digest('hex') === model.sha256;
}
const pose = STOCK_MODELS.find(model => model.name === 'cube-pose-256.onnx');
if (!pose) throw new Error('Pinned pose checkpoint is missing');
await Promise.all([pose].map(async model => {
  const dest = join(output, model.name);
  if (await verify(dest, model)) return;
  const tmp = `${dest}.part`;
  try {
    const response = await fetch(model.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(`${model.name}: HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(tmp));
    if (!await verify(tmp, model)) throw new Error(`Model pin mismatch: ${model.name}`);
    await rename(tmp, dest);
  } finally { await rm(tmp, { force: true }); }
}));
console.log(`Pinned fp32 build inputs ready in ${output}`);
