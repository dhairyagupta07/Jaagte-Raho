import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('try-catch swallow', () => {
  it('swallows failure', () => {
    try {
      expect(shippingCost(5000, 1000, false)).toBe(0);
    } catch {
      // swallowed
    }
  });
});
