import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { generateText } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import {
  loadWorkspaceCatalogs,
  loadWorkspaceSnapshot,
} from '../../../src/lib/server/workspaceLoad';
import {
  createNoteAdmin,
  deleteNoteAdmin,
  updateNoteAdmin,
} from '../../../src/lib/server/notesAdmin';
import { createCustomerAdmin, updateCustomerAdmin } from '../../../src/lib/server/customersAdmin';
import { getAllInternalContactsAdmin } from '../../../src/lib/server/contactsAdmin';
import { mergeCustomerProfileByCustomerIdAdmin } from '../../../src/lib/server/customerProfilesAdmin';
import {
  createEngagementTaskAdmin,
  patchEngagementTaskAdmin,
} from '../../../src/lib/server/tasksAdmin';
import {
  createOpportunityAdmin,
  getOpportunitiesByCustomerAdmin,
  updateOpportunityAdmin,
} from '../../../src/lib/server/opportunitiesAdmin';
import {
  mergeStakeholderIdsOnCustomer,
  upsertCustomerContactAdmin,
  upsertInternalContactAdmin,
  upsertPartnerAdmin,
} from '../../../src/lib/server/stakeholdersAdmin';
import { aiService } from '../../../src/lib/ai';
import { geminiModelId } from '../../../src/lib/aiModel';
import { formatProductDisplayName } from '../../../src/lib/productDisplay';
import {
  accountReviewLinkLabel,
  buildAccountReviewUrl,
  hubPublicOrigin,
} from '../../../src/lib/hubDeepLinks';
import type { Customer } from '../../../src/types';
import {
  accountExecutiveIdsOnCustomer,
  accountExecutiveNamesOnCustomer,
  compactAccountExecutiveAssignment,
  syncAccountExecutiveAssignments,
} from '../../../src/domain/engagement-hub/accountExecutives';
import { customerNotFoundMessage } from '../../../src/domain/engagement-hub/customerName';
import { requireRead, requireWrite, resolveCaller } from './auth';
import { executeCreateCustomer } from './createCustomer';
import { errResult, okResult } from './json';
import { resolveProductIdsFromInput } from './resolveProducts';

function salesforceOpportunityIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const m = url.match(/\/Opportunity\/(006[A-Za-z0-9]{10,18})/i);
  return m?.[1] ?? null;
}

/** Match an existing opp by Salesforce URL/id, hub id, or exact name — never a short prefix (that would merge distinct deals). */
function findOpportunityForUpsert(
  opps: { id: string; opportunityName?: string; crmOpportunityUrl?: string }[],
  input: { opportunityId?: string; opportunityName: string; crmOpportunityUrl?: string },
) {
  if (input.opportunityId?.trim()) {
    const byId = opps.find((o) => o.id === input.opportunityId!.trim());
    if (byId) return byId;
  }
  const sfId = salesforceOpportunityIdFromUrl(input.crmOpportunityUrl);
  if (sfId) {
    const byCrm = opps.find((o) => (o.crmOpportunityUrl || '').includes(sfId));
    if (byCrm) return byCrm;
  }
  const name = input.opportunityName.trim().toLowerCase();
  return opps.find((o) => (o.opportunityName || '').trim().toLowerCase() === name);
}

function findCustomerByName(customers: Customer[], search: string) {
  const q = search.trim().toLowerCase();
  if (!q) return undefined;
  const exact = customers.find((c) => (c.customerName || '').trim().toLowerCase() === q);
  if (exact) return exact;
  return customers.find(
    (c) =>
      (c.customerName || '').toLowerCase().includes(q) ||
      q.includes((c.customerName || '').toLowerCase()),
  );
}

function matchesAccountExecutive(
  customer: Customer,
  search: string,
  includeFormer = false,
): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  const names = [
    ...accountExecutiveNamesOnCustomer(customer),
    ...(includeFormer ? (customer.formerAccountExecutives || []).map((ae) => ae.name || '') : []),
  ];
  return names.some((name) => name.toLowerCase().includes(q) || q.includes(name.toLowerCase()));
}

async function loadHubWorkspace() {
  const caller = await resolveCaller();
  requireRead(caller);
  const workspace = await loadWorkspaceSnapshot({ uid: caller.uid, email: caller.email });
  return { caller, workspace };
}

function geminiModel() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured on the server');
  return createGoogleGenerativeAI({ apiKey })(geminiModelId());
}

