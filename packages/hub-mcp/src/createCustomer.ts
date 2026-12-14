import type { CreateCustomerData, Customer, InternalContact, Product } from '../../../src/types';
import { findCustomerByNormalizedName } from '../../../src/domain/engagement-hub/customerName';
import {
  accountExecutiveIdsOnCustomer,
  syncAccountExecutiveAssignments,
} from '../../../src/domain/engagement-hub/accountExecutives';
import { resolveProductIdsFromInput } from './resolveProducts';
import type { McpCaller } from './auth';

export type CreateCustomerIfExists = 'return' | 'update';

export type CreateCustomerInput = {
  customerName: string;
  website?: string;
  aboutCompany?: string;
  compellingEvent?: string;
  additionalInfo?: string;
  salesforceLink?: string;
  industry?: string;
  region?: string;
  perpetualOrSubscription?: 'Perpetual' | 'Subscription' | 'Churn';
  productIds?: string[];
  productLabels?: string[];
  accountExecutive?: { name: string; email?: string };
  partners?: { name: string; type?: string }[];
  ifExists?: CreateCustomerIfExists;
};

export type CreateCustomerResult =
  | {
      created: true;
      existing?: false;
      customerId: string;
      id: string;
      customerName: string;
      hubUrl: string;
      hubReviewUrl: string;
      accountExecutives: string[];
      partners: string[];
    }
  | {
      created: false;
      existing: true;
      updated?: boolean;
      customerId: string;
      id: string;
      customerName: string;
      hubUrl: string;
      hubReviewUrl: string;
      accountExecutives: string[];
      partners: string[];
      hint?: string;
    };

export type CreateCustomerDeps = {
  caller: McpCaller;
  requireWrite: (caller: McpCaller) => void;
  customers: Customer[];
  products: Product[];
  internalContacts: InternalContact[];
  createCustomerAdmin: (data: CreateCustomerData, userId: string) => Promise<string>;
  updateCustomerAdmin: (
    customerId: string,
    partial: Partial<CreateCustomerData> & Record<string, unknown>,
    userId: string,
  ) => Promise<void>;
  mergeCustomerProfileByCustomerIdAdmin: (
    customerId: string,
    patch: Record<string, unknown>,
    userId: string,
  ) => Promise<{ profileId: string; created: boolean }>;
  upsertInternalContactAdmin: (input: {
    name: string;
    email?: string;
    role?: string;
  }) => Promise<string>;
  upsertPartnerAdmin: (input: { name: string; type?: string }) => Promise<string>;
  buildAccountReviewUrl: (opts: { customerId: string }) => string;
};

export function resolveInternalContactId(
  directory: { id: string; name?: string; email?: string }[],
  search: { name: string; email?: string },
): string | undefined {
  const email = search.email?.trim().toLowerCase();
  if (email) {
    const byEmail = directory.find((c) => (c.email || '').trim().toLowerCase() === email);
    if (byEmail) return byEmail.id;
  }
  const q = search.name.trim().toLowerCase();
  if (!q) return undefined;
  const exact = directory.find((c) => (c.name || '').trim().toLowerCase() === q);
  if (exact) return exact.id;
  const partial = directory.find(
    (c) => (c.name || '').toLowerCase().includes(q) || q.includes((c.name || '').toLowerCase()),
  );
  return partial?.id;
}

function additionalInfoWithRegion(additionalInfo?: string, region?: string): string | undefined {
  const info = additionalInfo?.trim() || '';
  const r = region?.trim() || '';
  if (!r) return info || undefined;
  if (info.toLowerCase().includes(r.toLowerCase())) return info || undefined;
  return [info, `Region: ${r}`].filter(Boolean).join('\n');
}

export function buildCustomerFieldPatch(
  input: CreateCustomerInput,
  productIds: string[],
  existing?: Customer,
): Partial<CreateCustomerData> & Record<string, unknown> {
  const website = input.website?.trim();
  const aboutCompany = input.aboutCompany?.trim();
  const additionalInfo = additionalInfoWithRegion(input.additionalInfo, input.region);
  const patch: Partial<CreateCustomerData> & Record<string, unknown> = {};
  if (website) {
    patch.website = website;
    patch.websiteUrls = [website];
  }
  if (aboutCompany) {
    patch.aboutCompany = aboutCompany;
    patch.aboutCompanyLastUpdated = new Date();
  }
  if (input.compellingEvent?.trim()) patch.compellingEvent = input.compellingEvent.trim();
  if (additionalInfo) patch.additionalInfo = additionalInfo;
  if (input.salesforceLink?.trim()) patch.salesforceLink = input.salesforceLink.trim();
  if (input.perpetualOrSubscription) patch.perpetualOrSubscription = input.perpetualOrSubscription;
  if (productIds.length) patch.productIds = productIds;
  const vertical = input.industry?.trim();
  if (vertical) {
    patch.accountPlanning = {
      ...(existing?.accountPlanning || {}),
      research: {
        ...(existing?.accountPlanning?.research || {}),
        vertical,
      },
    };
  }
  return patch;
}

