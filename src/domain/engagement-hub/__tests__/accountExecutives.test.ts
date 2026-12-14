import {
  compactAccountExecutiveAssignment,
  syncAccountExecutiveAssignments,
} from '../accountExecutives';

describe('compactAccountExecutiveAssignment', () => {
  it('omits endedAt and other optional fields when they are undefined', () => {
    const row = compactAccountExecutiveAssignment({
      internalContactId: 'ae-1',
      status: 'current',
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: undefined,
      reason: undefined,
      note: undefined,
      primary: true,
    });
    expect(row).toEqual({
      internalContactId: 'ae-1',
      status: 'current',
      startedAt: '2026-01-01T00:00:00.000Z',
      primary: true,
    });
    expect(Object.prototype.hasOwnProperty.call(row, 'endedAt')).toBe(false);
  });
});

describe('syncAccountExecutiveAssignments', () => {
  it('assigns a new AE to an account with no previous AEs without endedAt', () => {
    const now = new Date('2026-12-14T12:00:00.000Z');
    const result = syncAccountExecutiveAssignments({
      previousCurrentIds: [],
      nextCurrentIds: ['ae-1'],
      previousAssignments: [],
      primaryId: 'ae-1',
      now,
    });

    expect(result.currentIds).toEqual(['ae-1']);
    expect(result.primaryId).toBe('ae-1');
    expect(result.assignments).toHaveLength(1);
    const assignment = result.assignments[0];
    expect(assignment).toEqual({
      internalContactId: 'ae-1',
      status: 'current',
      startedAt: now.toISOString(),
      primary: true,
    });
    expect(Object.keys(assignment).sort()).toEqual(
      ['internalContactId', 'primary', 'startedAt', 'status'].sort(),
    );
    expect(assignment.endedAt).toBeUndefined();
    expect(JSON.parse(JSON.stringify(assignment))).not.toHaveProperty('endedAt');
  });

  it('sets endedAt only on former tenures', () => {
    const started = '2026-01-01T00:00:00.000Z';
    const now = new Date('2026-12-14T12:00:00.000Z');
    const result = syncAccountExecutiveAssignments({
      previousCurrentIds: ['ae-old'],
      nextCurrentIds: ['ae-new'],
      previousAssignments: [
        {
          internalContactId: 'ae-old',
          status: 'current',
          startedAt: started,
          primary: true,
        },
      ],
      now,
      endReason: 'swap',
    });

    const former = result.assignments.find((a) => a.internalContactId === 'ae-old');
    const current = result.assignments.find((a) => a.internalContactId === 'ae-new');
    expect(former).toMatchObject({
      status: 'former',
      endedAt: now.toISOString(),
      reason: 'swap',
    });
    expect(Object.prototype.hasOwnProperty.call(current, 'endedAt')).toBe(false);
  });
});
