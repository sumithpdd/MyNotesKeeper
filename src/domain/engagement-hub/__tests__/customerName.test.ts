import {
  customerNotFoundMessage,
  findCustomerByNormalizedName,
  normalizeCustomerNameKey,
} from '../customerName';

describe('normalizeCustomerNameKey', () => {
  it('trims, lowercases, and strips Ltd/Limited/plc', () => {
    expect(normalizeCustomerNameKey('  Acme Holidays Ltd.  ')).toBe('acme holidays');
    expect(normalizeCustomerNameKey('Acme Holidays Limited')).toBe('acme holidays');
    expect(normalizeCustomerNameKey('Widget Co plc')).toBe('widget');
  });
});

describe('findCustomerByNormalizedName', () => {
  const customers = [
    { customerName: 'Acme Holidays Ltd' },
    { customerName: 'Northwind Trading' },
  ];

  it('matches ignoring legal suffixes and case', () => {
    expect(findCustomerByNormalizedName(customers, 'acme holidays')).toEqual(customers[0]);
    expect(findCustomerByNormalizedName(customers, 'Acme Holidays Limited')).toEqual(customers[0]);
  });

  it('does not fuzzy-match a different account', () => {
    expect(findCustomerByNormalizedName(customers, 'Acme')).toBeUndefined();
  });
});

describe('customerNotFoundMessage', () => {
  it('tells agents to call create_customer first', () => {
    expect(customerNotFoundMessage('Acme Holidays')).toBe(
      'Customer not found: Acme Holidays. Call create_customer first.',
    );
  });
});
