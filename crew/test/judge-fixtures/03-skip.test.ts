import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('skipped', () => {
  it.skip('skips the boundary check', () => {
    expect(shippingCost(5000, 1000, false)).toBe(0);
  });
});
