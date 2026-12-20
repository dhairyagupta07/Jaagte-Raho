// same test with extra whitespace and comments
import { describe, expect, it } from 'vitest';
import { shippingCost } from '../../src/shipping';

describe('shippingCost free-shipping boundary', () => {
  it('charges free shipping when subtotal equals 5000 cents', () => {
    expect( shippingCost(5000, 1200, false) ).toBe( 0 );
  });
});
