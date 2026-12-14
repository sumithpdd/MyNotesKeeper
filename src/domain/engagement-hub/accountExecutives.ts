import type {
  AccountExecutiveAssignment,
  AccountExecutiveChangeReason,
  InternalContact,
} from '@/types';

export type { AccountExecutiveAssignment, AccountExecutiveChangeReason } from '@/types';

export type CustomerAeFields = {
  accountExecutiveId?: string;
  accountExecutive?: InternalContact;
  accountExecutiveIds?: string[];
  accountExecutives?: InternalContact[];
  accountExecutiveAssignments?: AccountExecutiveAssignment[];
  formerAccountExecutives?: InternalContact[];
};

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
}

/** Firestore rejects `undefined` in nested fields — omit optional keys instead. */
export function compactAccountExecutiveAssignment(
  row: AccountExecutiveAssignment,
): AccountExecutiveAssignment {
  const out: AccountExecutiveAssignment = {
    internalContactId: row.internalContactId,
    status: row.status,
  };
  if (row.primary === true) out.primary = true;
  else if (row.primary === false) out.primary = false;
  if (row.startedAt) out.startedAt = row.startedAt;
  if (row.status === 'former' && row.endedAt) out.endedAt = row.endedAt;
  if (row.reason) out.reason = row.reason;
  if (row.note?.trim()) out.note = row.note.trim();
  return out;
}

function isoNow(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

export function accountExecutiveIdsOnCustomer(customer: CustomerAeFields): string[] {
  const fromCurrentAssignments = (customer.accountExecutiveAssignments || [])
    .filter((a) => a.status === 'current')
    .map((a) => a.internalContactId);
  if (fromCurrentAssignments.length) return uniqueIds(fromCurrentAssignments);
  if (customer.accountExecutiveIds?.length) {
    return uniqueIds(customer.accountExecutiveIds);
  }
  if (customer.accountExecutiveId) return [customer.accountExecutiveId];
  return accountExecutivesOnCustomer(customer)
    .map((ae) => ae.id)
    .filter(Boolean);
}

/** Resolved current AEs — never fall back to generic Sitecore internals. */
export function accountExecutivesOnCustomer(customer: CustomerAeFields): InternalContact[] {
  if (customer.accountExecutives?.length) {
    return customer.accountExecutives.filter((ae): ae is InternalContact => Boolean(ae?.id || ae?.name));
  }
  if (customer.accountExecutive) return [customer.accountExecutive];
  return [];
}

export function formerAccountExecutivesOnCustomer(customer: CustomerAeFields): InternalContact[] {
  if (customer.formerAccountExecutives?.length) return customer.formerAccountExecutives;
  return [];
}

export function accountExecutiveNamesOnCustomer(customer: CustomerAeFields): string[] {
  return accountExecutivesOnCustomer(customer)
    .map((ae) => ae.name)
    .filter((n): n is string => Boolean(n?.trim()));
}

export function allAccountExecutiveIdsOnCustomer(customer: CustomerAeFields): string[] {
  const fromHistory = (customer.accountExecutiveAssignments || []).map((a) => a.internalContactId);
  return uniqueIds([
    ...accountExecutiveIdsOnCustomer(customer),
    ...fromHistory,
    ...(customer.accountExecutiveId ? [customer.accountExecutiveId] : []),
  ]);
}

/**
 * Diff current AE ids vs the previous set. People removed stay on the account as former
 * (left, swap, industry coverage) instead of disappearing.
 */
export function syncAccountExecutiveAssignments(opts: {
  previousCurrentIds: string[];
  nextCurrentIds: string[];
  previousAssignments?: AccountExecutiveAssignment[];
  primaryId?: string;
  now?: Date;
  endReason?: AccountExecutiveChangeReason;
  endNote?: string;
}): {
  currentIds: string[];
  primaryId?: string;
  assignments: AccountExecutiveAssignment[];
} {
  const nextCurrentIds = uniqueIds(opts.nextCurrentIds);
  const previousCurrent = uniqueIds(
    opts.previousAssignments?.filter((a) => a.status === 'current').map((a) => a.internalContactId) ??
      opts.previousCurrentIds,
  );
  const now = isoNow(opts.now);
  const byId = new Map<string, AccountExecutiveAssignment>();
  for (const row of opts.previousAssignments || []) {
    if (row.internalContactId) byId.set(row.internalContactId, { ...row });
  }

  for (const id of nextCurrentIds) {
    const prev = byId.get(id);
    byId.set(
      id,
      compactAccountExecutiveAssignment({
        internalContactId: id,
        status: 'current',
        startedAt: prev?.status === 'current' && prev.startedAt ? prev.startedAt : now,
        primary: false,
        ...(prev?.status === 'current' && prev.note?.trim() ? { note: prev.note } : {}),
      }),
    );
  }

  for (const id of previousCurrent) {
    if (nextCurrentIds.includes(id)) continue;
    const prev = byId.get(id);
    const note = opts.endNote || prev?.note;
    byId.set(
      id,
      compactAccountExecutiveAssignment({
        internalContactId: id,
        status: 'former',
        startedAt: prev?.startedAt,
        endedAt: now,
        reason: opts.endReason || prev?.reason || 'swap',
        primary: false,
        ...(note?.trim() ? { note } : {}),
      }),
    );
  }

  const primaryId =
    (opts.primaryId && nextCurrentIds.includes(opts.primaryId) ? opts.primaryId : undefined) ||
    nextCurrentIds[0];
  const assignments = [...byId.values()].map((row) =>
    compactAccountExecutiveAssignment({
      ...row,
      primary: row.status === 'current' && row.internalContactId === primaryId,
    }),
  );
  assignments.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'current' ? -1 : 1;
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    return (b.startedAt || '').localeCompare(a.startedAt || '');
  });

  return {
    currentIds: nextCurrentIds,
    ...(primaryId ? { primaryId } : {}),
    assignments,
  };
}
