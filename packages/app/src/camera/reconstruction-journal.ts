import { APP_VERSION } from '../version.js';

export type ReconstructionStage = 'start' | 'model' | 'backend' | 'reading' | 'decoding' | 'done' | 'failed';
export interface ReconstructionJournalEntry {
  at: number;
  version: string;
  stage: ReconstructionStage;
  solveId: string;
  modelName?: string;
  fraction?: number;
  source?: 'network' | 'cache';
  attempt?: number;
  backend?: 'webgpu' | 'wasm';
  webgpuError?: string;
  moves?: number;
  reason?: string;
  durationMs?: number;
  readMs?: number;
  decodeMs?: number;
}

const KEY = 'cptimer:vision:last-run';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function writeVisionJournal(entry: Omit<ReconstructionJournalEntry, 'at' | 'version'>): void {
  try {
    const record: ReconstructionJournalEntry = { ...entry, at: Date.now(), version: APP_VERSION };
    localStorage.setItem(KEY, JSON.stringify(record));
  } catch { /* Safari private mode or quota: diagnostics are best-effort. */ }
}

export function lastVisionJournal(): ReconstructionJournalEntry | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw) as ReconstructionJournalEntry;
    if (Date.now() - entry.at > MAX_AGE_MS) return null;
    return entry;
  } catch {
    return null;
  }
}
