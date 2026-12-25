import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { STOCK_MODELS_FP16 } from '../../packages/app/src/camera/model-download.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const sourceDirectory = resolve(here, '../../packages/app/public/models');
const output = resolve(process.argv[2] ?? join(here, 'Generated/Models'));
const python = process.env.PYTHON ?? 'python3';
await mkdir(output, { recursive: true });

async function verify(path, model) {
  let bytes = 0;
  const hash = createHash('sha256');
  try {
    for await (const part of createReadStream(path)) { hash.update(part); bytes += part.length; }
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Checked-in model is missing: ${path}`);
    throw error;
  }
  if (bytes !== model.bytes || hash.digest('hex') !== model.sha256) {
    throw new Error(`Checked-in model does not match its pin: ${path}`);
  }
}

const [detector, pose] = STOCK_MODELS_FP16;
if (!detector || !pose) throw new Error('Expected the pinned fp16 detector and pose checkpoints');
const detectorSource = join(sourceDirectory, detector.name);
const poseSource = join(sourceDirectory, pose.name);
await verify(detectorSource, detector);
await verify(poseSource, pose);

// The app's two stable resource names. The pose checkpoint is already static;
// the detector is baked to the single 640x640 input used by both model paths.
await copyFile(poseSource, join(output, 'cube-pose-256.onnx'));
await new Promise((resolvePromise, reject) => {
  const child = spawn(python, [join(here, 'prepare-models.py'), detectorSource,
    join(output, 'cube-bbox-640.onnx')], { stdio: 'inherit' });
  child.on('error', reject);
  child.on('exit', (code) => code ? reject(new Error(`static-shape export failed (${code}); install onnx for ${python}`)) : resolvePromise());
});
console.log('native models ready: cube-bbox-640.onnx (static fp16) + cube-pose-256.onnx (fp16)');
