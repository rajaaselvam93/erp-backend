/**
 * HTTP end-to-end tests: real requests to a running backend (port 5001) that uses the REHEARSAL database.
 * This is NOT a device test: no phone or emulator is involved. It proves routing, authentication, role
 * permissions, validation, services and MySQL together, over HTTP.
 *
 * Needs: E2E_BASE_URL (http://localhost:5001/api/v1/dar) and E2E_CREDS (the file written by
 * `node tests/e2e-http/fixtures.cjs setup <file>`). Skipped otherwise. The fixtures use FAKE coordinates.
 */
const fs = require('fs');

const BASE = process.env.E2E_BASE_URL;
const CREDS = process.env.E2E_CREDS && fs.existsSync(process.env.E2E_CREDS) ? JSON.parse(fs.readFileSync(process.env.E2E_CREDS, 'utf8')) : null;
const enabled = Boolean(BASE && CREDS && /localhost:5001/.test(BASE));
const maybe = enabled ? describe : describe.skip;
jest.setTimeout(120000);

const M_PER_DEG = 111195;
const north = (m) => (CREDS ? { lat: CREDS.centre.lat + m / M_PER_DEG, lng: CREDS.centre.lng } : {});
const rid = () => require('crypto').randomUUID().replace(/-/g, '').slice(0, 20);
const daysAgo = (d, extraMs = 0) => new Date(Date.now() - d * 86400000 + extraMs).toISOString();
const ymd = (iso) => iso.slice(0, 10);