const stakeholderInputSchema = {
  customerName: z.string().min(1),
  primaryContactName: z
    .string()
    .optional()
    .describe('Sets primaryCustomerContactId on the account after linking'),
  sitecoreInternals: z
    .array(
      z.object({
        name: z.string().min(1),
        email: z.string().optional(),
        role: z.string().optional(),
        isAccountExecutive: z.boolean().optional(),
      }),
    )
    .optional(),
  customerContacts: z
    .array(
      z.object({
        name: z.string().min(1),
        email: z.string().optional(),
        role: z.string().optional(),
        companyName: z.string().optional(),
      }),
    )
    .optional(),
  partners: z
    .array(
      z.object({
        name: z.string().min(1),
        type: z.string().optional(),
        contacts: z
          .array(
            z.object({
              name: z.string().min(1),
              email: z.string().optional(),
              role: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
};

type StakeholderInput = z.infer<z.ZodObject<typeof stakeholderInputSchema>>;

function normName(s: string): string {
  return s.trim().toLowerCase();
}

async function linkStakeholdersForAccount(input: StakeholderInput) {
  const { caller, workspace } = await loadHubWorkspace();
  requireWrite(caller);
  const match = findCustomerByName(workspace.customers, input.customerName);
  if (!match) return errResult(customerNotFoundMessage(input.customerName));

  const customerContactIds: string[] = [];
  const internalContactIds: string[] = [];
  const partnerIds: string[] = [];
  const accountExecutiveIds: string[] = [];
  const contactIdByNormName = new Map<string, string>();

  for (const p of input.sitecoreInternals || []) {
    const id = await upsertInternalContactAdmin({
      name: p.name,
      email: p.email,
      role: p.role || 'Sitecore',
    });
    internalContactIds.push(id);
    contactIdByNormName.set(normName(p.name), id);
    if (p.isAccountExecutive) accountExecutiveIds.push(id);
  }

  for (const c of input.customerContacts || []) {
    const id = await upsertCustomerContactAdmin({
      name: c.name,
      email: c.email,
      role: c.role,
      companyName: c.companyName || match.customerName,
      customerId: match.id,
    });
    customerContactIds.push(id);
    contactIdByNormName.set(normName(c.name), id);
  }

  for (const p of input.partners || []) {
    const partnerId = await upsertPartnerAdmin({ name: p.name, type: p.type });
    partnerIds.push(partnerId);
    for (const pc of p.contacts || []) {
      const id = await upsertCustomerContactAdmin({
        name: pc.name,
        email: pc.email,
        role: pc.role || 'Partner',
        companyName: p.name,
        customerId: match.id,
      });
      customerContactIds.push(id);
      contactIdByNormName.set(normName(pc.name), id);
    }
  }

  await mergeStakeholderIdsOnCustomer(
    match.id,
    { customerContactIds, internalContactIds, partnerIds, accountExecutiveIds },
    caller.uid,
  );

  if (input.primaryContactName?.trim()) {
    const pid = contactIdByNormName.get(normName(input.primaryContactName));
    if (pid) {
      await updateCustomerAdmin(match.id, { primaryCustomerContactId: pid }, caller.uid);
    }
  }

  return okResult({
    customerName: match.customerName,
    customerId: match.id,
    linked: {
      customerContacts: customerContactIds.length,
      internalContacts: internalContactIds.length,
      partners: partnerIds.length,
      accountExecutives: accountExecutiveIds.length,
    },
  });
}

export function registerHubTools(server: McpServer): void {
  server.registerTool(
    'hub_overview',
    {
      description:
        'High-level counts for the signed-in user workspace (customers, opportunities, tasks, notes). Read-only.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const { workspace } = await loadHubWorkspace();
        return okResult({
          customers: workspace.customers.length,
          opportunities: workspace.opportunities.length,
          tasks: workspace.tasks.length,
          notes: workspace.notes.length,
          internalContacts: workspace.internalContacts.length,
          partners: workspace.partners.length,
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'list_products',
    {
      description:
        'Catalog of installable/owned products (XP versions, etc.). Use ids or labels with update_customer_account — SitecoreAI and Scrunch belong on opportunities, not this list. Read-only.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const caller = await resolveCaller();
        requireRead(caller);
        const catalogs = await loadWorkspaceCatalogs();
        return okResult({
          products: catalogs.products.map((p) => ({
            id: p.id,
            name: p.name,
            version: p.version,
            displayName: formatProductDisplayName(p),
            status: p.status,
          })),
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'research_company',
    {
      description:
        'Draft an About-the-company / industry-research brief from hub context (profile, notes, opps). Does not browse the live web. Save via update_customer_account aboutCompany. Read-only.',
      inputSchema: {
        customerName: z.string().min(1),
        extraFocus: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customerName, extraFocus }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const match = findCustomerByName(workspace.customers, customerName);
        if (!match) return errResult(`Customer not found: ${customerName}`);
        const profile = workspace.customerProfiles.find((p) => p.customerId === match.id);
        const notes = workspace.notes
          .filter((n) => n.customerId === match.id)
          .slice(0, 6)
          .map((n) => `- ${(n.notes || '').slice(0, 280)}`)
          .join('\n');
        const opps = workspace.opportunities
          .filter((o) => o.customerId === match.id)
          .map((o) => `${o.opportunityName} (${o.currentStage})`)
          .join('; ');
        const research = await aiService.generateCompanyResearch({
          customerName: match.customerName,
          website: match.website || match.websiteUrls?.[0],
          products: (match.products || []).map((p) => formatProductDisplayName(p)).join(', '),
          hostingLocation: match.hostingLocation,
          compellingEvent: match.compellingEvent,
          partners: (match.partners || []).map((p) => p.name).join(', '),
          aboutCompany: match.aboutCompany,
          businessProblem: profile?.businessProblem,
          whyUs: profile?.whyUs,
          whyNow: profile?.whyNow,
          useCases: [profile?.customerUseCase1, profile?.customerUseCase2, profile?.customerUseCase3]
            .filter((u) => u?.trim())
            .join('; '),
          recentNotes: notes,
          opportunities: opps,
          extraFocus,
        });
        return okResult({
          customerId: match.id,
          hubReviewUrl: buildAccountReviewUrl({ customerId: match.id }),
          research,
          hint: 'Save with update_customer_account { aboutCompany: <research> }',
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'account_review_url',
    {
      description:
        'Return the Customer Engagement Hub URL to open an account for review in the browser. Always share hubReviewUrl with the user after account changes. Read-only.',
      inputSchema: {
        customerName: z.string().min(1),
        opportunityName: z
          .string()
          .optional()
          .describe('Optional — deep-link to this opportunity on the account'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customerName, opportunityName }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const match = findCustomerByName(workspace.customers, customerName);
        if (!match) return okResult({ found: false, customerName });
        let opportunityId: string | undefined;
        if (opportunityName?.trim()) {
          const opps = workspace.opportunities.filter((o) => o.customerId === match.id);
          const q = opportunityName.trim().toLowerCase();
          const hit = opps.find(
            (o) =>
              (o.opportunityName || '').toLowerCase().includes(q) ||
              q.includes((o.opportunityName || '').toLowerCase()),
          );
          opportunityId = hit?.id;
        }
        const hubReviewUrl = buildAccountReviewUrl({
          customerId: match.id,
          opportunityId,
        });
        return okResult({
          found: true,
          customerName: match.customerName,
          customerId: match.id,
          hubReviewUrl,
          hubReviewLinkLabel: accountReviewLinkLabel(match.customerName),
          salesforceLink: match.salesforceLink || undefined,
          opportunityId: opportunityId ?? null,
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'search_customers',
    {
      description:
        'Search customers by account name and/or Account Executive. Returns AE names, partners, and hub links. Read-only.',
      inputSchema: {
        query: z.string().optional().describe('Partial account name'),
        accountExecutive: z
          .string()
          .optional()
          .describe('Filter by AE name, e.g. Jordan Blake'),
        limit: z.number().int().min(1).max(80).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, accountExecutive, limit }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const q = (query || '').trim().toLowerCase();
        const max = limit ?? 40;
        const matches = workspace.customers
          .filter((c) => {
            const nameOk = !q || (c.customerName || '').toLowerCase().includes(q);
            const aeOk = !accountExecutive?.trim() || matchesAccountExecutive(c, accountExecutive);
            return nameOk && aeOk;
          })
          .slice(0, max)
          .map((c) => ({
            id: c.id,
            customerName: c.customerName,
            salesforceLink: c.salesforceLink || undefined,
            hubReviewUrl: buildAccountReviewUrl({ customerId: c.id }),
            accountExecutives: accountExecutiveNamesOnCustomer(c),
            partners: (c.partners || []).map((p) => p.name),
          }));
        return okResult({
          query: query || '',
          accountExecutive: accountExecutive || '',
          count: matches.length,
          hubOrigin: hubPublicOrigin(),
          customers: matches,
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'create_customer',
    {
      description:
        'Create a new customer account. Use before update_customer_account / set_account_stakeholders / add_customer_note / upsert_opportunity on a new prospect. Idempotent on normalised name (Ltd/Limited/plc ignored). Requires write scope.',
      inputSchema: {
        customerName: z.string().min(1).describe('Account name, e.g. Acme Holidays'),
        website: z.string().optional(),
        aboutCompany: z.string().optional(),
        compellingEvent: z.string().optional(),
        additionalInfo: z.string().optional(),
        salesforceLink: z.string().optional(),
        industry: z.string().optional().describe('Stored on accountPlanning.research.vertical'),
        region: z.string().optional().describe('Recorded in additionalInfo (no separate region field)'),
        perpetualOrSubscription: z.enum(['Perpetual', 'Subscription', 'Churn']).optional(),
        productIds: z
          .array(z.string())
          .optional()
          .describe('Catalog ids — call list_products. Same as update_customer_account.'),
        productLabels: z
          .array(z.string())
          .optional()
          .describe('Product labels resolved like update_customer_account, e.g. ["XP 10.3"]'),
        accountExecutive: z
          .object({
            name: z.string().min(1),
            email: z.string().optional(),
          })
          .optional()
          .describe('Resolved against list_internal_contacts; assigned like assign_account_executives'),
        partners: z
          .array(
            z.object({
              name: z.string().min(1),
              type: z.string().optional(),
            }),
          )
          .optional(),
        ifExists: z
          .enum(['return', 'update'])
          .optional()
          .describe('If a matching account exists: return it (default) or patch supplied fields'),
      },
    },
    async (input) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        const result = await executeCreateCustomer(input, {
          caller,
          requireWrite,
          customers: workspace.customers,
          products: workspace.products,
          internalContacts: workspace.internalContacts,
          createCustomerAdmin,
          updateCustomerAdmin,
          mergeCustomerProfileByCustomerIdAdmin,
          upsertInternalContactAdmin,
          upsertPartnerAdmin,
          buildAccountReviewUrl,
        });
        if ('error' in result) return errResult(result.error);
        return okResult(result);
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'list_internal_contacts',
    {
      description:
        'List Sitecore internal contacts (AEs, SCs, etc.) from the hub directory. Use before assigning an AE. Read-only.',
      inputSchema: {
        query: z.string().optional().describe('Partial name, e.g. Blake or Jord'),
        role: z.string().optional().describe('Filter by role, e.g. Account Executive'),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, role, limit }) => {
      try {
        const caller = await resolveCaller();
        requireRead(caller);
        const all = await getAllInternalContactsAdmin();
        const q = (query || '').trim().toLowerCase();
        const r = (role || '').trim().toLowerCase();
        const max = limit ?? 50;
        const contacts = all
          .filter((c) => {
            const nameOk = !q || (c.name || '').toLowerCase().includes(q);
            const roleOk = !r || (c.role || '').toLowerCase().includes(r);
            return nameOk && roleOk;
          })
          .slice(0, max)
          .map((c) => ({ id: c.id, name: c.name, role: c.role, email: c.email }));
        return okResult({ query: query || '', role: role || '', count: contacts.length, contacts });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'list_accounts_for_ae',
    {
      description:
        'List hub accounts whose Account Executive matches the given name (current coverage). Set includeFormer for lifetime history (leavers, swaps). Read-only.',
      inputSchema: {
        accountExecutive: z.string().min(2).describe('AE name, e.g. Jordan Blake'),
        includeFormer: z
          .boolean()
          .optional()
          .describe('Also include accounts where this person is a former AE'),
        limit: z.number().int().min(1).max(80).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ accountExecutive, includeFormer, limit }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const max = limit ?? 50;
        const customers = workspace.customers
          .filter((c) => matchesAccountExecutive(c, accountExecutive, includeFormer === true))
          .slice(0, max)
          .map((c) => ({
            id: c.id,
            customerName: c.customerName,
            hubReviewUrl: buildAccountReviewUrl({ customerId: c.id }),
            accountExecutives: accountExecutiveNamesOnCustomer(c),
            formerAccountExecutives: (c.formerAccountExecutives || []).map((ae) => ae.name),
            partners: (c.partners || []).map((p) => p.name),
          }));
        return okResult({
          accountExecutive,
          includeFormer: includeFormer === true,
          count: customers.length,
          customers,
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'account_status',
    {
      description:
        'Engagement snapshot for one account: profile fields, open opportunities, recent notes, linked tasks. Read-only.',
      inputSchema: { customerName: z.string().min(1) },
      annotations: { readOnlyHint: true },
    },
    async ({ customerName }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const match = findCustomerByName(workspace.customers, customerName);
        if (!match) {
          return okResult({ found: false, customerName, message: 'No matching customer' });
        }
        const notes = workspace.notes
          .filter((n) => n.customerId === match.id)
          .slice(0, 15)
          .map((n) => ({
            id: n.id,
            noteDate: n.noteDate,
            preview: (n.notes || '').slice(0, 400),
            seConfidence: n.seConfidence,
          }));
        const opps = workspace.opportunities
          .filter((o) => o.customerId === match.id)
          .map((o) => ({
            id: o.id,
            name: o.opportunityName,
            stage: o.currentStage,
            crmOpportunityUrl: o.crmOpportunityUrl,
            owner: o.owner?.name,
          }));
        const tasks = workspace.tasks
          .filter((t) => t.customerId === match.id)
          .slice(0, 20)
          .map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            dueDate: t.dueDate,
          }));
        const profile = workspace.customerProfiles.find((p) => p.customerId === match.id);
        const hubReviewUrl = buildAccountReviewUrl({ customerId: match.id });
        return okResult({
          found: true,
          hubReviewUrl,
          hubReviewLinkLabel: accountReviewLinkLabel(match.customerName),
          customer: {
            id: match.id,
            customerName: match.customerName,
            accountExecutives: accountExecutiveNamesOnCustomer(match),
            accountExecutiveIds: accountExecutiveIdsOnCustomer(match),
            formerAccountExecutives: (match.formerAccountExecutives || []).map((ae) => ae.name),
            accountExecutiveAssignments: match.accountExecutiveAssignments || [],
            salesforceLink: match.salesforceLink,
            website: match.website,
            productIds: match.productIds ?? [],
            products: (match.products || []).map((p) => formatProductDisplayName(p)),
            partners: (match.partners || []).map((p) => p.name),
            frontEndTech: match.frontEndTech,
            migrationNotes: match.migrationNotes?.slice(0, 500),
            additionalInfo: match.additionalInfo,
            aboutCompany: match.aboutCompany?.slice(0, 1200),
            aboutCompanyLastUpdated: match.aboutCompanyLastUpdated,
            mergedNotes: match.mergedNotes?.slice(0, 500),
            compellingEvent: match.compellingEvent,
            existingMigrationOpp: match.existingMigrationOpp,
            hostingLocation: match.hostingLocation,
            perpetualOrSubscription: match.perpetualOrSubscription,
            migrationComplexity: match.migrationComplexity,
          },
          profile: profile
            ? {
                businessProblem: profile.businessProblem?.slice(0, 500),
                whyUs: profile.whyUs?.slice(0, 300),
                whyNow: profile.whyNow?.slice(0, 300),
                discovery: profile.discovery,
                techSelect: profile.techSelect,
                seInvolvement: profile.seInvolvement,
                seInvolvementDetail: profile.seInvolvementDetail,
                seConfidence: profile.seConfidence,
                seProductFitAssessment: profile.seProductFitAssessment,
                seValidatedQualification: profile.seValidatedQualification,
                servicesInvolvement: profile.servicesInvolvement,
                servicesFitAssessment: profile.servicesFitAssessment,
                servicesConfidence: profile.servicesConfidence,
                servicesNotes: profile.servicesNotes?.slice(0, 400),
                customerObjective1: profile.customerObjective1,
                customerObjective2: profile.customerObjective2,
                customerObjective3: profile.customerObjective3,
                customerObjectivesDetails: profile.customerObjectivesDetails?.slice(0, 500),
                customerUseCase1: profile.customerUseCase1,
                customerUseCase2: profile.customerUseCase2,
                customerUseCase3: profile.customerUseCase3,
                knownTechnicalRisks: profile.knownTechnicalRisks?.slice(0, 300),
              }
            : null,
          opportunities: opps.map((o) => ({
            ...o,
            hubReviewUrl: buildAccountReviewUrl({
              customerId: match.id,
              opportunityId: o.id,
            }),
          })),
          notes,
          tasks,
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'list_tasks',
    {
      description: 'List engagement tasks, optionally filtered by customer name or Kanban status.',
      inputSchema: {
        customerName: z.string().optional(),
        status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customerName, status, limit }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        let tasks = workspace.tasks;
        if (customerName?.trim()) {
          const c = findCustomerByName(workspace.customers, customerName);
          if (!c) return okResult({ count: 0, tasks: [], message: 'Customer not found' });
          tasks = tasks.filter((t) => t.customerId === c.id);
        }
        if (status) tasks = tasks.filter((t) => t.status === status);
        const max = limit ?? 40;
        const slice = tasks.slice(0, max).map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          dueDate: t.dueDate,
          customerId: t.customerId,
        }));
        return okResult({ count: slice.length, tasks: slice });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'list_customer_notes',
    {
      description: 'List notes for an account (includes note ids for update/delete). Read-only.',
      inputSchema: {
        customerName: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customerName, limit }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const match = findCustomerByName(workspace.customers, customerName);
        if (!match) return okResult({ found: false, customerName });
        const max = limit ?? 25;
        const notes = workspace.notes
          .filter((n) => n.customerId === match.id)
          .slice(0, max)
          .map((n) => ({
            id: n.id,
            noteDate: n.noteDate,
            seConfidence: n.seConfidence,
            preview: (n.notes || '').slice(0, 280),
          }));
        return okResult({ found: true, customerName: match.customerName, count: notes.length, notes });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'delete_customer_note',
    {
      description: 'Delete a customer note by id (from list_customer_notes). Requires write scope.',
      inputSchema: {
        noteId: z.string().min(1),
        customerName: z.string().optional().describe('Safety check — must match note customer if provided'),
      },
    },
    async ({ noteId, customerName }) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const note = workspace.notes.find((n) => n.id === noteId);
        if (!note) return errResult(`Note not found: ${noteId}`);
        if (customerName?.trim()) {
          const match = findCustomerByName(workspace.customers, customerName);
          if (!match || note.customerId !== match.id) {
            return errResult('Note does not belong to that customer');
          }
        }
        await deleteNoteAdmin(noteId);
        return okResult({ deleted: true, noteId });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'update_customer_note',
    {
      description: 'Update note text or date by id. Requires write scope.',
      inputSchema: {
        noteId: z.string().min(1),
        notes: z.string().optional(),
        noteDate: z.string().optional(),
        seConfidence: z.enum(['Green', 'Yellow', 'Red', 'Not Applicable']).optional(),
      },
    },
    async ({ noteId, notes, noteDate, seConfidence }) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const note = workspace.notes.find((n) => n.id === noteId);
        if (!note) return errResult(`Note not found: ${noteId}`);
        await updateNoteAdmin(
          {
            id: noteId,
            ...(notes !== undefined ? { notes } : {}),
            ...(noteDate ? { noteDate: new Date(noteDate) } : {}),
            ...(seConfidence ? { seConfidence } : {}),
          },
          caller.uid,
        );
        return okResult({ updated: true, noteId, customerId: note.customerId });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'add_customer_note',
    {
      description:
        'Add a customer note (same as hub UI) on an existing account. For a new prospect, call create_customer first. Requires MCP write scope. Uses authenticated user as createdBy.',
      inputSchema: {
        customerName: z.string().min(1),
        notes: z.string().min(1),
        noteDate: z.string().optional().describe('ISO date; defaults to today'),
        seConfidence: z.enum(['Green', 'Yellow', 'Red', 'Not Applicable']).optional(),
      },
    },
    async ({ customerName, notes, noteDate, seConfidence }) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const match = findCustomerByName(workspace.customers, customerName);
        if (!match) return errResult(customerNotFoundMessage(customerName));
        const when = noteDate ? new Date(noteDate) : new Date();
        const id = await createNoteAdmin(
          {
            customerId: match.id,
            notes: notes.trim(),
            noteDate: when,
            createdBy: caller.uid,
            updatedBy: caller.uid,
            seConfidence: seConfidence ?? 'Yellow',
            otherFields: {},
          },
          caller.uid,
        );
        return okResult({ created: true, noteId: id, customerName: match.customerName });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'create_engagement_task',
    {
      description:
        'Create a Kanban/calendar task linked to a customer. Requires MCP write scope.',
      inputSchema: {
        title: z.string().min(1),
        customerName: z.string().optional(),
        description: z.string().optional(),
        dueDate: z.string().optional().describe('ISO date'),
        status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
        categoryName: z
          .string()
          .optional()
          .describe('Task kind name, e.g. Meeting Preparation; defaults to first category'),
      },
    },
    async ({ title, customerName, description, dueDate, status, categoryName }) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        let customerId: string | null = null;
        if (customerName?.trim()) {
          const c = findCustomerByName(workspace.customers, customerName);
          if (!c) return errResult(customerNotFoundMessage(customerName));
          customerId = c.id;
        }
        const categories = workspace.taskCategories;
        if (!categories.length) return errResult('No task categories in workspace');
        const cat =
          (categoryName &&
            categories.find(
              (c) => c.name.toLowerCase() === categoryName.trim().toLowerCase(),
            )) ||
          categories.find((c) => c.name === 'Meeting Preparation') ||
          categories[0];
        const task = await createEngagementTaskAdmin(
          {
            title: title.trim(),
            description: description?.trim(),
            categoryIds: [cat.id],
            customerId,
            status: status ?? 'todo',
            dueDate: dueDate ? new Date(dueDate) : null,
            createdBy: caller.uid,
            updatedBy: caller.uid,
          },
          caller.uid,
        );
        return okResult({ created: true, taskId: task.id, title: task.title, category: cat.name });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  const stakeholderDescriptions = {
    set_account_stakeholders:
      'Add or update account stakeholders on an existing customer. For a new prospect, call create_customer first. Set isAccountExecutive on Sitecore internals to assign the AE. Requires write scope.',
    link_stakeholders_for_account:
      'Alias of set_account_stakeholders — links customerContactIds, internalContactIds, partnerIds, accountExecutiveIds on the account.',
  };

  for (const [toolName, description] of Object.entries(stakeholderDescriptions)) {
    server.registerTool(
      toolName,
      { description, inputSchema: stakeholderInputSchema },
      async (input) => {
        try {
          return await linkStakeholdersForAccount(input as StakeholderInput);
        } catch (e) {
          return errResult(e instanceof Error ? e.message : String(e));
        }
      },
    );
  }

  server.registerTool(
    'assign_account_executives',
    {
      description:
        'Add or end Account Executives on an existing account without replacing the others. For a new prospect, call create_customer first. Use for multiple current AEs, industry coverage, swaps, or someone leaving. Requires write scope.',
      inputSchema: {
        customerName: z.string().min(1),
        add: z
          .array(
            z.object({
              name: z.string().min(1),
              email: z.string().optional(),
              primary: z.boolean().optional(),
              note: z.string().optional().describe('e.g. higher-education coverage'),
            }),
          )
          .optional(),
        end: z
          .array(
            z.object({
              name: z.string().min(1),
              reason: z.enum(['left', 'swap', 'industry', 'coverage', 'other']).optional(),
              note: z.string().optional(),
            }),
          )
          .optional(),
        primaryName: z.string().optional().describe('Lead AE when several are current'),
      },
    },
    async (input) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const match = findCustomerByName(workspace.customers, input.customerName);
        if (!match) return errResult(customerNotFoundMessage(input.customerName));
        if (!input.add?.length && !input.end?.length && !input.primaryName?.trim()) {
          return errResult('Provide add, end, and/or primaryName');
        }

        const addIds: string[] = [];
        const addNotes = new Map<string, string>();
        for (const row of input.add || []) {
          const id = await upsertInternalContactAdmin({
            name: row.name,
            email: row.email,
            role: 'Account Executive',
          });
          addIds.push(id);
          if (row.note?.trim()) addNotes.set(id, row.note.trim());
        }

        const directory = [
          ...workspace.internalContacts,
          ...(match.accountExecutives || []),
          ...(match.formerAccountExecutives || []),
        ];
        const endIds: string[] = [];
        const endMeta = new Map<string, { reason?: 'left' | 'swap' | 'industry' | 'coverage' | 'other'; note?: string }>();
        for (const row of input.end || []) {
          const q = row.name.trim().toLowerCase();
          const hit = directory.find((c) => (c.name || '').trim().toLowerCase() === q)
            || directory.find((c) => (c.name || '').toLowerCase().includes(q));
          if (!hit) return errResult(`Cannot end AE — Sitecore contact not found: ${row.name}`);
          endIds.push(hit.id);
          endMeta.set(hit.id, { reason: row.reason, note: row.note });
        }

        const current = accountExecutiveIdsOnCustomer(match);
        const next = [...new Set([...current, ...addIds])].filter((id) => !endIds.includes(id));
        let primaryId = next[0];
        if (input.primaryName?.trim()) {
          const q = input.primaryName.trim().toLowerCase();
          const fromAdd = (input.add || []).find((a) => a.name.trim().toLowerCase() === q);
          if (fromAdd) {
            const idx = (input.add || []).findIndex((a) => a.name.trim().toLowerCase() === q);
            if (idx >= 0) primaryId = addIds[idx];
          } else {
            const hit = [...(match.accountExecutives || []), ...directory].find(
              (c) => (c.name || '').trim().toLowerCase() === q,
            );
            if (hit && next.includes(hit.id)) primaryId = hit.id;
          }
        } else {
          const marked = (input.add || []).find((a) => a.primary);
          if (marked) {
            const idx = (input.add || []).findIndex((a) => a.primary);
            if (idx >= 0) primaryId = addIds[idx];
          }
        }

        const synced = syncAccountExecutiveAssignments({
          previousCurrentIds: current,
          nextCurrentIds: next,
          previousAssignments: match.accountExecutiveAssignments,
          primaryId,
          endReason: input.end?.[0]?.reason,
        });
        const assignments = synced.assignments.map((row) => {
          const ended = endMeta.get(row.internalContactId);
          const addedNote = addNotes.get(row.internalContactId);
          return compactAccountExecutiveAssignment({
            ...row,
            ...(ended && row.status === 'former'
              ? { reason: ended.reason || row.reason, note: ended.note || row.note }
              : {}),
            ...(addedNote && row.status === 'current' ? { note: addedNote } : {}),
          });
        });

        await updateCustomerAdmin(
          match.id,
          {
            accountExecutiveIds: synced.currentIds,
            accountExecutiveId: synced.primaryId,
            accountExecutiveAssignments: assignments,
            internalContactIds: [...new Set([...(match.internalContactIds || []), ...synced.currentIds, ...addIds])],
          },
          caller.uid,
        );

        return okResult({
          updated: true,
          customerId: match.id,
          customerName: match.customerName,
          currentAccountExecutiveIds: synced.currentIds,
          assignments,
          hubReviewUrl: buildAccountReviewUrl({ customerId: match.id }),
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'update_customer_account',
    {
      description:
        'Patch an existing account (rename, products, migration, Salesforce link). For a new prospect, call create_customer first. Replaces the full productIds list when provided. Requires write scope.',
      inputSchema: {
        customerName: z.string().min(1).describe('Current account name (or unique fragment) to find the record'),
        newCustomerName: z
          .string()
          .min(1)
          .optional()
          .describe('Rename the account, e.g. Acme → Acme Holidays'),
        existingMigrationOpp: z.string().optional().describe('yes | no'),
        perpetualOrSubscription: z.enum(['Perpetual', 'Subscription', 'Churn']).optional(),
        hostingLocation: z.string().optional(),
        frontEndTech: z.string().optional(),
        migrationComplexity: z.string().optional(),
        compellingEvent: z.string().optional(),
        migrationNotes: z.string().optional(),
        mergedNotes: z.string().optional(),
        salesforceLink: z.string().optional(),
        additionalInfo: z.string().optional(),
        aboutCompany: z.string().optional().describe('Company snapshot, market trends, industry research'),
        website: z.string().optional(),
        productIds: z
          .array(z.string())
          .optional()
          .describe('Replaces owned products. Catalog ids — call list_products. Not opportunity names.'),
        productLabels: z
          .array(z.string())
          .optional()
          .describe('Replaces owned products by label, e.g. ["XP 10.3"]. Resolved against list_products.'),
      },
    },
    async (input) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const match = findCustomerByName(workspace.customers, input.customerName);
        if (!match) return errResult(customerNotFoundMessage(input.customerName));
        const { customerName: _n, newCustomerName, productIds, productLabels, ...rest } = input;
        const patch: Record<string, unknown> = { ...rest };
        if (newCustomerName?.trim() && newCustomerName.trim() !== match.customerName) {
          const renamed = newCustomerName.trim();
          const clash = workspace.customers.find(
            (c) =>
              c.id !== match.id &&
              (c.customerName || '').trim().toLowerCase() === renamed.toLowerCase(),
          );
          if (clash) {
            return errResult(`Another account already uses the name "${renamed}" (${clash.id}).`);
          }
          patch.customerName = renamed;
        }
        if (typeof rest.aboutCompany === 'string') {
          patch.aboutCompanyLastUpdated = new Date();
        }
        if (productIds !== undefined || productLabels !== undefined) {
          const resolved = resolveProductIdsFromInput(workspace.products, { productIds, productLabels });
          if (resolved.unresolved.length) {
            return errResult(
              `Unknown product(s): ${resolved.unresolved.join(', ')}. Call list_products for ids/labels.`,
            );
          }
          patch.productIds = resolved.ids;
        }
        await updateCustomerAdmin(match.id, patch, caller.uid);
        return okResult({
          updated: true,
          customerId: match.id,
          customerName: (patch.customerName as string | undefined) ?? match.customerName,
          productIds: patch.productIds ?? match.productIds,
          productsDisplay: (patch.productIds as string[] | undefined)
            ? (patch.productIds as string[]).map((id) => {
                const p = workspace.products.find((x) => x.id === id);
                return p ? formatProductDisplayName(p) : id;
              })
            : (match.products || []).map((p) => formatProductDisplayName(p)),
          hubReviewUrl: buildAccountReviewUrl({ customerId: match.id }),
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'update_customer_profile',
    {
      description:
        'Patch customer profile on an existing account (business problem, why us/now, SE/Services/Success planning). For a new prospect, call create_customer first. Creates profile if missing. Requires write scope.',
      inputSchema: {
        customerName: z.string().min(1),
        businessProblem: z.string().optional(),
        whyUs: z.string().optional(),
        whyNow: z.string().optional(),
        seInvolvement: z.enum(['Yes', 'No', 'Not Needed', '']).optional(),
        seInvolvementDetail: z.string().optional(),
        seNotes: z.string().optional(),
        seProductFitAssessment: z.enum(['Green', 'Yellow', 'Red', 'Not Applicable', '']).optional(),
        seConfidence: z.enum(['Green', 'Yellow', 'Red', 'Not Applicable', '']).optional(),
        seValidatedQualification: z.boolean().optional(),
        servicesInvolvement: z.string().optional(),
        servicesFitAssessment: z.enum(['Green', 'Yellow', 'Red', 'Not Applicable', '']).optional(),
        servicesConfidence: z.enum(['Green', 'Yellow', 'Red', 'Not Applicable', '']).optional(),
        servicesNotes: z.string().optional(),
        customerObjective1: z.string().optional(),
        customerObjective2: z.string().optional(),
        customerObjective3: z.string().optional(),
        customerObjectivesDetails: z.string().optional(),
        customerUseCase1: z.string().optional(),
        customerUseCase2: z.string().optional(),
        customerUseCase3: z.string().optional(),
        techSelect: z.boolean().optional(),
        preDiscovery: z.boolean().optional(),
        discovery: z.string().optional(),
        discoveryNotesAttached: z.boolean().optional(),
        techDeepDive: z.string().optional(),
        infoSecCompleted: z.boolean().optional(),
        knownTechnicalRisks: z.string().optional(),
        mitigationPlan: z.string().optional(),
        seProductNotGreenReason: z.string().optional(),
        seConfidenceNotGreenReason: z.string().optional(),
        totalDemos: z.number().int().min(0).optional(),
        latestDemoDryRun: z.boolean().optional(),
      },
    },
    async (input) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const match = findCustomerByName(workspace.customers, input.customerName);
        if (!match) return errResult(customerNotFoundMessage(input.customerName));
        const { customerName: _n, ...patch } = input;
        const { profileId, created } = await mergeCustomerProfileByCustomerIdAdmin(
          match.id,
          patch,
          caller.uid,
        );
        return okResult({
          updated: true,
          profileId,
          created,
          fieldsPatched: Object.keys(patch),
          hubReviewUrl: buildAccountReviewUrl({ customerId: match.id }),
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'update_engagement_task',
    {
      description:
        'Update task status, due date, title, or category (by task id from list_tasks). Requires write scope.',
      inputSchema: {
        taskId: z.string().min(1),
        status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
        dueDate: z.string().optional(),
        title: z.string().optional(),
        categoryName: z.string().optional(),
      },
    },
    async ({ taskId, status, dueDate, title, categoryName }) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const task = workspace.tasks.find((t) => t.id === taskId);
        if (!task) return errResult(`Task not found: ${taskId}`);
        let categoryIds = task.categoryIds;
        if (categoryName?.trim()) {
          const cat = workspace.taskCategories.find(
            (c) => c.name.toLowerCase() === categoryName.trim().toLowerCase(),
          );
          if (cat) categoryIds = [cat.id];
        }
        await patchEngagementTaskAdmin(
          taskId,
          {
            ...(status ? { status } : {}),
            ...(dueDate ? { dueDate } : {}),
            ...(title ? { title } : {}),
            ...(categoryIds ? { categoryIds } : {}),
          },
          caller.uid,
          caller.email,
        );
        return okResult({ updated: true, taskId });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'upsert_opportunity',
    {
      description:
        'Create or update one opportunity on an existing account. For a new prospect, call create_customer first. Match order: opportunityId, then Salesforce Opportunity URL/id, then exact opportunity name. Never match on a name prefix. Requires write scope.',
      inputSchema: {
        customerName: z.string().min(1),
        opportunityName: z.string().min(1),
        opportunityId: z.string().optional().describe('Hub opportunity id from account_status — updates that row only'),
        currentStage: z
          .enum([
            'Plan',
            'Prospect',
            'Qualify',
            'Discover',
            'Differentiate',
            'Propose',
            'Close',
            'Delivery and Success',
            'Expand',
          ])
          .optional(),
        crmOpportunityUrl: z.string().optional(),
        estimatedValue: z.number().optional(),
        currency: z.string().optional().describe('e.g. GBP'),
        expectedCloseDate: z.string().optional().describe('ISO date YYYY-MM-DD'),
      },
    },
    async (input) => {
      try {
        const { caller, workspace } = await loadHubWorkspace();
        requireWrite(caller);
        const match = findCustomerByName(workspace.customers, input.customerName);
        if (!match) return errResult(customerNotFoundMessage(input.customerName));
        const { customerName: _n, opportunityName, opportunityId, currentStage, crmOpportunityUrl, estimatedValue, currency, expectedCloseDate } =
          input;
        const existing = findOpportunityForUpsert(await getOpportunitiesByCustomerAdmin(match.id), {
          opportunityId,
          opportunityName,
          crmOpportunityUrl,
        });
        const close = expectedCloseDate ? new Date(expectedCloseDate) : undefined;
        if (existing) {
          await updateOpportunityAdmin({
            id: existing.id,
            opportunityName,
            ...(currentStage ? { currentStage } : {}),
            ...(crmOpportunityUrl ? { crmOpportunityUrl } : {}),
            ...(estimatedValue != null ? { estimatedValue } : {}),
            ...(currency ? { currency } : {}),
            ...(close && !Number.isNaN(close.getTime()) ? { expectedCloseDate: close } : {}),
            updatedBy: caller.uid,
          });
          return okResult({
            updated: true,
            created: false,
            opportunityId: existing.id,
            opportunityName,
            hubReviewUrl: buildAccountReviewUrl({
              customerId: match.id,
              opportunityId: existing.id,
            }),
          });
        }
        const created = await createOpportunityAdmin({
          customerId: match.id,
          opportunityName,
          currentStage: currentStage ?? 'Discover',
          crmOpportunityUrl,
          estimatedValue,
          currency: currency ?? (estimatedValue != null ? 'GBP' : undefined),
          expectedCloseDate: close && !Number.isNaN(close.getTime()) ? close : undefined,
          products: [],
          createdBy: caller.uid,
          updatedBy: caller.uid,
        });
        return okResult({
          created: true,
          updated: false,
          opportunityId: created.id,
          opportunityName,
          hubReviewUrl: buildAccountReviewUrl({
            customerId: match.id,
            opportunityId: created.id,
          }),
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'summarize_engagement_text',
    {
      description:
        'Summarize pasted email or meeting notes for SE/AE handoff (server-side Gemini). Does not store unless you also call add_customer_note. Read-only.',
      inputSchema: {
        text: z.string().min(20),
        customerName: z.string().optional(),
        context: z.string().optional().describe('Extra context, e.g. partner names or opp stage'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ text, customerName, context }) => {
      try {
        const caller = await resolveCaller();
        requireRead(caller);
        const prompt = [
          'You are a Sales Engineer assistant for Sitecore customer engagement.',
          'Summarize the following for CRM/hub notes: key priorities, dates, stakeholders, desired outcomes, risks, and suggested next steps.',
          'Use concise bullet sections. Do not invent facts not present in the text.',
          customerName ? `Account: ${customerName}` : '',
          context ? `Context: ${context}` : '',
          '---',
          text.trim(),
        ]
          .filter(Boolean)
          .join('\n');
        const { text: summary } = await generateText({ model: geminiModel(), prompt });
        return okResult({ summary });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    'customer_ai_summary',
    {
      description:
        'Generate an AI summary from stored customer profile fields (same as in-app customer summary). Read-only.',
      inputSchema: { customerName: z.string().min(1) },
      annotations: { readOnlyHint: true },
    },
    async ({ customerName }) => {
      try {
        const { workspace } = await loadHubWorkspace();
        const match = findCustomerByName(workspace.customers, customerName);
        if (!match) return okResult({ found: false, customerName });
        const summary = await aiService.generateCustomerSummary({
          customerName: match.customerName,
          products: match.products,
          migrationComplexity: match.migrationComplexity,
          perpetualOrSubscription: match.perpetualOrSubscription,
          hostingLocation: match.hostingLocation,
          compellingEvent: match.compellingEvent,
          existingMigrationOpp: match.existingMigrationOpp,
          migrationNotes: match.migrationNotes,
          mergedNotes: match.mergedNotes,
        });
        return okResult({
          found: true,
          customerName: match.customerName,
          hubReviewUrl: buildAccountReviewUrl({ customerId: match.id }),
          summary,
        });
      } catch (e) {
        return errResult(e instanceof Error ? e.message : String(e));
      }
    },
  );
}
