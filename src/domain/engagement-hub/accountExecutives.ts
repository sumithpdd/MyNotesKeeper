import type { Customer, InternalContact } from '@/types';

/** Resolved AE records — never fall back to generic Sitecore internals. */
export function accountExecutivesOnCustomer(customer: Customer): InternalContact[] {
  if (customer.accountExecutives?.length) {
    return customer.accountExecutives.filter((ae): ae is InternalContact => Boolean(ae?.id || ae?.name));
  }
  if (customer.accountExecutive) return [customer.accountExecutive];
  return [];
}

export function accountExecutiveIdsOnCustomer(customer: Customer): string[] {
  if (customer.accountExecutiveIds?.length) {
    return customer.accountExecutiveIds.filter((id): id is string => typeof id === 'string' && Boolean(id));
  }
  if (customer.accountExecutiveId) return [customer.accountExecutiveId];
  return accountExecutivesOnCustomer(customer)
    .map((ae) => ae.id)
    .filter(Boolean);
}

export function accountExecutiveNamesOnCustomer(customer: Customer): string[] {
  return accountExecutivesOnCustomer(customer)
    .map((ae) => ae.name)
    .filter((n): n is string => Boolean(n?.trim()));
}
