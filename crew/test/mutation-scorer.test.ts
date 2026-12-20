import { describe, expect, it } from 'vitest';
import { summarizeStrykerReport } from '../src/mutation/index.js';

describe('summarizeStrykerReport', () => {
  it('computes overall and per-file mutation scores matching Stryker semantics', () => {
    const summary = summarizeStrykerReport(
      {
        files: {
          'src/shipping.ts': {
            mutants: [
              { status: 'Killed' },
              { status: 'Timeout' },
              { status: 'Survived' },
              { status: 'NoCoverage' },
              { status: 'CompileError' },
            ],
          },
          'src/tax.ts': {
            mutants: [{ status: 'Killed' }, { status: 'Killed' }],
          },
        },
      },
      '2026-12-20T18:00:00.000Z',
    );

    expect(summary.killed).toBe(3);
    expect(summary.timeout).toBe(1);
    expect(summary.survived).toBe(1);
    expect(summary.noCoverage).toBe(1);
    expect(summary.total).toBe(7);
    // valid = 3 + 1 + 1 + 1 = 6; detected = 4 → 4/6
    expect(summary.mutationScore).toBeCloseTo(4 / 6, 5);
    expect(summary.perFile['src/shipping.ts'].score).toBeCloseTo(0.5, 5);
    expect(summary.perFile['src/tax.ts'].score).toBe(1);
  });
});
