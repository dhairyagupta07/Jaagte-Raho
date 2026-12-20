import { describe, expect, it } from 'vitest';
import type { ReportInput } from '../src/contracts.js';
import { generateMorningReport } from '../src/report/index.js';

describe('generateMorningReport', () => {
  it('renders all 10 required sections offline with escaped HTML', () => {
    const input: ReportInput = {
      run: {
        runId: 'run-demo-01',
        startedAt: '2026-12-21T22:00:00.000Z',
        status: 'done',
        config: { roundIntervalSec: 180, maxRounds: 50, budgetUsd: 15, difficulty: 3 },
        baseline: { mutationScore: 0.415, measuredAt: '2026-12-18T00:00:00.000Z' },
        counters: { rounds: 3, accepted: 2, rejected: 1, needsHuman: 1, spentUsd: 4.25 },
        lastCompletedRound: 3,
      },
      rounds: [
        {
          round: 1,
          phase: 'DONE',
          attempt: 1,
          file: 'src/cart.ts',
          mutant: {
            id: 'm1',
            description: 'Removed clampNonNegative() guard for stacked coupons <script>alert(1)</script>',
            patchPath: 'state/mutants/m1.patch',
            survivesExistingSuite: true,
          },
          test: { path: 'tests/chowkidar/cart.stacking.test.ts', sha256: 'abc' },
          judge: {
            accepted: true,
            checks: {
              onlyAllowedPaths: true,
              tscOk: true,
              passesOnOriginal: true,
              failsOnMutant: true,
              deterministic5x: true,
              hasRealAssertions: true,
              noDuplicate: true,
            },
            reason: null,
            feedback: 'Accepted',
          },
          commit: 'deadbeef',
          costUsd: 1.2,
          startedAt: '2026-12-21T22:00:00.000Z',
          updatedAt: '2026-12-21T22:05:00.000Z',
        },
        {
          round: 2,
          phase: 'NEEDS_HUMAN',
          attempt: 2,
          file: 'src/coupons.ts',
          mutant: {
            id: 'm2',
            description: 'Changed expiry >= to >',
            patchPath: 'state/mutants/m2.patch',
            survivesExistingSuite: true,
          },
          test: null,
          judge: {
            accepted: false,
            checks: {
              onlyAllowedPaths: true,
              tscOk: true,
              passesOnOriginal: true,
              failsOnMutant: false,
              deterministic5x: true,
              hasRealAssertions: true,
              noDuplicate: true,
            },
            reason: 'failsOnMutant',
            feedback: 'Did not kill mutant',
          },
          commit: null,
          costUsd: 0.8,
          startedAt: '2026-12-21T22:06:00.000Z',
          updatedAt: '2026-12-21T22:10:00.000Z',
        },
      ],
      events: [
        { ts: '2026-12-21T22:00:00.000Z', round: null, agent: 'orchestrator', type: 'run_started', msg: 'Started' },
        { ts: '2026-12-22T01:00:00.000Z', round: 1, agent: 'orchestrator', type: 'resumed', msg: 'Resumed round 1' },
        { ts: '2026-12-22T02:00:00.000Z', round: 2, agent: 'judge', type: 'rejected', msg: 'Tautology blocked', data: { reason: 'hasRealAssertions' } },
        { ts: '2026-12-22T05:12:00.000Z', round: null, agent: 'orchestrator', type: 'heartbeat', msg: 'Alive' },
      ],
      before: {
        summary: {
          measuredAt: '2026-12-18T00:00:00.000Z',
          mutationScore: 0.415,
          killed: 81,
          timeout: 0,
          survived: 95,
          noCoverage: 19,
          total: 259,
          perFile: {
            'src/cart.ts': { killed: 6, survived: 18, noCoverage: 2, timeout: 0, total: 47, score: 0.23 },
          },
        },
      },
      after: {
        summary: {
          measuredAt: '2026-12-22T05:15:00.000Z',
          mutationScore: 0.82,
          killed: 160,
          timeout: 0,
          survived: 25,
          noCoverage: 10,
          total: 259,
          perFile: {
            'src/cart.ts': { killed: 22, survived: 3, noCoverage: 1, timeout: 0, total: 47, score: 0.85 },
          },
        },
      },
      sonar: { status: 'OK', url: 'https://sonarcloud.io/project/overview?id=demo', newIssues: 0 },
    };

    const out = generateMorningReport(input);
    expect(out.html).toContain('41.5% → 82.0%');
    expect(out.html).toContain('Landmine Caught');
    expect(out.html).toContain('Scoreboard');
    expect(out.html).toContain('<svg');
    expect(out.html).toContain('Tests Added (1)');
    expect(out.html).toContain('Needs a Human (1)');
    expect(out.html).toContain('Rejected Attempts (1)');
    expect(out.html).toContain('Gate: OK');
    expect(out.html).toContain('Run Health');
    expect(out.html).toContain('How to Undo');
    // Must escape untrusted HTML
    expect(out.html).not.toContain('<script>alert(1)</script>');
    expect(out.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    // Zero external URLs except the optional Sonar link
    expect(out.html).not.toMatch(/src="https?:\/\//);
    expect(out.html).not.toMatch(/href="https:\/\/fonts\./);
    expect(out.markdown).toContain('## 10. How to Undo');
  });
});
