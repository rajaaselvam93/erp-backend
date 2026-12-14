const { PERMISSIONS_BY_ROLE } = require('../../src/dar/constants');
const { _internal } = require('../../src/dar/attendance/controller');

const { check, schemas } = _internal;

describe('attendance permissions', () => {
  test('field workers can punch but cannot see others, decide, or change the hierarchy', () => {
    const p = PERMISSIONS_BY_ROLE.field_worker;
    expect(p).toContain('attendance:self');
    for (const x of ['attendance:team', 'attendance:decide', 'org:read', 'org:manage']) expect(p).not.toContain(x);
  });
  test('supervisors see their team and decide, but cannot reorganise', () => {
    const p = PERMISSIONS_BY_ROLE.supervisor;
    expect(p).toEqual(expect.arrayContaining(['attendance:self', 'attendance:team', 'attendance:decide', 'org:read']));
    expect(p).not.toContain('org:manage');
  });
  test('managers manage their own structure', () => {
    expect(PERMISSIONS_BY_ROLE.manager).toEqual(expect.arrayContaining(['attendance:self', 'attendance:team', 'attendance:decide', 'org:read', 'org:manage']));
  });
  test('admin reads company-wide and reorganises, but cannot decide a missed check-out (view only, SPC open)', () => {
    const p = PERMISSIONS_BY_ROLE.admin;
    expect(p).toEqual(expect.arrayContaining(['attendance:team', 'org:read', 'org:manage']));
    expect(p).not.toContain('attendance:decide');
  });
  test('super_admin gets NO attendance permission until SPC decides whether it is included', () => {
    expect(PERMISSIONS_BY_ROLE.super_admin.some((x) => x.startsWith('attendance:') || x.startsWith('org:'))).toBe(false);
  });
  test('viewers have no attendance access', () => {
    for (const r of ['viewer']) expect(PERMISSIONS_BY_ROLE[r].some((x) => x.startsWith('attendance:'))).toBe(false);
  });
});

describe('attendance request validation', () => {
  const ok = { client_id: 'abcdefgh1234', captured_at: '2026-12-07T01:00:00.000Z', lat: 7.08, lng: 125.6, accuracy_m: 8 };
  test('a valid check-in passes', () => expect(check(schemas.checkIn, ok).errors).toEqual([]));
  test('no location is allowed (the server classifies it as unavailable)', () => {
    expect(check(schemas.checkIn, { client_id: 'abcdefgh1234', captured_at: ok.captured_at, location_error: 'permission_denied' }).errors).toEqual([]);
  });
  test.each([
    [{ ...ok, client_id: 'x' }, 'client_id'],
    [{ ...ok, captured_at: 'yesterday' }, 'captured_at'],
    [{ ...ok, lat: 123 }, 'lat'],
    [{ ...ok, lng: 200 }, 'lng'],
    [{ ...ok, accuracy_m: -1 }, 'accuracy_m'],
    [{ ...ok, captured_at: undefined }, 'captured_at'],
  ])('rejects %#', (b, field) => expect(check(schemas.checkIn, b).errors.map((e) => e.field)).toContain(field));
  test('a status or distance claimed by the client is stripped, never stored', () => {
    const { value } = check(schemas.checkIn, { ...ok, geo_status: 'inside', distance_m: 0, user_id: 'someone-else', supervisor_id: 'x' });
    for (const k of ['geo_status', 'distance_m', 'user_id', 'supervisor_id']) expect(value).not.toHaveProperty(k);
  });
  test('work report needs the day, the work and a client id; missed check-out needs an explanation', () => {
    expect(check(schemas.workReport, { client_id: 'abcdefgh1234', work_date: '2026-12-07', work_completed: 'Weeding lot 4' }).errors).toEqual([]);
    expect(check(schemas.workReport, { client_id: 'abcdefgh1234', work_date: '7 Dec', work_completed: '' }).errors.length).toBeGreaterThan(0);
    expect(check(schemas.missed, { explanation: 'x' }).errors.length).toBeGreaterThan(0);
    expect(check(schemas.missed, { explanation: 'Phone battery died' }).errors).toEqual([]);
  });
  test('reassignment takes a supervisor id or an explicit null, nothing else', () => {
    expect(check(schemas.member, { reports_to_user_id: null }).errors).toEqual([]);
    expect(check(schemas.member, { reports_to_user_id: '0d6a1f0c-7b61-4f4e-9f0e-5a1f6f9c2b11' }).errors).toEqual([]);
    expect(check(schemas.member, {}).errors.length).toBeGreaterThan(0);
    expect(check(schemas.member, { reports_to_user_id: 'abc' }).errors.length).toBeGreaterThan(0);
  });
  test('decision values', () => {
    expect(check(schemas.decision, { decision: 'approve' }).errors).toEqual([]);
    expect(check(schemas.decision, { decision: 'maybe' }).errors.length).toBeGreaterThan(0);
  });
});

describe('request context', () => {
  const { ctxOf } = _internal;
  test('the plantation comes from the signed-in user, never from the request body', () => {
    const req = { companyId: 'c', userId: 'u', darRole: 'field_worker', user: { firstName: 'A', lastName: 'B', metadata: { assignedPlantationId: 7 } }, body: { plantation_id: 99 } };
    expect(ctxOf(req).plantationId).toBe(7);
    expect(ctxOf({ ...req, user: { metadata: {} } }).plantationId).toBeNull();
    expect(ctxOf({ ...req, user: { metadata: { assignedPlantationId: 'abc' } } }).plantationId).toBeNull();
  });
});
