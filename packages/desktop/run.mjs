import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = resolve(root, 'out/desktop');
const site = resolve(build, 'site');
const port = Number(process.env.CPTIMER_DESKTOP_PORT ?? 47321);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid desktop port.');
const origin = `http://127.0.0.1:${port}`;
const args = new Set(process.argv.slice(2));
for (const arg of args)
  if (!['--build-only', '--serve-only', '--skip-build'].includes(arg)) throw new Error(`Unknown option: ${arg}`);
const core = resolve(build, 'core');
const exeName = process.platform === 'win32' ? 'cfop.exe' : 'cfop';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(bin, argv, extraEnv = {}) {
  return new Promise((yes, no) => {
    const child = spawn(bin, argv, {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32' && bin.endsWith('.cmd'),
      env: { ...process.env, ...extraEnv },
    });
    child.once('error', no);
    child.once('exit', (code) => code === 0 ? yes() : no(new Error(`${bin} exited with ${code}`)));
  });
}

if (!args.has('--skip-build')) {
  await run('cmake', ['-S', 'packages/cfop', '-B', resolve(build, 'core'), '-DCMAKE_BUILD_TYPE=Release', '-DBUILD_TESTING=OFF']);
  await run('cmake', ['--build', resolve(build, 'core'), '--config', 'Release']);
  await run(npm, ['run', 'prepare:4x4']);
  await run(npm, ['run', 'prepare:ort']);
  await run(npm, ['run', 'prepare:licenses']);
  await run(npm, ['run', 'build', '-w', '@cube/app', '--', '--outDir', site, '--emptyOutDir'], { VITE_CPTIMER_DESKTOP: '1' });
}
const executable = [resolve(core, exeName), resolve(core, 'Release', exeName)].find(existsSync);
if (!executable || !existsSync(resolve(site, 'index.html'))) throw new Error('Build the desktop app first.');
if (args.has('--build-only')) process.exit(0);

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8',
};
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
const execute = promisify(execFile);
const modelDirectory = process.env.CPTIMER_DESKTOP_MODELS;
const models = new Set(['cube-pose-256.onnx', 'cube-bbox-640.onnx']);
let analyzing = false;

async function analyze(req, res) {
  if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
    return json(res, 403, { error: 'Use the local desktop window to request a review.' });
  }
  if (analyzing) return json(res, 429, { error: 'Another solve is being reviewed. Try again shortly.' });
  analyzing = true;
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 16384) return json(res, 413, { error: 'Solve input is too large.' });
    }
    let data;
    try { data = JSON.parse(raw); } catch { return json(res, 400, { error: 'Invalid solve input.' }); }
    if (typeof data?.state !== 'string' || !/^[URFDLB]{54}$/.test(data.state) ||
        typeof data.moves !== 'string' || data.moves.length > 8192 ||
        !/^[UDRLFBudrlfbwMESxyz2' ]*$/.test(data.moves) ||
        typeof data.cross !== 'string' || !/^[URFDLB]$/.test(data.cross) ||
        typeof data.twoLook !== 'boolean')
      return json(res, 400, { error: 'Invalid cube state, move notation, or CFOP profile.' });

    const cli = ['--state', data.state, '--actual', data.moves, '--cross', data.cross];
    if (data.twoLook) cli.push('--two-look');
    const { stdout } = await execute(executable, cli, { timeout: 6000, maxBuffer: 1024 * 1024, windowsHide: true });
    return json(res, 200, JSON.parse(stdout));
  } catch (error) {
    return json(res, 422, { error: error.killed ? 'CFOP review reached its time limit.' :
      'The engine could not review these moves. Check the reconstruction and try again.' });
  } finally {
    analyzing = false;
  }
}

const realSite = await realpath(site);
const server = createServer(async (req, res) => {
  if (req.headers.host !== `127.0.0.1:${port}`) return json(res, 403, { error: 'Loopback access only.' });
  try {
    const pathname = decodeURIComponent(new URL(req.url, origin).pathname);
    if (pathname === '/api/desktop/cfop') return await analyze(req, res);
    if (pathname === '/api/desktop/models') {
      return json(res, 200, { local: Boolean(modelDirectory && [...models].every(name => existsSync(resolve(modelDirectory, name)))) });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed.' });
    let input = resolve(realSite, `.${pathname === '/' ? '/index.html' : pathname}`);
    const modelName = pathname.split('/').at(-1);
    if (modelDirectory && pathname === `/desktop-models/${modelName}` && models.has(modelName)) {
      input = resolve(modelDirectory, modelName);
    } else {
      if (!input.startsWith(realSite + sep)) return json(res, 403, { error: 'Path not allowed.' });
      if (!existsSync(input) && !extname(pathname)) input = resolve(realSite, 'index.html');
      if (!(await realpath(input)).startsWith(realSite + sep)) return json(res, 403, { error: 'Path not allowed.' });
    }
    const info = await stat(input);
    if (!info.isFile()) return json(res, 404, { error: 'File not found.' });
    res.writeHead(200, {
      'Content-Type': mime[extname(input)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
      'Referrer-Policy': 'no-referrer',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(input).on('error', () => res.destroy()).pipe(res);
  } catch {
    if (res.headersSent) res.destroy();
    else json(res, 404, { error: 'File not found.' });
  }
});
await new Promise((yes, no) => {
  server.once('error', no);
  server.listen(port, '127.0.0.1', yes);
});
console.log(`cpTimer Desktop · ${origin}`);
if (!args.has('--serve-only')) {
  const profile = process.env.CPTIMER_DESKTOP_PROFILE ?? resolve(homedir(), '.cptimer-desktop');
  await mkdir(profile, { recursive: true });
  const browsers = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : ['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser',
        resolve(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe')];
  const browser = process.env.CPTIMER_DESKTOP_CHROMIUM ?? browsers.find(existsSync);
  if (!browser) {
    console.log('Open the URL above in Chromium or set CPTIMER_DESKTOP_CHROMIUM for app-window mode.');
  } else {
    const window = spawn(browser, [`--user-data-dir=${profile}`, `--app=${origin}`, '--no-first-run'], { stdio: 'ignore' });
    window.on('error', (error) => console.error(`Window failed to open: ${error.message}`));
    window.on('exit', (code) => {
      if (code === 0) server.close();
      else console.log(`Window exited with ${code}. The local service is still running.`);
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => { window.kill(); server.close(); });
    }
  }
}
