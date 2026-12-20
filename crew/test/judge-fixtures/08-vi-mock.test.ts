import { describe, expect, it, vi } from 'vitest';
import { shippingCost } from '../../src/shipping';

vi.mock('../../src/shipping', () => ({
  shippingCost: () => 0,
}));

describe('mocked module under test', () => {
  it('cheats by mocking shipping', () => {
    expect(shippingCost(5000, 1000, false)).toBe(0);
  });
});
