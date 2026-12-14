/** Normalise account names for duplicate detection (trim, case, Ltd/Limited/plc). */
export function normalizeCustomerNameKey(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[.,'’]/g, '')
    .replace(/\b(limited|ltd|plc|llp|inc|llc|gmbh|co)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findCustomerByNormalizedName<T extends { customerName?: string }>(
  customers: T[],
  search: string,
): T | undefined {
  const key = normalizeCustomerNameKey(search);
  if (!key) return undefined;
  return customers.find((c) => normalizeCustomerNameKey(c.customerName || '') === key);
}

export function customerNotFoundMessage(customerName: string): string {
  return `Customer not found: ${customerName}. Call create_customer first.`;
}
