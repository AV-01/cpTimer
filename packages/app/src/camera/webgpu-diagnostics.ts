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
  }
  return lines.join('\n');
}
