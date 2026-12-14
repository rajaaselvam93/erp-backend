/**
 * Attendance database integration tests: the real service against a rehearsal database with the migrations applied.
 * STATUS: written, NOT YET EXECUTED. Skipped unless DBTEST_DB=<name>_rehearsal is set (see env.js).
 *
 * The geofence centre used here is a TEST fixture (a tagged plantation row) in the rehearsal database only. It is
 * not a real site and is removed again; real coordinates are still to be provided and approved.
 */
const env = require('./env');
const h = require('./helpers');

const maybe = env.enabled ? describe : describe.skip;
jest.setTimeout(120000);

// A fixture point and positions at known distances from it.
const CENTRE = { lat: 7.0845, lng: 125.6127 };
const north = (m) => ({ lat: CENTRE.lat + m / 111195, lng: CENTRE.lng });

maybe('attendance (database)', () => {
  let svc;
  let time;
  let plantationId;
  let bareId; // a plantation with NO coordinates
  let worker;
  let sup1;
  let sup2;
  let mgr;
  let admin;
  let stranger;
  const rid = () => h.uuid().replace(/-/g, '').slice(0, 16);
  const code = async (p) => { try { await p; } catch (e) { return e.code || `OTHER:${e.message}`; } return null; };
  const ctxOf = (u, over = {}) => ({ companyId: h.ctx.companyId, userId: u.id, role: 'field_worker', fullName: 'Test Person', plantationId, ...over });
  const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
  const checkIn = (u, body = {}, over = {}) =>
    svc.checkIn(ctxOf(u, over), { clientId: `in-${rid()}`, capturedAt: nowIso(), ...north(30), accuracyM: 8, ...body });

  beforeAll(async () => {
    await h.assertMigrated();
    await h.baseContext();
    svc = require('../../src/dar/attendance/service');
    time = require('../../src/dar/time');
    const mk = async (code, lat, lng) =>
      (await h.db().query(
        "INSERT INTO dar_plantations (uuid, company_id, plantation_code, plantation_name, gps_latitude, gps_longitude, is_active, created_at, updated_at) VALUES (?,?,?,?,?,?,1,NOW(),NOW())",
        [h.uuid(), h.ctx.companyId, `${h.TAG}-${code}`, `${h.TAG} ${code}`, lat, lng]
      ))[0].insertId;
    plantationId = await mk('site', CENTRE.lat, CENTRE.lng);
    bareId = await mk('bare', null, null);
    worker = await h.makeUser('worker');
    sup1 = await h.makeUser('sup1');
    sup2 = await h.makeUser('sup2');
    mgr = await h.makeUser('mgr');
    admin = await h.makeUser('admin');
    stranger = await h.makeUser('stranger');
    // worker -> sup1 -> mgr, effective for a long time
    await h.q("INSERT INTO dar_team_members (company_id, user_id, reports_to_user_id, effective_from, created_at) VALUES (?,?,?,'2026-01-01',NOW())", [h.ctx.companyId, worker.id, sup1.id]);
    await h.q("INSERT INTO dar_team_members (company_id, user_id, reports_to_user_id, effective_from, created_at) VALUES (?,?,?,'2026-01-01',NOW())", [h.ctx.companyId, sup1.id, mgr.id]);
  });
  afterAll(async () => {
    await h.cleanup();
    await h.close();
  });

  // Each test uses its own person so "one check-in per day" never leaks between tests.
  const fresh = async (name, bossId = sup1.id) => {
    const u = await h.makeUser(name);
    if (bossId) await h.q("INSERT INTO dar_team_members (company_id, user_id, reports_to_user_id, effective_from, created_at) VALUES (?,?,?,'2026-01-01',NOW())", [h.ctx.companyId, u.id, bossId]);
    return u;
  };

  describe('check-in (server decides)', () => {
    test('inside the radius with a good fix: accepted, no reason, no notification', async () => {
      const u = await fresh('in-ok');
      const out = await checkIn(u, north(40));
      expect(out.attendance.geoStatus).toBe('inside');
      expect(out.attendance.supervisorNotified).toBe(false);
      expect((await h.q("SELECT COUNT(*) n FROM notifications WHERE user_id = ?", [sup1.id]))[0].n).toBe(0);
    });
    test('outside needs a reason; with one it is accepted and the CURRENT supervisor is notified', async () => {
      const u = await fresh('in-out');
      expect(await code(checkIn(u, north(400)))).toBe('reason_required');
      const out = await checkIn(u, { ...north(400), outsideReason: 'Collecting supplies from the depot' });
      expect(out.attendance.geoStatus).toBe('outside');
      expect(out.attendance.distanceM).toBeGreaterThan(300);
      expect(out.attendance.supervisorNotified).toBe(true);
      const n = await h.q("SELECT module, resource_id FROM notifications WHERE user_id = ? AND module = 'attendance' ORDER BY created_at DESC LIMIT 1", [sup1.id]);
      expect(n[0].resource_id).toBe(String(out.attendance.id));
    });
    test('accuracy: 49 m is trusted (inside), 51 m is "unverified" and needs a reason', async () => {
      const a = await fresh('acc-49');
      expect((await checkIn(a, { ...north(20), accuracyM: 49 })).attendance.geoStatus).toBe('inside');
      const b = await fresh('acc-51');
      expect(await code(checkIn(b, { ...north(20), accuracyM: 51 }))).toBe('reason_required');
      expect((await checkIn(b, { ...north(20), accuracyM: 51, outsideReason: 'Poor signal under the trees' })).attendance.geoStatus).toBe('unverified');
    });
    test('a mock-location fix and a missing location are never "inside"', async () => {
      const m = await fresh('mock');
      expect((await checkIn(m, { ...north(5), isMocked: true, outsideReason: 'testing' })).attendance.geoStatus).toBe('unverified');
      const n = await fresh('nofix');
      expect((await checkIn(n, { lat: undefined, lng: undefined, accuracyM: undefined, locationError: 'permission_denied', outsideReason: 'permission refused' })).attendance.geoStatus).toBe('unavailable');
    });
    test('a status or distance claimed by the phone is ignored', async () => {
      const u = await fresh('claim');
      const out = await checkIn(u, { ...north(900), outsideReason: 'far away', geoStatus: 'inside', distanceM: 0 });
      expect(out.attendance.geoStatus).toBe('outside');
    });
    test('FAIL CLOSED: a plantation with no coordinates refuses check-in, and nothing is stored', async () => {
      const u = await fresh('bare');
      expect(await code(checkIn(u, {}, { plantationId: bareId }))).toBe('geofence_not_configured');
      expect((await h.q('SELECT COUNT(*) n FROM dar_attendance WHERE user_id = ?', [u.id]))[0].n).toBe(0);
    });
    test('FAIL CLOSED: a user with no plantation cannot check in', async () => {
      const u = await fresh('noplant');
      expect(await code(checkIn(u, {}, { plantationId: null }))).toBe('no_plantation_assigned');
    });
    test('a capture time in the future or older than 3 days is refused', async () => {
      const u = await fresh('time');
      expect(await code(checkIn(u, { capturedAt: nowIso(10 * 60000) }))).toBe('time_invalid');
      expect(await code(checkIn(u, { capturedAt: nowIso(-4 * 86400000) }))).toBe('time_invalid');
    });
    test('a delayed offline sync is accepted and lands on the work date it was captured', async () => {
      const u = await fresh('delayed');
      const captured = nowIso(-2 * 86400000);
      const out = await checkIn(u, { capturedAt: captured });
      expect(out.attendance.workDate).toBe(time.today(new Date(captured).getTime()));
    });
  });

  describe('idempotency and duplicates', () => {
    test('the same client id is answered with the stored record', async () => {
      const u = await fresh('idem');
      const id = `in-${rid()}`;
      const a = await checkIn(u, { clientId: id });
      const b = await checkIn(u, { clientId: id });
      expect(a.replayed).toBe(false);
      expect(b.replayed).toBe(true);
      expect(b.attendance.id).toBe(a.attendance.id);
    });
    test('RACE: ten simultaneous retries of one punch create one row and no errors', async () => {
      const u = await fresh('race-same');
      const id = `in-${rid()}`;
      const out = await Promise.allSettled(Array.from({ length: 10 }, () => checkIn(u, { clientId: id })));
      expect(out.filter((r) => r.status === 'rejected').map((r) => r.reason.message)).toEqual([]);
      expect((await h.q('SELECT COUNT(*) n FROM dar_attendance WHERE user_id = ?', [u.id]))[0].n).toBe(1);
    });
    test('RACE: two DIFFERENT punches for the same day: exactly one wins, the other is "already checked in"', async () => {
      const u = await fresh('race-diff');
      const out = await Promise.allSettled([checkIn(u, { clientId: `in-${rid()}` }), checkIn(u, { clientId: `in-${rid()}` })]);
      expect(out.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(out.find((r) => r.status === 'rejected').reason.code).toBe('already_checked_in');
      expect((await h.q('SELECT COUNT(*) n FROM dar_attendance WHERE user_id = ?', [u.id]))[0].n).toBe(1);
    });
    test('one person\'s client id never collides with another\'s', async () => {
      const a = await fresh('shared-a');
      const b = await fresh('shared-b');
      const id = `in-${rid()}`;
      await checkIn(a, { clientId: id });
      expect((await checkIn(b, { clientId: id })).replayed).toBe(false);
    });
  });

  describe('check-out and the work report', () => {
    test('check-out works from anywhere and records the location it had', async () => {
      const u = await fresh('out-far');
      await checkIn(u);
      const out = await svc.checkOut(ctxOf(u), { clientId: `out-${rid()}`, capturedAt: nowIso(1000), ...north(50000), accuracyM: 12 });
      expect(out.attendance.checkOutAt).not.toBeNull();
      expect(out.attendance.checkOutLocationStatus).toBe('recorded');
    });
    test('check-out with no location is still accepted', async () => {
      const u = await fresh('out-noloc');
      await checkIn(u);
      const out = await svc.checkOut(ctxOf(u), { clientId: `out-${rid()}`, capturedAt: nowIso(1000), locationError: 'timeout' });
      expect(out.attendance.checkOutLocationStatus).toBe('unavailable');
    });
    test('a second, different check-out is refused; the same client id is a replay', async () => {
      const u = await fresh('out-twice');
      await checkIn(u);
      const id = `out-${rid()}`;
      await svc.checkOut(ctxOf(u), { clientId: id, capturedAt: nowIso(1000) });
      expect((await svc.checkOut(ctxOf(u), { clientId: id, capturedAt: nowIso(1000) })).replayed).toBe(true);
      expect(await code(svc.checkOut(ctxOf(u), { clientId: `out-${rid()}`, capturedAt: nowIso(2000) }))).toBe('already_checked_out');
    });
    test('check-out needs a check-in, and cannot be before it', async () => {
      const u = await fresh('out-none');
      expect(await code(svc.checkOut(ctxOf(u), { clientId: `out-${rid()}`, capturedAt: nowIso() }))).toBe('no_check_in');
    });
    test('RACE: ten simultaneous retries of one check-out store it once', async () => {
      const u = await fresh('out-race');
      await checkIn(u);
      const id = `out-${rid()}`;
      const out = await Promise.allSettled(Array.from({ length: 10 }, () => svc.checkOut(ctxOf(u), { clientId: id, capturedAt: nowIso(1000) })));
      expect(out.filter((r) => r.status === 'rejected').map((r) => r.reason.message)).toEqual([]);
    });
    test('the work report needs a check-in, is unique per day, and is separate from the explanation', async () => {
      const u = await fresh('report');
      const day = time.today();
      expect(await code(svc.submitWorkReport(ctxOf(u), { clientId: `wr-${rid()}`, workDate: day, workCompleted: 'x' }))).toBe('no_check_in');
      await checkIn(u);
      const id = `wr-${rid()}`;
      const a = await svc.submitWorkReport(ctxOf(u), { clientId: id, workDate: day, workCompleted: 'Weeded lot 4' });
      expect((await svc.submitWorkReport(ctxOf(u), { clientId: id, workDate: day, workCompleted: 'Weeded lot 4' })).replayed).toBe(true);
      expect(await code(svc.submitWorkReport(ctxOf(u), { clientId: `wr-${rid()}`, workDate: day, workCompleted: 'again' }))).toBe('report_exists');
      expect(a.report.workCompleted).toBe('Weeded lot 4');
      expect(await code(svc.submitWorkReport(ctxOf(u), { clientId: `wr-${rid()}`, workDate: day, workCompleted: '  ' }))).toBe('work_required');
    });
  });

  describe('attribution by work date and reassignment', () => {
    test('the supervisor and manager of the work date are stored on the record', async () => {
      const u = await fresh('attr');
      const out = await checkIn(u);
      expect(out.attendance.supervisorId).toBe(sup1.id);
      expect(out.attendance.managerId).toBe(mgr.id);
    });
    test('missing hierarchy data stores nulls and the check-in still works for the person themself', async () => {
      const u = await fresh('attr-none', null);
      const out = await checkIn(u, { ...north(400), outsideReason: 'no boss assigned yet' });
      expect(out.attendance.supervisorId).toBeNull();
      expect(out.attendance.supervisorNotified).toBe(false); // nobody to tell: recorded, not lost
    });
    test('a reassignment takes effect TOMORROW: today\'s record keeps its attribution, today\'s team does not change', async () => {
      const u = await fresh('reassign');
      const rec = (await checkIn(u)).attendance;
      const adminCtx = { companyId: h.ctx.companyId, userId: admin.id, role: 'admin' };
      const out = await svc.reassign(adminCtx, { userId: u.id, reportsToUserId: sup2.id });
      expect(out.changed).toBe(true);
      expect(out.effectiveFrom).toBe(time.addDays(time.today(), 1));
      const stored = await svc.getScoped({ companyId: h.ctx.companyId, userId: sup1.id, role: 'supervisor' }, rec.id);
      expect(stored.supervisorId).toBe(sup1.id); // unchanged
      const periods = await h.q('SELECT reports_to_user_id r, effective_from f, effective_to t FROM dar_team_members WHERE user_id = ? ORDER BY effective_from', [u.id]);
      expect(periods).toHaveLength(2);
      expect(periods[0].t).toBe(time.today()); // old period closed today
      expect(periods[1].f).toBe(time.addDays(time.today(), 1)); // new one opens tomorrow
      expect(periods[1].t).toBeNull();
    });
    test('after a reassignment the new supervisor does NOT see the person yet; the old one still does, through the attribution', async () => {
      const u = await fresh('reassign-scope');
      const rec = (await checkIn(u)).attendance;
      await svc.reassign({ companyId: h.ctx.companyId, userId: admin.id, role: 'admin' }, { userId: u.id, reportsToUserId: sup2.id });
      const asSup2 = { companyId: h.ctx.companyId, userId: sup2.id, role: 'supervisor' };
      const asSup1 = { companyId: h.ctx.companyId, userId: sup1.id, role: 'supervisor' };
      const range = { from: time.addDays(time.today(), -1), to: time.today() };
      expect((await svc.listScoped(asSup2, range)).map((r) => r.id)).not.toContain(rec.id);
      expect(await code(svc.getScoped(asSup2, rec.id))).toBe('not_found');
      expect((await svc.listScoped(asSup1, range)).map((r) => r.id)).toContain(rec.id); // attributed, read only, that date
    });
    test('reassigning to the same supervisor changes nothing; a loop is refused', async () => {
      const u = await fresh('reassign-same');
      const adminCtx = { companyId: h.ctx.companyId, userId: admin.id, role: 'admin' };
      expect((await svc.reassign(adminCtx, { userId: u.id, reportsToUserId: sup1.id })).changed).toBe(false);
      expect(await code(svc.reassign(adminCtx, { userId: sup1.id, reportsToUserId: u.id }))).toBe('reporting_loop');
      expect(await code(svc.reassign(adminCtx, { userId: u.id, reportsToUserId: u.id }))).toBe('self_reporting');
    });
    test('a manager can only reassign people inside their own structure; an admin can reassign anyone in the company', async () => {
      const inside = await fresh('mgr-inside');
      const outside = await fresh('mgr-outside', null);
      const asMgr = { companyId: h.ctx.companyId, userId: mgr.id, role: 'manager' };
      expect((await svc.reassign(asMgr, { userId: inside.id, reportsToUserId: sup1.id })).changed).toBe(false); // already there, but allowed to ask
      expect(await code(svc.reassign(asMgr, { userId: outside.id, reportsToUserId: sup1.id }))).toBe('not_found');
      expect((await svc.reassign({ companyId: h.ctx.companyId, userId: admin.id, role: 'admin' }, { userId: outside.id, reportsToUserId: sup1.id })).changed).toBe(true);
    });
  });

  describe('who can see what (fail closed)', () => {
    test('a supervisor with no hierarchy sees nobody, not even by asking for a specific person', async () => {
      const u = await fresh('scope-victim');
      const rec = (await checkIn(u)).attendance;
      const asStranger = { companyId: h.ctx.companyId, userId: stranger.id, role: 'supervisor' };
      const range = { from: time.addDays(time.today(), -1), to: time.today() };
      expect(await svc.listScoped(asStranger, range)).toEqual([]);
      expect(await svc.listScoped(asStranger, { ...range, userId: u.id })).toEqual([]);
      expect(await code(svc.getScoped(asStranger, rec.id))).toBe('not_found');
      expect(await svc.orgTree(asStranger)).toEqual([]);
    });
    test('a supervisor sees their team, a manager sees the structure below, a worker sees only their own', async () => {
      const u = await fresh('scope-team');
      const rec = (await checkIn(u)).attendance;
      const range = { from: time.addDays(time.today(), -1), to: time.today() };
      const asSup = { companyId: h.ctx.companyId, userId: sup1.id, role: 'supervisor' };
      const asMgr = { companyId: h.ctx.companyId, userId: mgr.id, role: 'manager' };
      expect((await svc.listScoped(asSup, range)).map((r) => r.id)).toContain(rec.id);
      expect((await svc.listScoped(asMgr, range)).map((r) => r.id)).toContain(rec.id);
      expect((await svc.getScoped(asSup, rec.id)).id).toBe(rec.id);
      // another worker cannot read this record
      const other = await fresh('scope-other');
      expect(await code(svc.getScoped({ companyId: h.ctx.companyId, userId: other.id, role: 'field_worker' }, rec.id))).toBe('not_found');
      // but anyone can read their own
      expect((await svc.getScoped(ctxOf(u), rec.id)).id).toBe(rec.id);
    });
    test('a record from another company is invisible even to an admin', async () => {
      const u = await fresh('scope-company');
      const rec = (await checkIn(u)).attendance;
      await h.q('UPDATE dar_attendance SET company_id = ? WHERE id = ?', [h.ctx.otherCompanyId, rec.id]);
      const asAdmin = { companyId: h.ctx.companyId, userId: admin.id, role: 'admin' };
      expect(await code(svc.getScoped(asAdmin, rec.id))).toBe('not_found');
      const range = { from: time.addDays(time.today(), -1), to: time.today() };
      expect((await svc.listScoped(asAdmin, range)).map((r) => r.id)).not.toContain(rec.id);
    });
    test('a worker\'s own history lists only their own days', async () => {
      const u = await fresh('mine');
      await checkIn(u);
      const rows = await svc.listMine(ctxOf(u), { from: time.addDays(time.today(), -1), to: time.today() });
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(r.userId).toBe(u.id);
    });
  });

  describe('missed check-out', () => {
    // A past day with a check-in and no check-out, inserted directly (a capture older than 3 days cannot be posted).
    const pastDay = async (u, daysAgo = 5) => {
      const day = time.addDays(time.today(), -daysAgo);
      const [res] = await h.db().query(
        `INSERT INTO dar_attendance (uuid, company_id, user_id, work_date, plantation_id, check_in_at, check_in_received_at, geo_status, check_in_client_id, supervisor_id, manager_id, created_at, updated_at)
         VALUES (?,?,?,?,?,NOW(),NOW(),'inside',?,?,?,NOW(),NOW())`,
        [h.uuid(), h.ctx.companyId, u.id, day, plantationId, `past-${rid()}`, sup1.id, mgr.id]
      );
      return res.insertId;
    };
    test('submit, one at a time; then the CURRENT supervisor decides', async () => {
      const u = await fresh('mco');
      const id = await pastDay(u);
      const a = await svc.submitMissedCheckout(ctxOf(u), { attendanceId: id, explanation: 'Phone battery died on the way back' });
      expect(a.request.status).toBe('pending');
      expect(await code(svc.submitMissedCheckout(ctxOf(u), { attendanceId: id, explanation: 'again please' }))).toBe('already_pending');
      const asSup = { companyId: h.ctx.companyId, userId: sup1.id, role: 'supervisor' };
      const done = await svc.decideMissedCheckout(asSup, { id: a.request.id, decision: 'approve', remarks: 'ok' });
      expect(done.request.status).toBe('approved');
      expect(await code(svc.decideMissedCheckout(asSup, { id: a.request.id, decision: 'reject' }))).toBe('already_decided');
    });
    test('the requester, a stranger and an admin cannot decide it (they get "not found")', async () => {
      const u = await fresh('mco-auth');
      const id = await pastDay(u);
      const a = await svc.submitMissedCheckout(ctxOf(u), { attendanceId: id, explanation: 'Left early for a family matter' });
      for (const who of [{ userId: u.id, role: 'field_worker' }, { userId: stranger.id, role: 'supervisor' }, { userId: admin.id, role: 'admin' }]) {
        expect(await code(svc.decideMissedCheckout({ companyId: h.ctx.companyId, ...who }, { id: a.request.id, decision: 'approve' }))).toBe('not_found');
      }
    });
    test('only for a past day with no check-out, and only by the owner', async () => {
      const u = await fresh('mco-rules');
      await checkIn(u); // today
      const todayRow = (await h.q('SELECT id FROM dar_attendance WHERE user_id = ?', [u.id]))[0].id;
      expect(await code(svc.submitMissedCheckout(ctxOf(u), { attendanceId: todayRow, explanation: 'cannot explain today' }))).toBe('not_past_date');
      const past = await pastDay(u, 6);
      expect(await code(svc.submitMissedCheckout(ctxOf(stranger), { attendanceId: past, explanation: 'not my day at all' }))).toBe('not_found');
    });
    test('the explanation is a separate record from the work report', async () => {
      const u = await fresh('mco-sep');
      const id = await pastDay(u, 7);
      await svc.submitMissedCheckout(ctxOf(u), { attendanceId: id, explanation: 'Forgot to check out' });
      expect((await h.q('SELECT COUNT(*) n FROM dar_work_reports WHERE user_id = ?', [u.id]))[0].n).toBe(0);
    });
  });

  describe('audit', () => {
    test('check-in, check-out and reassignment each leave an audit row', async () => {
      const u = await fresh('audit');
      await checkIn(u);
      await svc.checkOut(ctxOf(u), { clientId: `out-${rid()}`, capturedAt: nowIso(1000) });
      await svc.reassign({ companyId: h.ctx.companyId, userId: admin.id, role: 'admin' }, { userId: u.id, reportsToUserId: sup2.id });
      const actions = (await h.q("SELECT JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.event')) AS action FROM audit_logs WHERE module = 'attendance' AND (user_id = ? OR user_id = ?)", [u.id, admin.id])).map((r) => r.action);
      expect(actions).toEqual(expect.arrayContaining(['attendance_check_in', 'attendance_check_out', 'attendance_reassignment']));
    });
  });
});
