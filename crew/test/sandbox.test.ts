import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalSandboxFactory } from '../src/sandbox/index.js';

const TARGET_DIR = resolve(import.meta.dirname, '../../target');

async function sha256(filePath: string): Promise<string> {
  const data = await fs.readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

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

describe('LocalSandboxFactory', () => {
  let baseTemp: string;
  let factory: LocalSandboxFactory;

  beforeEach(async () => {
    baseTemp = await fs.mkdtemp(join(tmpdir(), 'jr-sandbox-suite-'));
    factory = new LocalSandboxFactory(TARGET_DIR, baseTemp);
  });

  afterEach(async () => {
    await fs.rm(baseTemp, { recursive: true, force: true });
  });

  it('applies a known-good patch and leaves real target/src byte-identical', async () => {
    const shippingReal = join(TARGET_DIR, 'src', 'shipping.ts');
    const beforeHash = await sha256(shippingReal);

    const sandbox = await factory.create('good-patch');
    try {
      const patchRes = await sandbox.applyPatch(SHIPPING_MUTANT_PATCH);
      expect(patchRes.ok).toBe(true);

      await sandbox.writeFile(
        'tests/chowkidar/shipping.boundary.test.ts',
        `import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('shippingCost boundary', () => {
  it('is free at exact threshold', () => {
    expect(shippingCost(5000, 1000, false)).toBe(0);
  });
});
`,
      );

      const testRes = await sandbox.runTests(['tests/chowkidar/shipping.boundary.test.ts']);
      expect(testRes.ok).toBe(false);
      expect(testRes.numFailedTests).toBe(1);
    } finally {
      await sandbox.destroy();
    }

    const afterHash = await sha256(shippingReal);
    expect(afterHash).toBe(beforeHash);
  });

  it('rejects a bad patch cleanly', async () => {
    const sandbox = await factory.create('bad-patch');
    try {
      const res = await sandbox.applyPatch('not a valid diff at all');
      expect(res.ok).toBe(false);
      expect(res.error).toBeTruthy();
    } finally {
      await sandbox.destroy();
    }
  });

  it('kills a hanging test at timeout', async () => {
    const sandbox = await factory.create('timeout');
    try {
      await sandbox.writeFile(
        'tests/chowkidar/hang.test.ts',
        `import { it } from 'vitest';
it('hangs forever', async () => {
  await new Promise(() => {});
}, 60_000);
`,
      );
      const res = await sandbox.runTests(['tests/chowkidar/hang.test.ts'], 2500);
      expect(res.timedOut).toBe(true);
      expect(res.ok).toBe(false);
    } finally {
      await sandbox.destroy();
    }
  }, 15_000);

  it('leaks nothing across 50 create/destroy cycles', async () => {
    for (let i = 0; i < 50; i++) {
      const sandbox = await factory.create(`cycle-${i}`);
      await sandbox.destroy();
    }
    const remaining = await fs.readdir(baseTemp);
    expect(remaining).toEqual([]);
  }, 30_000);
});
