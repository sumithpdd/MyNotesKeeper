import type { Customer, InternalContact, Product } from '../../../src/types';
import type { McpCaller } from './auth';
import { executeCreateCustomer, resolveInternalContactId, type CreateCustomerDeps } from './createCustomer';

const writer: McpCaller = { uid: 'user-1', email: 'writer@example.com', scopes: ['read', 'write'] };
const reader: McpCaller = { uid: 'user-1', email: 'reader@example.com', scopes: ['read'] };

function requireWrite(caller: McpCaller): void {
  if (!caller.scopes.includes('write')) {
    throw new Error('MCP write scope required — mint a token with write access on /mcp');
  }
}

const aeFixture: InternalContact = {
  id: 'ae-1',
  name: 'Jordan Blake',
  email: 'jordan.blake@example.com',
  role: 'Account Executive',
};

const xp: Product = { id: 'prod-xp', name: 'XP', version: '10.3', status: 'Active' };

function customer(partial: Partial<Customer> & { id: string; customerName: string }): Customer {
  return {
    productIds: [],
    customerContactIds: [],
    internalContactIds: [],
    partnerIds: [],
    sharePointUrl: '',
    salesforceLink: '',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  } as Customer;
}

function mockDeps(overrides: Partial<CreateCustomerDeps> = {}): CreateCustomerDeps & {
  createCustomerAdmin: jest.Mock;
  updateCustomerAdmin: jest.Mock;
  mergeCustomerProfileByCustomerIdAdmin: jest.Mock;
  upsertInternalContactAdmin: jest.Mock;
  upsertPartnerAdmin: jest.Mock;
} {
  return {
    caller: writer,
    requireWrite,
    customers: [],
    products: [xp],
    internalContacts: [aeFixture],
    createCustomerAdmin: jest.fn().mockResolvedValue('cust-new'),
    updateCustomerAdmin: jest.fn().mockResolvedValue(undefined),
    mergeCustomerProfileByCustomerIdAdmin: jest.fn().mockResolvedValue({ profileId: 'prof-1', created: true }),
    upsertInternalContactAdmin: jest.fn().mockResolvedValue('ae-new'),
    upsertPartnerAdmin: jest.fn().mockResolvedValue('partner-1'),
    buildAccountReviewUrl: ({ customerId }) => `https://hub.example/review?c=${customerId}`,
    ...overrides,
  } as CreateCustomerDeps & {
    createCustomerAdmin: jest.Mock;
    updateCustomerAdmin: jest.Mock;
    mergeCustomerProfileByCustomerIdAdmin: jest.Mock;
    upsertInternalContactAdmin: jest.Mock;
    upsertPartnerAdmin: jest.Mock;
  };
}

describe('resolveInternalContactId', () => {
  it('matches AE by name the same way assign_account_executives does', () => {
    expect(resolveInternalContactId([aeFixture], { name: 'Jordan Blake' })).toBe('ae-1');
    expect(resolveInternalContactId([aeFixture], { name: 'Blake' })).toBe('ae-1');
  });
});

describe('executeCreateCustomer', () => {
  it('creates a new account and an empty profile as the authenticated user', async () => {
    const deps = mockDeps();
    const result = await executeCreateCustomer(
      {
        customerName: 'Acme Holidays',
        website: 'https://www.example.com',
        accountExecutive: { name: 'Jordan Blake' },
      },
      deps,
    );

    expect(result).toMatchObject({
      created: true,
      customerId: 'cust-new',
      id: 'cust-new',
      customerName: 'Acme Holidays',
      hubUrl: 'https://hub.example/review?c=cust-new',
      hubReviewUrl: 'https://hub.example/review?c=cust-new',
    });
    expect(deps.createCustomerAdmin).toHaveBeenCalledWith(
      expect.objectContaining({
        customerName: 'Acme Holidays',
        website: 'https://www.example.com',
        accountExecutiveId: 'ae-1',
        accountExecutiveIds: ['ae-1'],
      }),
      'user-1',
    );
    const createPayload = deps.createCustomerAdmin.mock.calls[0][0] as {
      accountExecutiveAssignments: Array<Record<string, unknown>>;
    };
    expect(createPayload.accountExecutiveAssignments).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(createPayload.accountExecutiveAssignments[0], 'endedAt')).toBe(
      false,
    );
    expect(deps.mergeCustomerProfileByCustomerIdAdmin).toHaveBeenCalledWith('cust-new', {}, 'user-1');
    expect(deps.upsertInternalContactAdmin).not.toHaveBeenCalled();
  });

  it('returns the existing account on duplicate normalised name', async () => {
    const existing = customer({
      id: 'cust-acme',
      customerName: 'Acme Holidays Ltd',
      accountExecutives: [aeFixture],
    });
    const deps = mockDeps({ customers: [existing] });
    const result = await executeCreateCustomer({ customerName: 'Acme Holidays Limited' }, deps);

    expect(result).toMatchObject({
      created: false,
      existing: true,
      customerId: 'cust-acme',
      hint: expect.stringContaining('update_customer_account'),
    });
    expect(deps.createCustomerAdmin).not.toHaveBeenCalled();
    expect(deps.upsertInternalContactAdmin).not.toHaveBeenCalled();
  });

  it('patches supplied fields when ifExists is update', async () => {
    const existing = customer({
      id: 'cust-acme',
      customerName: 'Acme Holidays Ltd',
    });
    const deps = mockDeps({ customers: [existing] });
    const result = await executeCreateCustomer(
      {
        customerName: 'Acme Holidays',
        website: 'https://www.example.com',
        ifExists: 'update',
      },
      deps,
    );

    expect(result).toMatchObject({ created: false, existing: true, updated: true, customerId: 'cust-acme' });
    expect(deps.createCustomerAdmin).not.toHaveBeenCalled();
    expect(deps.updateCustomerAdmin).toHaveBeenCalledWith(
      'cust-acme',
      expect.objectContaining({
        website: 'https://www.example.com',
        websiteUrls: ['https://www.example.com'],
      }),
      'user-1',
    );
  });

  it('rejects missing write scope', async () => {
    const deps = mockDeps({ caller: reader });
    await expect(
      executeCreateCustomer({ customerName: 'Acme Holidays' }, deps),
    ).rejects.toThrow(/write scope/);
    expect(deps.createCustomerAdmin).not.toHaveBeenCalled();
  });

  it('upserts an AE that is not in the directory', async () => {
    const deps = mockDeps();
    await executeCreateCustomer(
      { customerName: 'NewCo', accountExecutive: { name: 'Alex Rivera', email: 'alex.rivera@example.com' } },
      deps,
    );
    expect(deps.upsertInternalContactAdmin).toHaveBeenCalledWith({
      name: 'Alex Rivera',
      email: 'alex.rivera@example.com',
      role: 'Account Executive',
    });
    expect(deps.createCustomerAdmin).toHaveBeenCalledWith(
      expect.objectContaining({ accountExecutiveId: 'ae-new' }),
      'user-1',
    );
  });
});
