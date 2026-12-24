import { APP_VERSION } from '../version.js';
import { lastVisionJournal } from './reconstruction-journal.js';

export interface AdapterAttempt {
  adapter: GPUAdapter | null;
  error?: string;
}

/** Whether the page is running as an installed/standalone app rather than a browser tab. */
function standaloneMode(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone) return true;
  if (typeof matchMedia !== 'function') return false;
  try {
    return matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: minimal-ui)').matches;
  } catch {
    return false;
  }
}

export function webgpuEnvironmentSummary(): string {
  return `secure=${typeof isSecureContext === 'boolean' ? isSecureContext : 'unknown'}, standalone=${standaloneMode()}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Requests one adapter and keeps the reason when the browser refuses to provide one. */
export async function requestWebGpuAdapter(): Promise<AdapterAttempt> {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    return { adapter: null, error: `WebGPU API is not exposed on this page (${webgpuEnvironmentSummary()})` };
  }
  let firstError: unknown;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (adapter) return { adapter };
  } catch (error) {
    firstError = error;
  }
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (adapter) return { adapter };
  } catch (error) {
    firstError ??= error;
  }
  try {
    const adapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true });
    if (adapter) return { adapter };
  } catch (error) {
    firstError ??= error;
  }
  return {
    adapter: null,
    error: firstError
      ? `requestAdapter() failed: ${errorMessage(firstError)} (${webgpuEnvironmentSummary()})`
      : `navigator.gpu exists but requestAdapter() returned null (${webgpuEnvironmentSummary()})`,
  };
}

function adapterDetails(adapter: GPUAdapter): string {
  const info = (adapter as unknown as {
    info?: { vendor?: string; architecture?: string; device?: string; description?: string };
  }).info;
  const fallback = (adapter as unknown as { isFallbackAdapter?: boolean }).isFallbackAdapter;
  const features = Array.from(adapter.features ?? []);
  const parts = [
    info?.vendor && `vendor=${info.vendor}`,
    info?.architecture && `architecture=${info.architecture}`,
    info?.device && `device=${info.device}`,
    info?.description && `description=${info.description}`,
    fallback !== undefined && `fallback=${fallback}`,
    `features=${features.length}`,
  ].filter(Boolean);
  return parts.join(', ') || 'no adapter info';
}

function workerAdapterProbe(): Promise<string> {
  return new Promise((resolve) => {
    let url = '';
    let worker: Worker | undefined;
    const done = (message: string) => {
      worker?.terminate();
      if (url) URL.revokeObjectURL(url);
      resolve(message);
    };
    const timer = setTimeout(() => done('worker adapter probe timed out'), 6000);
    const finish = (message: string) => { clearTimeout(timer); done(message); };
    try {
      const source = `(async () => {
        try {
          if (!navigator.gpu) { postMessage('navigator.gpu missing'); return; }
          const adapter = await navigator.gpu.requestAdapter();
          if (!adapter) { postMessage('requestAdapter() returned null'); return; }
          const info = adapter.info || {};
          postMessage('adapter found' + (info.vendor ? ' (' + info.vendor + (info.architecture ? '/' + info.architecture : '') + ')' : ''));
        } catch (error) {
          postMessage('requestAdapter() threw: ' + (error && error.message ? error.message : String(error)));
        }
      })();`;
      url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onmessage = (event: MessageEvent<unknown>) => finish(`worker: ${String(event.data)}`);
      worker.onerror = (event) => finish(`worker error: ${event.message || 'failed to start'}`);
    } catch (error) {
      finish(`worker probe failed: ${errorMessage(error)}`);
    }
  });
}

/** Human-readable report shown from Settings → Vision → Test WebGPU. */
export async function diagnoseWebGpu(): Promise<string> {
  const lines: string[] = [];
  lines.push(`cpTimer ${APP_VERSION}`);
  lines.push(`Context: ${webgpuEnvironmentSummary()}, protocol=${location.protocol}`);
  lines.push(`User agent: ${navigator.userAgent}`);
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    lines.push('Main thread: navigator.gpu is missing');
  } else {
    lines.push('Main thread: navigator.gpu is present');
    for (const [label, options] of [['default', undefined], ['high-performance', { powerPreference: 'high-performance' as const }], ['fallback', { forceFallbackAdapter: true }]] as const) {
      try {
        const adapter = await navigator.gpu.requestAdapter(options);
        lines.push(`Main thread adapter (${label}): ${adapter ? adapterDetails(adapter) : 'null'}`);
      } catch (error) {
        lines.push(`Main thread adapter (${label}) failed: ${errorMessage(error)}`);
      }
    }
  }
  lines.push(await workerAdapterProbe());
  const last = lastVisionJournal();
  if (last) {
    const details = [
      `stage=${last.stage}`,
      last.stage === 'model' || last.stage === 'start' ? `model=${last.modelName ?? '?'} ${last.fraction ?? 0}%` : '',
      last.backend ? `backend=${last.backend}` : '',
      last.webgpuError ? `webgpuError=${last.webgpuError}` : '',
      last.moves !== undefined ? `moves=${last.moves}` : '',
      last.reason ? `reason=${last.reason}` : '',
      last.durationMs !== undefined ? `durationMs=${last.durationMs}` : '',
      last.readMs !== undefined ? `readMs=${last.readMs}` : '',
      last.decodeMs !== undefined ? `decodeMs=${last.decodeMs}` : '',
      `version=${last.version}`,
    ].filter(Boolean).join(', ');
    lines.push(`Last reconstruction journal (${new Date(last.at).toISOString()}): ${details}`);
    const diagnostics = last.diagnostics;
    const observations = diagnostics?.observations;
    if (observations) {
      const sides = Object.entries(observations.sideFrames).map(([side, count]) => `${side}:${count}`).join(' ');
      lines.push(`Vision observations: frames=${observations.frames}, cubeFound=${observations.cubeFound}, withStickers=${observations.withStickers}, twoSides=${observations.framesWithTwoSides}, threeSides=${observations.framesWithThreeSides}, midTurn=${observations.midTurn}, motion=${observations.motion}, posed=${observations.posed}, stickerReadings=${observations.stickerReadings}, meanConfidence=${observations.meanConfidence ?? 'n/a'}, firstMs=${observations.firstMs ?? 'n/a'}, lastMs=${observations.lastMs ?? 'n/a'}, lastCubeFoundMs=${observations.lastCubeFoundMs ?? 'n/a'}`);
      lines.push(`Vision side frames: ${sides}`);
      if (observations.samples.length) {
        lines.push('Vision samples (colour grids U/R/F/D/L/B, . = hidden):');
        for (const sample of observations.samples) {
          const reads = sample.sides.map((side) => `${side.side}=${side.colours}@${side.view}`).join(' ');
          lines.push(`  t=${sample.tMs}ms found=${sample.cubeFound} midTurn=${sample.midTurn} ${reads || '(no sides)'}`);
        }
      }
    }
    for (const [index, attempt] of (diagnostics?.decodeAttempts ?? []).entries()) {
      lines.push(`Decode attempt ${index + 1}: preset=${attempt.preset}, solved=${attempt.solved}, replaySolved=${attempt.replaySolved}, endStateSolved=${attempt.endStateSolved}, decodedMoves=${attempt.decodedMoves}, timelineMoves=${attempt.timelineMoves}, rotations=${attempt.rotations}, score=${attempt.score ?? 'n/a'}, lastLayer=${attempt.lastLayer ?? 'none'}, frames=${attempt.frames}, log=${attempt.log.join(' | ') || '(empty)'}`);
    }
    if (diagnostics?.error) lines.push(`Decoder error: ${diagnostics.error}`);
    if (last.stage === 'failed' && diagnostics) {
      const hints: string[] = [];
      if (!observations || observations.frames === 0) hints.push('no frames were read');
      else {
        if (observations.cubeFound < observations.frames * 0.5) hints.push(`cube found in only ${observations.cubeFound}/${observations.frames} frames`);
        if (observations.stickerReadings === 0) hints.push('no readable stickers');
        if (observations.lastCubeFoundMs !== null && observations.lastMs !== null && observations.lastMs - observations.lastCubeFoundMs > 1200) hints.push('cube was lost before the timer stop');
      }
      const finalAttempt = diagnostics.decodeAttempts.at(-1);
      if (finalAttempt && !finalAttempt.solved) hints.push(`decoder found no path ending solved (tried ${diagnostics.decodeAttempts.map((a) => a.preset).join(' then ')})`);
      else if (finalAttempt?.solved && !finalAttempt.replaySolved) hints.push('decoder solved, but its camera timeline did not replay to solved');
      if (hints.length) lines.push(`Likely cause: ${hints.join('; ')}`);
    }
  }
  return lines.join('\n');
}
