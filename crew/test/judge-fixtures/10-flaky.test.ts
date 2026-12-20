import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('flaky', () => {
  it('depends on Math.random', () => {
    const cost = shippingCost(5000, 1000, false);
    expect(cost + (Math.random() > 0.35 ? 1 : 0)).toBe(0);
  });
});
