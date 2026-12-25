import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = fileURLToPath(new URL('.', import.meta.url));
export function buildCore(options = {}) {
  return build({
    entryPoints: [resolve(here, 'core.ts')],
    outfile: resolve(here, 'Generated/CubeCore.js'),
    bundle: true,
    format: 'iife',
    target: 'safari17',
    minify: true,
    // JavaScriptCore has no DOM TextDecoder. The cube engine only decodes
    // fixed-length ASCII facelet arrays, so the native host needs no web API.
    banner: { js: 'if(typeof TextDecoder==="undefined")globalThis.TextDecoder=class{decode(ascii){return String.fromCharCode(...ascii)}};' },
    ...options,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildCore();
