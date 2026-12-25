import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { STOCK_MODELS } from '../../packages/app/src/camera/model-download.ts';

const output = resolve(process.argv[2] ?? fileURLToPath(new URL('./Generated/Models', import.meta.url)));
await mkdir(output, { recursive: true });
await Promise.all(STOCK_MODELS.map(async model => {
  const filename = join(output, model.name);
  if (await verify(filename, model)) return;
  const tmp = `${filename}.part`;
  try {
    const response = await fetch(model.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(`${model.name}: HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(tmp));
    if (!await verify(tmp, model)) throw new Error(`Model pin mismatch: ${model.name}`);
    await rename(tmp, filename);
  } finally {
    await rm(tmp, { force: true });
  }
}));

async function verify(path, model) {
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const part of createReadStream(path)) { hash.update(part); bytes += part.length; }
    return bytes === model.bytes && hash.digest('hex') === model.sha256;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
