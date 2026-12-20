import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('misses boundary', () => {
  it('checks well above threshold so mutant survives', () => {
    expect(shippingCost(6000, 1000, false)).toBe(0);
  });
});
