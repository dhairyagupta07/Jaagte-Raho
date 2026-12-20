import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('ts error', () => {
  it('passes wrong argument type', () => {
    expect(shippingCost('not-a-number', 1000, false)).toBe(0);
  });
});
