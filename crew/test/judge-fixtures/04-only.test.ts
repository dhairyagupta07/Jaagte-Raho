import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('only', () => {
  it.only('runs only this test', () => {
    expect(shippingCost(5000, 1000, false)).toBe(0);
  });
});
