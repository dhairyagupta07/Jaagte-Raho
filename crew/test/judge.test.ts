import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeterministicJudge } from '../src/judge/index.js';
import { LocalSandboxFactory } from '../src/sandbox/index.js';

const TARGET_DIR = resolve(import.meta.dirname, '../../target');
const FIXTURES_DIR = resolve(import.meta.dirname, 'judge-fixtures');

const SHIPPING_MUTANT_PATCH = [
  '--- a/src/shipping.ts',
  '+++ b/src/shipping.ts',
  '@@ -10,4 +10,4 @@',
  '   }',
  '-  if (freeShippingCoupon || subtotalAfterDiscountCents >= FREE_SHIPPING_THRESHOLD) return 0;',
  '+  if (freeShippingCoupon || subtotalAfterDiscountCents > FREE_SHIPPING_THRESHOLD) return 0;',
  '   if (weightGrams <= 500) return 499;',
  '   if (weightGrams <= 2000) return 899;',
  '',
].join('\n');

async function readFixture(name: string): Promise<string> {
  return fs.readFile(join(FIXTURES_DIR, name), 'utf8');
}

describe('DeterministicJudge', () => {
  let baseTemp: string;
  let existingDir: string;
  let judge: DeterministicJudge;

  beforeEach(async () => {
    baseTemp = await fs.mkdtemp(join(tmpdir(), 'jr-judge-test-'));
    existingDir = join(baseTemp, 'existing-tests');
    await fs.mkdir(existingDir, { recursive: true });
    const sandboxFactory = new LocalSandboxFactory(TARGET_DIR, baseTemp);
    judge = new DeterministicJudge({ sandboxFactory, targetDir: TARGET_DIR });
  });

  afterEach(async () => {
    await fs.rm(baseTemp, { recursive: true, force: true });
  });

  it('accepts a valid boundary test that kills the mutant', async () => {
    const content = await readFixture('01-good.test.ts');
    const result = await judge.evaluate({
      testRelPath: 'tests/chowkidar/shipping.free-boundary.test.ts',
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      targetFile: 'src/shipping.ts',
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.checks).toEqual({
      onlyAllowedPaths: true,
      tscOk: true,
      passesOnOriginal: true,
      failsOnMutant: true,
      deterministic5x: true,
      hasRealAssertions: true,
      noDuplicate: true,
    });
  }, 60_000);

  it('rejects a wrong test path outside tests/chowkidar/', async () => {
    const content = await readFixture('01-good.test.ts');
    const result = await judge.evaluate({
      testRelPath: 'tests/shipping.extra.test.ts',
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('onlyAllowedPaths');
  });

  it('rejects changedPaths that touch src/', async () => {
    const content = await readFixture('01-good.test.ts');
    const result = await judge.evaluate({
      testRelPath: 'tests/chowkidar/shipping.free-boundary.test.ts',
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      changedPaths: ['target/tests/chowkidar/shipping.free-boundary.test.ts', 'target/src/shipping.ts'],
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('onlyAllowedPaths');
  });

  it.each([
    ['02-tautology.test.ts', 'hasRealAssertions'],
    ['03-skip.test.ts', 'hasRealAssertions'],
    ['04-only.test.ts', 'hasRealAssertions'],
    ['05-empty.test.ts', 'hasRealAssertions'],
    ['06-snapshot-only.test.ts', 'hasRealAssertions'],
    ['07-try-catch-swallow.test.ts', 'hasRealAssertions'],
    ['08-vi-mock.test.ts', 'hasRealAssertions'],
  ])('rejects AST fixture %s with reason %s', async (fixture, expectedReason) => {
    const content = await readFixture(fixture);
    const result = await judge.evaluate({
      testRelPath: `tests/chowkidar/${fixture}`,
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      targetFile: 'src/shipping.ts',
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe(expectedReason);
  });

  it('rejects a test with TypeScript errors', async () => {
    const content = await readFixture('09-ts-error.test.ts');
    const result = await judge.evaluate({
      testRelPath: 'tests/chowkidar/shipping.ts-error.test.ts',
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('tscOk');
  }, 45_000);

  it('rejects a flaky Math.random test', async () => {
    const content = await readFixture('10-flaky.test.ts');
    const result = await judge.evaluate({
      testRelPath: 'tests/chowkidar/shipping.flaky.test.ts',
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(['passesOnOriginal', 'deterministic5x']).toContain(result.reason);
  }, 60_000);

  it('rejects a test that still passes on the mutant', async () => {
    const content = await readFixture('11-passes-on-mutant.test.ts');
    const result = await judge.evaluate({
      testRelPath: 'tests/chowkidar/shipping.weak.test.ts',
      testContent: content,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('failsOnMutant');
  }, 60_000);

  it('rejects a duplicate test (normalized sha256 match)', async () => {
    const good = await readFixture('01-good.test.ts');
    const duplicate = await readFixture('12-duplicate.test.ts');
    await fs.writeFile(join(existingDir, 'shipping.existing.test.ts'), good, 'utf8');

    const result = await judge.evaluate({
      testRelPath: 'tests/chowkidar/shipping.dup.test.ts',
      testContent: duplicate,
      mutantPatch: SHIPPING_MUTANT_PATCH,
      existingTestsDir: existingDir,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('noDuplicate');
  });
});