maybe('HTTP end-to-end against the rehearsal backend', () => {
  const tok = {};
  const call = async (who, method, path, body) => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(who && tok[who] ? { authorization: `Bearer ${tok[who]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: json, data: json && json.data, code: json && json.code, message: json && json.message };
  };
  const login = async (name) => {
    const u = CREDS.users[name];
    const r = await call(null, 'POST', '/auth/login', { email: u.email, password: u.password });
    if (r.status !== 200) throw new Error(`login ${name} -> ${r.status} ${r.message}`);
    tok[name] = r.data.accessToken;
    return r.data.user;
  };
  const W = () => CREDS.warehouses;
  const I = () => CREDS.items;

  beforeAll(async () => {
    for (const n of Object.keys(CREDS.users)) await login(n);
  });

  describe('sign-in and roles', () => {
    test('every test user resolves to the intended DAR role', async () => {
      for (const [name, u] of Object.entries(CREDS.users)) {
        const p = await call(name, 'GET', '/auth/profile');
        expect(p.status).toBe(200);
        expect(p.data.role || p.data.user?.role).toBe(u.darRole);
      }
    });
    test('no token and a bad token are refused', async () => {
      expect((await call(null, 'GET', '/attendance/config')).status).toBe(401);
      tok.bad = 'not-a-token';
      expect((await call('bad', 'GET', '/attendance/config')).status).toBe(401);
    });
  });

  describe('attendance: check-in (server decides)', () => {
    test('config: assigned worker may check in; a worker with no plantation may not', async () => {
      const a = await call('worker', 'GET', '/attendance/config');
      expect(a.data).toMatchObject({ radius_m: 100, max_accuracy_m: 50, plantation_assigned: true, geofence_configured: true, check_in_available: true });
      const b = await call('noplot', 'GET', '/attendance/config');
      expect(b.data.check_in_available).toBe(false);
      expect(b.data.plantation_assigned).toBe(false);
    });
    test('INSIDE 100 m with a good fix: accepted, status inside, no reason, 201', async () => {
      const r = await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(0, -60000), ...north(40), accuracy_m: 8 });
      expect(r.status).toBe(201);
      expect(r.data.geoStatus).toBe('inside');
      expect(r.data.distanceM).toBeGreaterThan(30);
      expect(r.data.distanceM).toBeLessThan(50);
      expect(r.data.supervisorNotified).toBe(false);
    });
    test('the same punch sent again is answered with the stored record (replay, 200)', async () => {
      const cid = `in-${rid()}`;
      const first = await call('worker2', 'POST', '/attendance/check-in', { client_id: cid, captured_at: daysAgo(3, 3600000 * 2), ...north(10), accuracy_m: 5 });
      expect(first.status).toBe(201);
      const again = await call('worker2', 'POST', '/attendance/check-in', { client_id: cid, captured_at: daysAgo(3, 3600000 * 2), ...north(10), accuracy_m: 5 });
      expect(again.status).toBe(200);
      expect(again.data.id).toBe(first.data.id);
    });
    test('a second, different check-in for the same day is refused (409 already_checked_in)', async () => {
      const r = await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(0, -30000), ...north(40), accuracy_m: 8 });
      expect(r.status).toBe(409);
      expect(r.code).toBe('already_checked_in');
    });
    test('OUTSIDE 100 m: refused without a reason; accepted with one, marked outside, and the CURRENT supervisor is notified', async () => {
      const body = { client_id: `in-${rid()}`, captured_at: daysAgo(1), ...north(250), accuracy_m: 10 };
      const no = await call('worker', 'POST', '/attendance/check-in', body);
      expect(no.status).toBeGreaterThanOrEqual(400);
      expect(no.code).toBe('reason_required');
      const yes = await call('worker', 'POST', '/attendance/check-in', { ...body, outside_reason: 'Driving to the far block, will arrive soon' });
      expect(yes.status).toBe(201);
      expect(yes.data.geoStatus).toBe('outside');
      expect(yes.data.distanceM).toBeGreaterThan(240);
      expect(yes.data.supervisorNotified).toBe(true);
    });
    test('the 100 m radius edge: 95 m is inside, 105 m is outside', async () => {
      const a = await call('worker2', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(2), ...north(95), accuracy_m: 5 });
      expect(a.status).toBe(201);
      expect(a.data.geoStatus).toBe('inside');
      const b = await call('worker2', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(1), ...north(105), accuracy_m: 5, outside_reason: 'edge test' });
      expect(b.status).toBe(201);
      expect(b.data.geoStatus).toBe('outside');
    });
    test('the 50 m ACCURACY threshold is separate: 49 m accuracy is trusted, 51 m is "unverified" and needs a reason', async () => {
      const good = await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(2), ...north(20), accuracy_m: 49 });
      expect(good.status).toBe(201);
      expect(good.data.geoStatus).toBe('inside');
      const body = { client_id: `in-${rid()}`, captured_at: daysAgo(0, -120000), ...north(20), accuracy_m: 51 };
      const no = await call('worker2', 'POST', '/attendance/check-in', body);
      expect(no.code).toBe('reason_required');
      const yes = await call('worker2', 'POST', '/attendance/check-in', { ...body, outside_reason: 'Poor signal under the canopy' });
      expect(yes.status).toBe(201);
      expect(yes.data.geoStatus).toBe('unverified');
    });
    test('the 3-day capture limit: 10 days old and a future time are refused; 2 days old is accepted (above)', async () => {
      const old = await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(10), ...north(10), accuracy_m: 5 });
      expect(old.status).toBeGreaterThanOrEqual(400);
      expect(old.code).toBe('time_invalid');
      const four = await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(4), ...north(10), accuracy_m: 5 });
      expect(four.code).toBe('time_invalid');
      const future = await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(-1), ...north(10), accuracy_m: 5 });
      expect(future.code).toBe('time_invalid');
    });
    test('a worker with no plantation cannot check in (409 no_plantation_assigned)', async () => {
      const r = await call('noplot', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(0, -60000), ...north(10), accuracy_m: 5 });
      expect(r.status).toBe(409);
      expect(r.code).toBe('no_plantation_assigned');
    });
    test('a status or distance claimed by the phone is ignored: the server computes it (250 m away is "outside" whatever the phone says)', async () => {
      const r = await call('worker3', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(0, -60000), ...north(250), accuracy_m: 5, geo_status: 'inside', distance_m: 1, outside_reason: 'claim test' });
      expect(r.status).toBe(201);
      expect(r.data.geoStatus).toBe('outside');
      expect(r.data.distanceM).toBeGreaterThan(240);
    });
    test('bad input is rejected: short client id, missing time, bad latitude', async () => {
      expect((await call('worker', 'POST', '/attendance/check-in', { client_id: 'x', captured_at: daysAgo(0) })).status).toBe(422);
      expect((await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}` })).status).toBe(422);
      expect((await call('worker', 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(0), lat: 95, lng: 0 })).status).toBe(422);
    });
  });

  describe('attendance: mock and missing location are never "inside" (worker2, two more past days are used up above, so a fresh pair here uses worker)', () => {
    test('a mock-location fix and a missing location need a reason and are not inside', async () => {
      // worker already has today, yesterday and 2 days ago; use the 3-day-old window for the mock fix.
      const mock = { client_id: `in-${rid()}`, captured_at: daysAgo(3, 3600000 * 3), ...north(5), accuracy_m: 5, is_mocked: true };
      const no = await call('worker', 'POST', '/attendance/check-in', mock);
      expect(no.code).toBe('reason_required');
      const yes = await call('worker', 'POST', '/attendance/check-in', { ...mock, outside_reason: 'Mock flag test' });
      expect(yes.status).toBe(201);
      expect(yes.data.geoStatus).not.toBe('inside');
    });
  });

  describe('attendance: check-out, work report, missed check-out', () => {
    test('check-out works from anywhere (far from the site), replays safely, and a second different one is refused', async () => {
      const cid = `out-${rid()}`;
      const body = { client_id: cid, captured_at: daysAgo(0), ...north(5000), accuracy_m: 20, note: 'left site' };
      const r = await call('worker', 'POST', '/attendance/check-out', body);
      expect(r.status).toBe(201);
      expect(r.data.checkOutAt).toBeTruthy();
      expect((await call('worker', 'POST', '/attendance/check-out', body)).status).toBe(200);
      const second = await call('worker', 'POST', '/attendance/check-out', { ...body, client_id: `out-${rid()}` });
      expect(second.status).toBe(409);
      expect(second.code).toBe('already_checked_out');
    });
    test('check-out with no location is still accepted; check-out with no check-in is refused', async () => {
      const r = await call('worker', 'POST', '/attendance/check-out', { client_id: `out-${rid()}`, captured_at: daysAgo(2, 3600000), location_error: 'no_fix' });
      expect(r.status).toBe(201);
      const none = await call('noplot', 'POST', '/attendance/check-out', { client_id: `out-${rid()}`, captured_at: daysAgo(0) });
      expect(none.status).toBe(409);
      expect(none.code).toBe('no_check_in');
    });
    test('daily work report: created, replay-safe, one per day, needs a check-in', async () => {
      const day = ymd(daysAgo(0));
      const cid = `wr-${rid()}`;
      const body = { client_id: cid, work_date: day, work_completed: 'Pruned 2 blocks', remarks: 'ok' };
      expect((await call('worker', 'POST', '/work-reports', body)).status).toBe(201);
      expect((await call('worker', 'POST', '/work-reports', body)).status).toBe(200);
      const dup = await call('worker', 'POST', '/work-reports', { ...body, client_id: `wr-${rid()}` });
      expect(dup.status).toBe(409);
      const noCheckIn = await call('noplot', 'POST', '/work-reports', { client_id: `wr-${rid()}`, work_date: day, work_completed: 'x' });
      expect(noCheckIn.status).toBeGreaterThanOrEqual(400);
      expect((await call('worker', 'POST', '/work-reports', { client_id: `wr-${rid()}`, work_date: day })).status).toBe(422);
    });
    describe('missed check-out', () => {
      let attId;
      let reqId;
      test('only for a past day with no check-out, only by the owner; the explanation is separate from the work report', async () => {
        const mine = await call('worker', 'GET', '/attendance/me');
        const yesterday = (mine.data.items || mine.data).find((a) => a.workDate === ymd(daysAgo(1)));
        expect(yesterday).toBeTruthy();
        attId = yesterday.id;
        expect((await call('worker', 'POST', `/attendance/${attId}/missed-checkout`, { explanation: 'x' })).status).toBe(422);
        expect((await call('worker2', 'POST', `/attendance/${attId}/missed-checkout`, { explanation: 'I am not the owner' })).status).toBe(404);
        const today = (mine.data.items || mine.data).find((a) => a.workDate === ymd(daysAgo(0)));
        const notPast = await call('worker', 'POST', `/attendance/${today.id}/missed-checkout`, { explanation: 'today is not past' });
        expect(notPast.status).toBeGreaterThanOrEqual(400);
        const ok = await call('worker', 'POST', `/attendance/${attId}/missed-checkout`, { explanation: 'Phone battery died on the way out' });
        expect(ok.status).toBe(201);
        reqId = ok.data.request ? ok.data.request.id : ok.data.id;
        const again = await call('worker', 'POST', `/attendance/${attId}/missed-checkout`, { explanation: 'second explanation' });
        expect(again.status).toBe(409);
      });
      test('the requester, a stranger supervisor, an admin and a manager-less viewer cannot decide', async () => {
        const body = { decision: 'approve' };
        expect((await call('worker', 'POST', `/missed-checkout-requests/${reqId}/decision`, body)).status).toBe(403);
        expect((await call('stranger', 'POST', `/missed-checkout-requests/${reqId}/decision`, body)).status).toBe(404);
        expect((await call('admin', 'POST', `/missed-checkout-requests/${reqId}/decision`, body)).status).toBe(403);
        expect((await call('viewer', 'POST', `/missed-checkout-requests/${reqId}/decision`, body)).status).toBe(403);
      });
      test('the current supervisor decides it once; a second decision is refused; the worker is notified', async () => {
        const r = await call('supervisor', 'POST', `/missed-checkout-requests/${reqId}/decision`, { decision: 'approve', remarks: 'Accepted' });
        expect(r.status).toBe(200);
        const again = await call('supervisor', 'POST', `/missed-checkout-requests/${reqId}/decision`, { decision: 'reject' });
        expect(again.status).toBe(409);
      });
    });
  });

  describe('attendance: who can see what', () => {
    test('a worker sees only their own days; the list for teams is refused', async () => {
      const mine = await call('worker', 'GET', '/attendance/me');
      expect(mine.status).toBe(200);
      const rows = mine.data.items || mine.data;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.userId === CREDS.users.worker.id)).toBe(true);
      expect((await call('worker', 'GET', '/attendance')).status).toBe(403);
    });
    test('the supervisor sees their team (worker and worker2); a stranger supervisor sees none of them', async () => {
      const s = await call('supervisor', 'GET', '/attendance?limit=200');
      expect(s.status).toBe(200);
      const ids = new Set((s.data.items || s.data).map((r) => r.userId));
      expect(ids.has(CREDS.users.worker.id)).toBe(true);
      expect(ids.has(CREDS.users.worker2.id)).toBe(true);
      const x = await call('stranger', 'GET', '/attendance?limit=200');
      expect(x.status).toBe(200);
      const xids = new Set((x.data.items || x.data).map((r) => r.userId));
      expect(xids.has(CREDS.users.worker.id)).toBe(false);
      expect(xids.has(CREDS.users.worker2.id)).toBe(false);
    });
    test('the manager (the supervisor\'s boss) sees the team; the admin sees the company', async () => {
      for (const who of ['manager', 'admin']) {
        const r = await call(who, 'GET', '/attendance?limit=200');
        expect(r.status).toBe(200);
        const ids = new Set((r.data.items || r.data).map((x) => x.userId));
        expect(ids.has(CREDS.users.worker.id)).toBe(true);
      }
    });
    test('one worker cannot open another worker\'s record; the supervisor can', async () => {
      const mine = await call('worker', 'GET', '/attendance/me');
      const id = (mine.data.items || mine.data)[0].id;
      expect((await call('worker2', 'GET', `/attendance/${id}`)).status).toBeGreaterThanOrEqual(403);
      expect((await call('supervisor', 'GET', `/attendance/${id}`)).status).toBe(200);
      expect((await call('stranger', 'GET', `/attendance/${id}`)).status).toBeGreaterThanOrEqual(403);
    });
    test('role matrix: stocker and viewer have no attendance rights; hierarchy is read by supervisor+, changed by admin only', async () => {
      for (const who of ['stocker', 'viewer']) {
        expect((await call(who, 'POST', '/attendance/check-in', { client_id: `in-${rid()}`, captured_at: daysAgo(0) })).status).toBe(403);
        expect((await call(who, 'GET', '/attendance')).status).toBe(403);
      }
      expect((await call('worker', 'GET', '/org/hierarchy')).status).toBe(403);
      expect((await call('supervisor', 'GET', '/org/hierarchy')).status).toBe(200);
      expect((await call('supervisor', 'PUT', `/org/members/${CREDS.users.worker.id}`, { reports_to_user_id: CREDS.users.stranger.id })).status).toBe(403);
      expect((await call('worker', 'PUT', `/org/members/${CREDS.users.worker.id}`, { reports_to_user_id: null })).status).toBe(403);
    });
  });

  describe('inventory: receipt, issue, return, idempotency', () => {
    const post = (who, b) => call(who, 'POST', '/inventory/movements', b);
    const onHand = async (item, wh) => {
      const r = await call('stocker', 'GET', `/inventory/stock?item_id=${item}&warehouse_id=${wh}`);
      const rows = r.data.items || r.data;
      return rows.filter((x) => (x.status || 'available') === 'available').reduce((s, x) => s + Number(x.quantity), 0);
    };
    test('receipt of 100 adds stock; the same client_txn_id again is a replay and adds nothing', async () => {
      const cid = `rcpt-${rid()}`;
      const b = { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: '100', client_txn_id: cid };
      const r = await post('stocker', b);
      expect(r.status).toBe(201);
      const again = await post('stocker', b);
      expect([200, 201]).toContain(again.status);
      expect(await onHand(I().plain, W().a)).toBe(100);
    });
    test('issue 30 leaves 70; issuing more than is on hand is refused and nothing changes', async () => {
      expect((await post('stocker', { item_id: I().plain, warehouse_id: W().a, type: 'issue', quantity: '30', client_txn_id: `iss-${rid()}` })).status).toBe(201);
      expect(await onHand(I().plain, W().a)).toBe(70);
      const over = await post('stocker', { item_id: I().plain, warehouse_id: W().a, type: 'issue', quantity: '500', client_txn_id: `iss-${rid()}` });
      expect(over.status).toBeGreaterThanOrEqual(400);
      expect(await onHand(I().plain, W().a)).toBe(70);
    });
    test('return needs a reason; with one it adds stock', async () => {
      const b = { item_id: I().plain, warehouse_id: W().a, type: 'return', quantity: '5', client_txn_id: `ret-${rid()}` };
      const no = await post('stocker', b);
      expect(no.status).toBeGreaterThanOrEqual(400);
      const yes = await post('stocker', { ...b, client_txn_id: `ret-${rid()}`, reason_code: 'unused', notes: 'returned from field' });
      expect(yes.status).toBe(201);
      expect(await onHand(I().plain, W().a)).toBe(75);
    });
    test('fractions are exact and a zero or negative quantity is refused', async () => {
      expect((await post('stocker', { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: '0.1', client_txn_id: `rcpt-${rid()}` })).status).toBe(201);
      expect((await post('stocker', { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: '0.2', client_txn_id: `rcpt-${rid()}` })).status).toBe(201);
      expect(await onHand(I().plain, W().a)).toBeCloseTo(75.3, 6);
      for (const q of ['0', '-3']) {
        expect((await post('stocker', { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: q, client_txn_id: `rcpt-${rid()}` })).status).toBeGreaterThanOrEqual(400);
      }
    });
    test('batch item: a batch that expires today cannot be issued; a batch expiring later can', async () => {
      const today = ymd(new Date().toISOString());
      const later = ymd(new Date(Date.now() + 20 * 86400000).toISOString());
      const mk = (n, exp) => post('stocker', { item_id: I().batch, warehouse_id: W().a, type: 'receipt', quantity: '10', batch_number: n, expiry_date: exp, client_txn_id: `rcpt-${rid()}` });
      const a = await mk('E2E-B-OLD', today);
      const b = await mk('E2E-B-NEW', later);
      expect(b.status).toBe(201);
      const batchOf = async (num) => {
        const s = await call('stocker', 'GET', `/inventory/stock?item_id=${I().batch}&warehouse_id=${W().a}`);
        return (s.data.items || s.data).find((x) => x.batchNumber === num || x.batch_number === num);
      };
      const newRow = await batchOf('E2E-B-NEW');
      expect(newRow).toBeTruthy();
      const okIssue = await post('stocker', { item_id: I().batch, warehouse_id: W().a, type: 'issue', quantity: '1', batch_id: newRow.batchId || newRow.batch_id, fefo_reason: 'older batch is unusable', client_txn_id: `iss-${rid()}` });
      expect([201, 409]).toContain(okIssue.status);
      if (a.status === 201) {
        const oldRow = await batchOf('E2E-B-OLD');
        const bad = await post('stocker', { item_id: I().batch, warehouse_id: W().a, type: 'issue', quantity: '1', batch_id: oldRow.batchId || oldRow.batch_id, client_txn_id: `iss-${rid()}` });
        expect(bad.status).toBeGreaterThanOrEqual(400);
      }
    });
    test('ledger equals balance (reconcile endpoint reports no difference)', async () => {
      const r = await call('stocker', 'GET', '/inventory/reconcile');
      expect(r.status).toBe(200);
      const text = JSON.stringify(r.data);
      expect(text).not.toMatch(/"mismatch(es)?":\s*\[\s*\{/);
    });
  });

  describe('inventory: transfers', () => {
    test('dispatch 20 A to B; the dispatcher cannot receive; another stocker receives part and closes with a discrepancy', async () => {
      const d = await call('stocker', 'POST', '/inventory/transfers', { from_warehouse_id: W().a, to_warehouse_id: W().b, client_txn_id: `trf-${rid()}`, lines: [{ item_id: I().plain, quantity: '20' }] });
      expect(d.status).toBe(201);
      const id = d.data.id || d.data.transfer?.id;
      const lineId = (d.data.lines || d.data.transfer?.lines)[0].id;
      const self = await call('stocker', 'POST', `/inventory/transfers/${id}/receive`, { receipts: [{ line_id: lineId, quantity: '20' }] });
      expect(self.status).toBeGreaterThanOrEqual(400);
      const r = await call('stocker2', 'POST', `/inventory/transfers/${id}/receive`, { receipts: [{ line_id: lineId, quantity: '15' }], close_with_discrepancy: true });
      expect(r.status).toBe(200);
      const got = await call('stocker2', 'GET', `/inventory/transfers/${id}`);
      expect(got.status).toBe(200);
    });
    test('a transfer larger than the stock is refused; a cancelled transfer returns the stock', async () => {
      const big = await call('stocker', 'POST', '/inventory/transfers', { from_warehouse_id: W().a, to_warehouse_id: W().b, client_txn_id: `trf-${rid()}`, lines: [{ item_id: I().plain, quantity: '99999' }] });
      expect(big.status).toBeGreaterThanOrEqual(400);
      const before = await call('stocker', 'GET', `/inventory/stock?item_id=${I().plain}&warehouse_id=${W().a}`);
      const d = await call('stocker', 'POST', '/inventory/transfers', { from_warehouse_id: W().a, to_warehouse_id: W().b, client_txn_id: `trf-${rid()}`, lines: [{ item_id: I().plain, quantity: '1' }] });
      expect(d.status).toBe(201);
      const c = await call('stocker', 'POST', `/inventory/transfers/${d.data.id || d.data.transfer.id}/cancel`, {});
      expect(c.status).toBe(200);
      const after = await call('stocker', 'GET', `/inventory/stock?item_id=${I().plain}&warehouse_id=${W().a}`);
      expect(JSON.stringify(after.data)).toBe(JSON.stringify(before.data));
    });
    test('the same warehouse as source and destination is refused', async () => {
      const r = await call('stocker', 'POST', '/inventory/transfers', { from_warehouse_id: W().a, to_warehouse_id: W().a, client_txn_id: `trf-${rid()}`, lines: [{ item_id: I().plain, quantity: '1' }] });
      expect(r.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('inventory: adjustments (every adjustment needs a level-2 approver; no role holds that right yet)', () => {
    let adjId;
    test('a ledger user can REQUEST an adjustment; it stays pending and stock does not move', async () => {
      const r = await call('stocker', 'POST', '/inventory/adjustments', { item_id: I().plain, warehouse_id: W().a, direction: 'decrease', quantity: '2', reason_code: 'damaged', notes: 'torn bags', client_txn_id: `adj-${rid()}` });
      expect(r.status).toBe(201);
      adjId = r.data.id || r.data.adjustment?.id;
      expect(JSON.stringify(r.data)).toMatch(/pending/);
    });
    test('NOBODY can approve it: stocker, manager, admin, supervisor and viewer are all refused (fail closed)', async () => {
      for (const who of ['stocker', 'stocker2', 'manager', 'admin', 'supervisor', 'viewer', 'worker']) {
        const r = await call(who, 'POST', `/inventory/adjustments/${adjId}/decision`, { decision: 'approve', step_up_code: '123456' });
        expect([401, 403]).toContain(r.status);
      }
    });
    test('an adjustment with a bad reason or missing quantity is refused', async () => {
      expect((await call('stocker', 'POST', '/inventory/adjustments', { item_id: I().plain, warehouse_id: W().a, direction: 'decrease', quantity: '2', reason_code: 'because', client_txn_id: `adj-${rid()}` })).status).toBe(422);
      expect((await call('stocker', 'POST', '/inventory/adjustments', { item_id: I().plain, warehouse_id: W().a, direction: 'decrease', reason_code: 'damaged', client_txn_id: `adj-${rid()}` })).status).toBe(422);
    });
  });

  describe('inventory: roles, validation and the audit trail of a discard', () => {
    test('role matrix on inventory: worker, supervisor have no inventory rights; viewer reads only', async () => {
      for (const who of ['worker', 'supervisor']) {
        expect((await call(who, 'GET', '/inventory/items')).status).toBe(403);
        expect((await call(who, 'POST', '/inventory/movements', { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: '1', client_txn_id: `rcpt-${rid()}` })).status).toBe(403);
      }
      const v = await call('viewer', 'GET', '/inventory/items');
      expect([200, 403]).toContain(v.status);
      expect((await call('viewer', 'POST', '/inventory/movements', { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: '1', client_txn_id: `rcpt-${rid()}` })).status).toBe(403);
      expect((await call('viewer', 'POST', '/inventory/transfers', { from_warehouse_id: W().a, to_warehouse_id: W().b, client_txn_id: `trf-${rid()}`, lines: [{ item_id: I().plain, quantity: '1' }] })).status).toBe(403);
    });
    test('bad input: not-a-uuid, unknown type, missing client id format', async () => {
      expect((await call('stocker', 'POST', '/inventory/movements', { item_id: 'nope', warehouse_id: W().a, type: 'receipt', quantity: '1' })).status).toBe(422);
      expect((await call('stocker', 'POST', '/inventory/movements', { item_id: I().plain, warehouse_id: W().a, type: 'teleport', quantity: '1' })).status).toBe(422);
      expect((await call('stocker', 'POST', '/inventory/movements', { item_id: I().plain, warehouse_id: W().a, type: 'receipt', quantity: '1', client_txn_id: 'x' })).status).toBe(422);
    });
    test('a stocker from another person\'s data: unknown warehouse is "not found"', async () => {
      const r = await call('stocker', 'POST', '/inventory/movements', { item_id: I().plain, warehouse_id: require('crypto').randomUUID(), type: 'receipt', quantity: '1', client_txn_id: `rcpt-${rid()}` });
      expect(r.status).toBe(404);
    });
    test('the owner\'s discard of an unsent movement is recorded (audit only, 201)', async () => {
      const r = await call('stocker', 'POST', '/inventory/outbox/discards', { client_txn_id: `rcpt-${rid()}`, kind: 'movement', reason: 'Entered by mistake', summary: 'receipt of 5' });
      expect(r.status).toBe(201);
      expect((await call('worker', 'POST', '/inventory/outbox/discards', { client_txn_id: `rcpt-${rid()}`, kind: 'movement', reason: 'not allowed' })).status).toBe(403);
    });
  });
  describe('lot stock and stock requests (role-gated in code, permission matrix unchanged)', () => {
    const lot = () => CREDS.lot.id;
    const use = (who, q, extra = {}) => call(who, 'POST', '/inventory/lot-stock/use', { lot_id: lot(), item_id: I().plain, quantity: q, client_txn_id: `use-${rid()}`, ...extra });
    const bal = async (who = 'supervisor') => Number(((await call(who, 'GET', `/inventory/lot-stock?lot_id=${lot()}`)).data.find((r) => r.item_id === I().plain) || {}).quantity);
    let startBal;
    test('a field worker sees the lot balance and records stock used; the supervisor is told when it falls to 2 or below', async () => {
      startBal = await bal('worker');
      expect(startBal).toBeGreaterThan(2);
      const r = await use('worker', '1');
      expect(r.status).toBe(201);
      expect(Number(r.data.balance)).toBe(startBal - 1);
      const down = await use('worker', String(startBal - 1 - 2 + 0.5));
      expect(down.status).toBe(201);
      expect(Number(down.data.balance)).toBe(1.5);
      const notes = await call('supervisor', 'GET', '/notifications');
      expect(notes.status).toBe(200);
      const low = notes.data.items.filter((n) => n.title === 'Low stock' && !n.is_read);
      expect(low.length).toBe(1);
      expect(low[0].message).toMatch(/down to 1.5/);
      expect(notes.data.unread_count).toBeGreaterThan(0);
      // another user cannot read it as theirs or mark it read
      expect((await call('worker', 'POST', `/notifications/${low[0].id}/read`)).status).toBe(404);
      expect((await call('supervisor', 'POST', `/notifications/${low[0].id}/read`)).status).toBe(200);
    });
    test('the same client_txn_id is a replay; more than the lot holds is refused with the real balance', async () => {
      const id = `use-${rid()}`;
      expect((await use('worker', '0.25', { client_txn_id: id })).status).toBe(201);
      const again = await use('worker', '0.25', { client_txn_id: id });
      expect(again.status).toBe(200);
      expect(await bal()).toBe(1.25);
      const big = await use('worker', '50');
      expect(big.status).toBe(409);
      expect(big.code).toBe('insufficient_stock');
    });
    test('role gate: a worker cannot receive, return, request or decide; a supervisor cannot decide; a viewer cannot even use', async () => {
      const body = { lot_id: lot(), item_id: I().plain, quantity: '1', client_txn_id: `x-${rid()}` };
      for (const path of ['receive', 'return']) expect((await call('worker', 'POST', `/inventory/lot-stock/${path}`, { ...body, reason_code: 'defective', client_txn_id: `x-${rid()}` })).status).toBe(403);
      expect((await call('worker', 'POST', '/inventory/requests', { lot_id: lot(), item_id: I().plain, quantity: '5', client_txn_id: `q-${rid()}` })).status).toBe(403);
      expect((await call('supervisor', 'POST', '/inventory/requests/1/decision', { decision: 'reject', note: 'no' })).status).toBe(403);
      expect((await use('viewer', '1')).status).toBe(403);
    });
    test('a lot in another plantation is out of reach for a user who is not a manager', async () => {
      expect((await use('noplot', '1')).status).toBe(403);
    });
    test('return is only for defective or expired', async () => {
      const mk = (reason) => call('supervisor', 'POST', '/inventory/lot-stock/return', { lot_id: lot(), item_id: I().plain, quantity: '0.25', reason_code: reason, client_txn_id: `ret-${rid()}` });
      expect((await mk('unused')).status).toBe(422);
      const ok = await mk('expired');
      expect(ok.status).toBe(201);
      expect(await bal()).toBe(1);
    });
    test('supervisor asks for more than the store has; the manager approves only what exists, with the automatic note', async () => {
      const stock = await call('stocker', 'GET', `/inventory/stock?item_id=${I().plain}&warehouse_id=${W().b}`);
      const have = (stock.data.items || stock.data).reduce((a, x) => a + ((x.status || 'available') === 'available' ? Number(x.quantity) : 0), 0);
      const ask = have + 6;
      const rq = await call('supervisor', 'POST', '/inventory/requests', { lot_id: lot(), item_id: I().plain, quantity: String(ask), note: 'for block 4', client_txn_id: `rq-${rid()}` });
      expect(rq.status).toBe(201);
      expect(rq.data.status).toBe('pending');
      const id = rq.data.id;
      expect((await call('manager', 'GET', '/inventory/requests?status=pending')).data.some((r) => r.id === id)).toBe(true);
      expect((await call('stocker2', 'GET', '/inventory/requests')).status).toBe(200);
      const tooMuch = await call('manager', 'POST', `/inventory/requests/${id}/decision`, { decision: 'approve', source_warehouse_id: W().b, approved_quantity: String(ask) });
      expect(tooMuch.status).toBe(409);
      const d = await call('manager', 'POST', `/inventory/requests/${id}/decision`, { decision: 'approve', source_warehouse_id: W().b, approved_quantity: String(have) });
      expect(d.status).toBe(200);
      expect(d.data.status).toBe('partial');
      expect(d.data.decision_note).toBe(`You asked for ${ask}, only ${have} available.`);
      expect(await bal()).toBe(1 + have);
      expect((await call('manager', 'POST', `/inventory/requests/${id}/decision`, { decision: 'reject', note: 'again' })).status).toBe(409);
      expect((await call('supervisor', 'GET', '/inventory/requests')).data.find((r) => r.id === id).status).toBe('partial');
    });
    test('lot items are available to a supervisor without the general inventory permission; a rejected stock-used line can be discarded by its owner', async () => {
      expect((await call('supervisor', 'GET', '/inventory/lot-items')).status).toBe(200);
      const mine = await call('supervisor', 'GET', '/inventory/lots');
      expect(mine.data.map((l) => l.id)).toEqual([lot()]); // only the supervisor's own plantation's lot
      const r = await call('worker', 'POST', '/inventory/outbox/discards', { client_txn_id: `use-${rid()}`, kind: 'lotUse', reason: 'Entered by mistake' });
      expect(r.status).toBe(201);
    });
  });
});
