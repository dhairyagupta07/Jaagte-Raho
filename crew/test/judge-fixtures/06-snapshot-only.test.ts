import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('snapshot only', () => {
  it('only snapshots', () => {
    expect(shippingCost(5000, 1000, false)).toMatchSnapshot();
  });
});
