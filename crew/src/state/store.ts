import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ArenaEvent, RoundState, RunState, StateStore } from '../contracts.js';
import {
  StateValidationError,
  validateEvent,
  validateRoundState,
  validateRunState,
} from './schema.js';

const TERMINAL_PHASES = new Set(['DONE', 'NEEDS_HUMAN']);

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

function isRetryableRenameError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/**
 * Atomically writes UTF-8 text to `filePath` via write-tmp → fsync → rename.
 * Ensures readers never observe truncated or partially written files.
 */
export async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true });
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  await handle.close();

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableRenameError(err)) break;
      await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
    }
  }
  await fs.unlink(tmpPath).catch(() => {});
  throw lastErr;
}

async function readJsonFile(filePath: string): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new StateValidationError(`Corrupt JSON in ${filePath}: ${detail}`);
  }
}

export function formatRoundFilename(round: number): string {
  return `${String(round).padStart(4, '0')}.json`;
}

export class FileStateStore implements StateStore {
  readonly stateDir: string;
  private readonly runPath: string;
  private readonly roundsDir: string;
  private readonly eventsPath: string;
  private readonly stopPath: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.runPath = join(stateDir, 'run.json');
    this.roundsDir = join(stateDir, 'rounds');
    this.eventsPath = join(stateDir, 'events.ndjson');
    this.stopPath = join(stateDir, 'STOP');
  }

  private roundPath(round: number): string {
    return join(this.roundsDir, formatRoundFilename(round));
  }

  async loadRun(): Promise<RunState | null> {
    const parsed = await readJsonFile(this.runPath);
    if (parsed === null) return null;
    return validateRunState(parsed, this.runPath);
  }

  async saveRun(run: RunState): Promise<void> {
    const validated = validateRunState(run, this.runPath);
    const serialized = `${JSON.stringify(validated, null, 2)}\n`;
    const existing = await fs.readFile(this.runPath, 'utf8').catch((err) => {
      if (isEnoent(err)) return null;
      throw err;
    });
    if (existing === serialized) return;
    await atomicWriteText(this.runPath, serialized);
  }

  async loadRound(round: number): Promise<RoundState | null> {
    const filePath = this.roundPath(round);
    const parsed = await readJsonFile(filePath);
    if (parsed === null) return null;
    return validateRoundState(parsed, filePath);
  }

  async saveRound(round: RoundState): Promise<void> {
    const filePath = this.roundPath(round.round);
    const validated = validateRoundState(round, filePath);
    const serialized = `${JSON.stringify(validated, null, 2)}\n`;
    const existing = await fs.readFile(filePath, 'utf8').catch((err) => {
      if (isEnoent(err)) return null;
      throw err;
    });
    if (existing === serialized) return;
    await atomicWriteText(filePath, serialized);
  }

  async listRounds(): Promise<RoundState[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.roundsDir);
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const jsonFiles = entries
      .filter((name) => name.endsWith('.json') && /^\d+\.json$/.test(name))
      .sort();
    const rounds: RoundState[] = [];
    for (const name of jsonFiles) {
      const filePath = join(this.roundsDir, name);
      const parsed = await readJsonFile(filePath);
      if (parsed !== null) {
        rounds.push(validateRoundState(parsed, filePath));
      }
    }
    rounds.sort((a, b) => a.round - b.round);
    return rounds;
  }

  async findResumableRound(): Promise<RoundState | null> {
    const rounds = await this.listRounds();
    return rounds.find((r) => !TERMINAL_PHASES.has(r.phase)) ?? null;
  }

  async appendEvent(event: ArenaEvent): Promise<void> {
    const validated = validateEvent(event, this.eventsPath);
    await fs.mkdir(this.stateDir, { recursive: true });
    await fs.appendFile(this.eventsPath, `${JSON.stringify(validated)}\n`, 'utf8');
  }

  async readEvents(limit?: number): Promise<ArenaEvent[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.eventsPath, 'utf8');
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const slice = limit !== undefined && limit >= 0 ? lines.slice(-limit) : lines;
    return slice.map((line, idx) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new StateValidationError(`Corrupt JSON in ${this.eventsPath}:${idx + 1}: ${detail}`);
      }
      return validateEvent(parsed, `${this.eventsPath}:${idx + 1}`);
    });
  }

  async requestStop(reason = 'manual stop requested'): Promise<void> {
    const payload = `${JSON.stringify({ reason, requestedAt: new Date().toISOString() }, null, 2)}\n`;
    await atomicWriteText(this.stopPath, payload);
  }

  async clearStop(): Promise<void> {
    try {
      await fs.unlink(this.stopPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
  }

  async isStopRequested(): Promise<boolean> {
    try {
      await fs.access(this.stopPath);
      return true;
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }
}