export async function executeCreateCustomer(
  input: CreateCustomerInput,
  deps: CreateCustomerDeps,
): Promise<CreateCustomerResult | { error: string }> {
  deps.requireWrite(deps.caller);
  const name = input.customerName.trim();
  if (!name) return { error: 'customerName is required' };

  const resolvedProducts = resolveProductIdsFromInput(deps.products, {
    productIds: input.productIds,
    productLabels: input.productLabels,
  });
  if (resolvedProducts.unresolved.length) {
    return {
      error: `Unknown product(s): ${resolvedProducts.unresolved.join(', ')}. Call list_products for ids/labels.`,
    };
  }

  const existing = findCustomerByNormalizedName(deps.customers, name);
  const ifExists: CreateCustomerIfExists = input.ifExists === 'update' ? 'update' : 'return';
  const fieldPatch = buildCustomerFieldPatch(input, resolvedProducts.ids, existing);

  const resultShape = (extra: {
    created: boolean;
    existing?: boolean;
    updated?: boolean;
    hint?: string;
    customerId: string;
    customerName: string;
    accountExecutives: string[];
    partners: string[];
  }): CreateCustomerResult => {
    const url = deps.buildAccountReviewUrl({ customerId: extra.customerId });
    return {
      ...extra,
      id: extra.customerId,
      hubUrl: url,
      hubReviewUrl: url,
    } as CreateCustomerResult;
  };

  if (existing && ifExists === 'return') {
    return resultShape({
      created: false,
      existing: true,
      customerId: existing.id,
      customerName: existing.customerName,
      accountExecutives: (existing.accountExecutives || []).map((a) => a.name).filter(Boolean),
      partners: (existing.partners || []).map((p) => p.name).filter(Boolean),
      hint: 'Account already exists. Call update_customer_account (or create_customer with ifExists: "update").',
    });
  }

  let aeId: string | undefined;
  if (input.accountExecutive?.name.trim()) {
    aeId =
      resolveInternalContactId(deps.internalContacts, input.accountExecutive) ||
      (await deps.upsertInternalContactAdmin({
        name: input.accountExecutive.name.trim(),
        email: input.accountExecutive.email,
        role: 'Account Executive',
      }));
  }

  const partnerIds: string[] = [];
  const partnerNames: string[] = [];
  for (const p of input.partners || []) {
    if (!p.name?.trim()) continue;
    const id = await deps.upsertPartnerAdmin({ name: p.name.trim(), type: p.type });
    partnerIds.push(id);
    partnerNames.push(p.name.trim());
  }

  const applyAeAndPartners = (base: Customer | undefined) => {
    const current = base ? accountExecutiveIdsOnCustomer(base) : [];
    const nextAe = aeId ? [...new Set([...current, aeId])] : [...new Set(current)];
    const synced = syncAccountExecutiveAssignments({
      previousCurrentIds: current,
      nextCurrentIds: nextAe,
      previousAssignments: base?.accountExecutiveAssignments,
      primaryId: aeId || nextAe[0],
    });
    const nextPartners = [...new Set([...(base?.partnerIds || []), ...partnerIds])];
    const internals = [...new Set([...(base?.internalContactIds || []), ...synced.currentIds])];
    return {
      accountExecutiveIds: synced.currentIds,
      accountExecutiveId: synced.primaryId,
      accountExecutiveAssignments: synced.assignments,
      internalContactIds: internals,
      partnerIds: nextPartners,
    };
  };

  if (existing) {
    const relations = applyAeAndPartners(existing);
    await deps.updateCustomerAdmin(
      existing.id,
      { ...fieldPatch, ...relations },
      deps.caller.uid,
    );
    await deps.mergeCustomerProfileByCustomerIdAdmin(existing.id, {}, deps.caller.uid);
    return resultShape({
      created: false,
      existing: true,
      updated: true,
      customerId: existing.id,
      customerName: existing.customerName,
      accountExecutives: aeId
        ? [...new Set([...(existing.accountExecutives || []).map((a) => a.name), input.accountExecutive!.name])]
        : (existing.accountExecutives || []).map((a) => a.name).filter(Boolean),
      partners: [...new Set([...(existing.partners || []).map((p) => p.name), ...partnerNames])],
    });
  }

  const relations = applyAeAndPartners(undefined);
  const createData: CreateCustomerData = {
    customerName: name,
    productIds: (fieldPatch.productIds as string[] | undefined) ?? resolvedProducts.ids,
    customerContactIds: [],
    internalContactIds: relations.internalContactIds,
    partnerIds: relations.partnerIds,
    sharePointUrl: '',
    salesforceLink: (fieldPatch.salesforceLink as string | undefined) ?? '',
    website: fieldPatch.website as string | undefined,
    websiteUrls: fieldPatch.websiteUrls as string[] | undefined,
    aboutCompany: fieldPatch.aboutCompany as string | undefined,
    aboutCompanyLastUpdated: fieldPatch.aboutCompanyLastUpdated as Date | undefined,
    compellingEvent: fieldPatch.compellingEvent as string | undefined,
    additionalInfo: fieldPatch.additionalInfo as string | undefined,
    perpetualOrSubscription: fieldPatch.perpetualOrSubscription as
      | CreateCustomerData['perpetualOrSubscription']
      | undefined,
    accountPlanning: fieldPatch.accountPlanning as CreateCustomerData['accountPlanning'],
    accountExecutiveIds: relations.accountExecutiveIds,
    accountExecutiveId: relations.accountExecutiveId,
    accountExecutiveAssignments: relations.accountExecutiveAssignments,
  };

  const customerId = await deps.createCustomerAdmin(createData, deps.caller.uid);
  await deps.mergeCustomerProfileByCustomerIdAdmin(customerId, {}, deps.caller.uid);

  return resultShape({
    created: true,
    customerId,
    customerName: name,
    accountExecutives: input.accountExecutive?.name ? [input.accountExecutive.name.trim()] : [],
    partners: partnerNames,
  });
}
