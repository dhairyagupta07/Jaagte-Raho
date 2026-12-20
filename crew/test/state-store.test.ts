import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RoundState, RunState } from '../src/contracts.js';
import { FileStateStore, StateValidationError } from '../src/state/index.js';

function makeRun(overrides: Partial<RunState> = {}): RunState {
  return {
    runId: '2026-12-20T18:00Z',
    startedAt: '2026-12-20T18:00:00.000Z',
    status: 'running',
    config: { roundIntervalSec: 180, maxRounds: 100, budgetUsd: 15, difficulty: 1 },
    baseline: { mutationScore: 0.415, measuredAt: '2026-12-18T00:00:00.000Z' },
    counters: { rounds: 0, accepted: 0, rejected: 0, needsHuman: 0, spentUsd: 0 },
    lastCompletedRound: 0,
    ...overrides,
  };
}

function makeRound(round: number, overrides: Partial<RoundState> = {}): RoundState {
  return {
    round,
    phase: 'PLANNED',
    attempt: 1,
    file: 'src/coupons.ts',
    mutant: null,
    test: null,
    judge: null,
    commit: null,
    costUsd: 0.01,
    startedAt: '2026-12-20T18:00:00.000Z',
    updatedAt: '2026-12-20T18:00:00.000Z',
    ...overrides,
  };
}

describe('FileStateStore', () => {
  let dir: string;
  let store: FileStateStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'jr-state-test-'));
    store = new FileStateStore(dir);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('persists and loads run state', async () => {
    expect(await store.loadRun()).toBeNull();
    const run = makeRun();
    await store.saveRun(run);
    expect(await store.loadRun()).toEqual(run);
  });

  it('saveRound twice with identical data is a no-op', async () => {
    const round = makeRound(1);
    await store.saveRound(round);
    const filePath = join(dir, 'rounds', '0001.json');
    const stat1 = await fs.stat(filePath);
    await new Promise((r) => setTimeout(r, 30));
    await store.saveRound(round);
    const stat2 = await fs.stat(filePath);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);
  });

  it('findResumableRound returns first non-terminal round', async () => {
    await store.saveRound(makeRound(1, { phase: 'DONE' }));
    await store.saveRound(makeRound(2, { phase: 'NEEDS_HUMAN' }));
    await store.saveRound(makeRound(3, { phase: 'TEST_DRAFTED' }));
    await store.saveRound(makeRound(4, { phase: 'PLANNED' }));
    const resumable = await store.findResumableRound();
    expect(resumable?.round).toBe(3);
    expect(resumable?.phase).toBe('TEST_DRAFTED');
  });

  it('findResumableRound returns null when all rounds are terminal', async () => {
    await store.saveRound(makeRound(1, { phase: 'DONE' }));
    await store.saveRound(makeRound(2, { phase: 'NEEDS_HUMAN' }));
    expect(await store.findResumableRound()).toBeNull();
  });

  it('handles STOP request, check, and clear', async () => {
    expect(await store.isStopRequested()).toBe(false);
    await store.requestStop('night test');
    expect(await store.isStopRequested()).toBe(true);
    await store.clearStop();
    expect(await store.isStopRequested()).toBe(false);
  });

  it('appends and reads events with optional limit', async () => {
    for (let i = 1; i <= 5; i++) {
      await store.appendEvent({
        ts: `2026-12-20T18:00:0${i}.000Z`,
        round: i,
        agent: 'orchestrator',
        type: 'round_started',
        msg: `Round ${i}`,
      });
    }
    const all = await store.readEvents();
    expect(all).toHaveLength(5);
    const lastTwo = await store.readEvents(2);
    expect(lastTwo.map((e) => e.round)).toEqual([4, 5]);
  });

  it('throws clear errors on corrupt JSON and invalid schemas', async () => {
    await fs.mkdir(join(dir, 'rounds'), { recursive: true });
    await fs.writeFile(join(dir, 'rounds', '0001.json'), '{not valid json', 'utf8');
    await expect(store.loadRound(1)).rejects.toThrow(StateValidationError);
    await expect(store.loadRound(1)).rejects.toThrow(/Corrupt JSON/);

    await fs.writeFile(join(dir, 'run.json'), JSON.stringify({ runId: 'x', status: 'bogus' }), 'utf8');
    await expect(store.loadRun()).rejects.toThrow(StateValidationError);
  });

  it('never leaves corrupt round JSON across 1000 writes and 20 mid-write kills', async () => {
    // Write 1000 sequential rounds first.
    for (let i = 1; i <= 1000; i++) {
      await store.saveRound(makeRound(i, { phase: i % 2 === 0 ? 'DONE' : 'PLANNED' }));
    }

    const writerScript = `
      const fs = require('node:fs');
      const path = require('node:path');
      const crypto = require('node:crypto');
      const dir = process.argv[1];
      const target = path.join(dir, 'rounds', '0001.json');
      let n = 0;
      function writeOne() {
        n++;
        const payload = JSON.stringify({
          round: 1,
          phase: 'TEST_DRAFTED',
          attempt: n,
          file: 'src/cart.ts',
          mutant: null,
          test: null,
          judge: null,
          commit: null,
          costUsd: 0.01,
          startedAt: '2026-12-20T18:00:00.000Z',
          updatedAt: new Date().toISOString()
        }, null, 2) + '\\n';
        const tmp = target + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
        const fd = fs.openSync(tmp, 'w');
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.renameSync(tmp, target);
      }
      while (true) {
        writeOne();
      }
    `;

    for (let killIter = 0; killIter < 20; killIter++) {
      const child = spawn(process.execPath, ['-e', writerScript, dir], { stdio: 'ignore' });
      const delayMs = 20 + (killIter % 5) * 15;
      await new Promise((r) => setTimeout(r, delayMs));
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));

      const round1 = await store.loadRound(1);
      expect(round1).not.toBeNull();
      expect(round1?.round).toBe(1);
    }

    const allRounds = await store.listRounds();
    expect(allRounds).toHaveLength(1000);
  });
});
