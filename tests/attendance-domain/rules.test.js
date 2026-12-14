const r = require('../../src/dar/attendance/rules');
const { AttendanceError } = r;

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AttendanceError ? e.code : `OTHER:${e.message}`;
  }
  return null;
};

// A point and positions at known distances (1 degree of latitude is about 111,195 m).
const centre = { lat: 7.0845, lng: 125.6127 };
const north = (m) => ({ lat: centre.lat + m / 111195, lng: centre.lng });
const cfg = { radiusM: 100, maxAccuracyM: 50 };
const classify = (fix, over = {}) => r.classifyCheckIn({ fix, centre, config: cfg, ...over });

describe('haversine', () => {
  test('zero distance, and a known distance within a metre of reality', () => {
    expect(r.haversineMeters(1, 2, 1, 2)).toBe(0);
    expect(Math.abs(r.haversineMeters(0, 0, 1, 0) - 111195)).toBeLessThan(5);
    expect(Math.abs(r.haversineMeters(centre.lat, centre.lng, north(250).lat, north(250).lng) - 250)).toBeLessThan(1);
  });
});

describe('check-in classification (server decides)', () => {
  test('inside 100 m with good accuracy is accepted with no reason', () => {
    const p = north(40);
    expect(classify({ ...p, accuracyM: 8, mocked: false })).toMatchObject({ status: 'inside', reasonRequired: false });
  });
  test('boundary: exactly at the radius is inside; one metre beyond is outside', () => {
    expect(classify({ ...north(99), accuracyM: 5 }).status).toBe('inside');
    expect(classify({ ...north(102), accuracyM: 5 }).status).toBe('outside');
  });
  test('outside needs a reason', () => {
    expect(classify({ ...north(400), accuracyM: 5 })).toMatchObject({ status: 'outside', reasonRequired: true });
  });
  test('poor accuracy is UNVERIFIED even when the reported point is at the centre', () => {
    expect(classify({ ...centre, accuracyM: 200 })).toMatchObject({ status: 'unverified', reasonRequired: true });
  });
  test('a mock-location flag is unverified; so is a missing accuracy', () => {
    expect(classify({ ...centre, accuracyM: 3, mocked: true }).status).toBe('unverified');
    expect(classify({ ...centre }).status).toBe('unverified');
  });
  test('no fix or a location error is unavailable and needs a reason', () => {
    expect(classify({ error: 'permission_denied' })).toMatchObject({ status: 'unavailable', distanceM: null, reasonRequired: true });
    expect(classify(undefined).status).toBe('unavailable');
    expect(classify({ lat: 999, lng: 0, accuracyM: 3 }).status).toBe('unavailable');
  });
  test('a status claimed by the phone is ignored', () => {
    expect(classify({ ...north(900), accuracyM: 5, status: 'inside', geo_status: 'inside' }).status).toBe('outside');
  });
  test('FAIL CLOSED: no geofence centre refuses check-in, never guesses', () => {
    expect(code(() => r.classifyCheckIn({ fix: centre, centre: null, config: cfg }))).toBe('geofence_not_configured');
    expect(code(() => r.classifyCheckIn({ fix: centre, centre: { lat: null, lng: null }, config: cfg }))).toBe('geofence_not_configured');
    expect(code(() => r.classifyCheckIn({ fix: centre, centre: { lat: 0, lng: 0 }, config: { radiusM: -1, maxAccuracyM: 50 } }))).toBe('geofence_not_configured');
  });
  test('FAIL CLOSED: an undecided accuracy tolerance refuses check-in', () => {
    expect(code(() => classify({ ...centre, accuracyM: 5 }, { config: { radiusM: 100, maxAccuracyM: null } }))).toBe('accuracy_not_configured');
    expect(code(() => classify({ ...centre, accuracyM: 5 }, { config: { radiusM: 100 } }))).toBe('accuracy_not_configured');
  });
  test('the radius defaults to the confirmed 100 m', () => {
    expect(r.DEFAULT_RADIUS_M).toBe(100);
    expect(classify({ ...north(99), accuracyM: 5 }, { config: { maxAccuracyM: 50 } }).status).toBe('inside');
  });
});

describe('capture time and work date', () => {
  const now = Date.UTC(2026, 11, 7, 2, 0, 0); // 10:00 on 2026-12-07 at UTC+8
  test('work date is the plantation calendar day, not the UTC day', () => {
    expect(r.workDateOf(Date.UTC(2026, 11, 6, 17, 0, 0))).toBe('2026-12-07'); // 01:00 local on the 7th
    expect(r.workDateOf(Date.UTC(2026, 11, 7, 15, 59, 0))).toBe('2026-12-07');
    expect(r.workDateOf(Date.UTC(2026, 11, 7, 16, 0, 0))).toBe('2026-12-08');
  });
  test('future, far-past and invalid times are refused; a delayed offline sync is accepted', () => {
    expect(code(() => r.checkCaptureTime(now + 10 * 60000, now))).toBe('time_invalid');
    expect(code(() => r.checkCaptureTime(now - 4 * 86400000, now))).toBe('time_invalid');
    expect(code(() => r.checkCaptureTime(NaN, now))).toBe('time_invalid');
    expect(r.checkCaptureTime(now + 4 * 60000, now)).toBe('2026-12-07');
    expect(r.checkCaptureTime(now - 2 * 86400000, now)).toBe('2026-12-05');
  });
});

describe('check-out', () => {
  const att = { checkInAtMs: 1000, checkOutAt: null, checkOutClientId: null };
  test('needs a check-in, cannot precede it, and works with no location condition', () => {
    expect(code(() => r.planCheckOut({ attendance: null, capturedAtMs: 2000, clientId: 'c1' }))).toBe('no_check_in');
    expect(code(() => r.planCheckOut({ attendance: att, capturedAtMs: 500, clientId: 'c1' }))).toBe('time_invalid');
    expect(r.planCheckOut({ attendance: att, capturedAtMs: 2000, clientId: 'c1' })).toEqual({ ok: true });
  });
  test('a second, different check-out is refused; the same client id is a retry', () => {
    const done = { ...att, checkOutAt: 3000, checkOutClientId: 'c1' };
    expect(code(() => r.planCheckOut({ attendance: done, capturedAtMs: 4000, clientId: 'c2' }))).toBe('already_checked_out');
    expect(r.planCheckOut({ attendance: done, capturedAtMs: 4000, clientId: 'c1' })).toEqual({ ok: true });
  });
});

describe('missed check-out (separate from the work report)', () => {
  const att = { workDate: '2026-12-05', checkOutAt: null };
  test('allowed for a past day with no check-out and nothing pending', () => {
    expect(r.checkMissedCheckoutEligibility({ attendance: att, pendingCount: 0, todayYmd: '2026-12-07' })).toBe(true);
  });
  test.each([
    [{ attendance: null, pendingCount: 0, todayYmd: '2026-12-07' }, 'not_found'],
    [{ attendance: { workDate: '2026-12-07', checkOutAt: null }, pendingCount: 0, todayYmd: '2026-12-07' }, 'not_past_date'],
    [{ attendance: { workDate: '2026-12-05', checkOutAt: 5 }, pendingCount: 0, todayYmd: '2026-12-07' }, 'has_check_out'],
    [{ attendance: att, pendingCount: 1, todayYmd: '2026-12-07' }, 'already_pending'],
  ])('refused %#', (input, expected) => expect(code(() => r.checkMissedCheckoutEligibility(input))).toBe(expected));
  test('an explanation must say something', () => {
    expect(code(() => r.validateExplanation('  '))).toBe('explanation_required');
    expect(r.validateExplanation('  phone died  ')).toBe('phone died');
  });
  test('only the CURRENT supervisor or manager decides, never the requester, never an admin by default', () => {
    const base = { requesterId: 'w', currentSupervisorId: 's', currentManagerId: 'm' };
    expect(r.canDecideMissedCheckout({ ...base, actorId: 's' })).toBe(true);
    expect(r.canDecideMissedCheckout({ ...base, actorId: 'm' })).toBe(true);
    expect(r.canDecideMissedCheckout({ ...base, actorId: 'w' })).toBe(false);
    expect(r.canDecideMissedCheckout({ ...base, actorId: 'admin' })).toBe(false);
    expect(r.canDecideMissedCheckout({ ...base, actorId: 'old-supervisor' })).toBe(false);
    expect(r.canDecideMissedCheckout({ requesterId: 'w', currentSupervisorId: null, currentManagerId: null, actorId: 's' })).toBe(false);
  });
});

describe('hierarchy periods and attribution', () => {
  const P = (id, reportsTo, effectiveFrom, effectiveTo = null) => ({ id, reportsTo, effectiveFrom, effectiveTo });
  const periods = new Map([
    ['w', [P(1, 's1', '2026-01-01', '2026-12-07'), P(2, 's2', '2026-12-08')]],
    ['s1', [P(3, 'm1', '2026-01-01')]],
    ['s2', [P(4, 'm2', '2026-01-01')]],
  ]);
  test('supervisor and manager are those of the WORK DATE', () => {
    expect(r.snapshotFor({ periodsByUser: periods, userId: 'w', ymd: '2026-12-07' })).toEqual({ supervisorId: 's1', managerId: 'm1' });
    expect(r.snapshotFor({ periodsByUser: periods, userId: 'w', ymd: '2026-12-08' })).toEqual({ supervisorId: 's2', managerId: 'm2' });
  });
  test('period ends are inclusive', () => {
    expect(r.periodFor(periods.get('w'), '2026-12-07').id).toBe(1);
    expect(r.periodFor(periods.get('w'), '2026-12-08').id).toBe(2);
  });
  test('MISSING hierarchy data gives nulls, never a guess', () => {
    expect(r.snapshotFor({ periodsByUser: new Map(), userId: 'nobody', ymd: '2026-12-07' })).toEqual({ supervisorId: null, managerId: null });
    expect(r.snapshotFor({ periodsByUser: periods, userId: 'w', ymd: '2025-06-01' })).toEqual({ supervisorId: null, managerId: null });
  });
  test('overlapping periods are a data error, not silently picked', () => {
    expect(code(() => r.periodFor([P(1, 'a', '2026-01-01'), P(2, 'b', '2026-06-01')], '2026-07-01'))).toBe('hierarchy_overlap');
  });
});

describe('reassignment takes effect from the next work date', () => {
  const P = (id, reportsTo, effectiveFrom, effectiveTo = null) => ({ id, reportsTo, effectiveFrom, effectiveTo });
  const noOne = () => null;
  test('the current period ends today and the new one starts tomorrow', () => {
    const plan = r.planReassignment({ userId: 'w', newReportsTo: 's2', periods: [P(1, 's1', '2026-01-01')], todayYmd: '2026-12-07', reportsToOf: noOne });
    expect(plan.effectiveFrom).toBe('2026-12-08');
    expect(plan.closeCurrent).toEqual({ id: 1, effectiveTo: '2026-12-07' });
    expect(plan.insert).toEqual({ reportsTo: 's2', effectiveFrom: '2026-12-08' });
  });
  test('the same supervisor again changes nothing; a pending future change is replaced', () => {
    expect(r.planReassignment({ userId: 'w', newReportsTo: 's1', periods: [P(1, 's1', '2026-01-01')], todayYmd: '2026-12-07', reportsToOf: noOne }).noChange).toBe(true);
    const plan = r.planReassignment({ userId: 'w', newReportsTo: 's3', periods: [P(1, 's1', '2026-01-01', '2026-12-07'), P(2, 's2', '2026-12-08')], todayYmd: '2026-12-07', reportsToOf: noOne });
    expect(plan.replaceFutureId).toBe(2);
    expect(plan.insert.reportsTo).toBe('s3');
  });
  test('a first assignment has no period to close', () => {
    const plan = r.planReassignment({ userId: 'w', newReportsTo: 's1', periods: [], todayYmd: '2026-12-07', reportsToOf: noOne });
    expect(plan.closeCurrent).toBeNull();
    expect(plan.insert.effectiveFrom).toBe('2026-12-08');
  });
  test('removing the supervisor is allowed (reports to nobody)', () => {
    const plan = r.planReassignment({ userId: 'w', newReportsTo: null, periods: [P(1, 's1', '2026-01-01')], todayYmd: '2026-12-07', reportsToOf: noOne });
    expect(plan.insert).toEqual({ reportsTo: null, effectiveFrom: '2026-12-08' });
  });
  test('self-reporting and reporting loops are refused', () => {
    expect(code(() => r.planReassignment({ userId: 'w', newReportsTo: 'w', periods: [], todayYmd: '2026-12-07', reportsToOf: noOne }))).toBe('self_reporting');
    const chain = (u) => ({ s: 'w' })[u] || null; // s already reports to w; making w report to s is a loop
    expect(code(() => r.planReassignment({ userId: 'w', newReportsTo: 's', periods: [], todayYmd: '2026-12-07', reportsToOf: chain }))).toBe('reporting_loop');
  });
  test('month-end rollover', () => {
    expect(r.planReassignment({ userId: 'w', newReportsTo: 's', periods: [], todayYmd: '2026-12-31', reportsToOf: noOne }).effectiveFrom).toBe('2027-01-01');
  });
});

describe('confirmed settings (2026-12-07): 100 m radius, 50 m accuracy, kept separate', () => {
  const { geoConfig } = require('../../src/dar/attendance/service');
  const saved = { a: process.env.ATTENDANCE_MAX_ACCURACY_M, r: process.env.ATTENDANCE_RADIUS_M };
  afterEach(() => {
    for (const [k, v] of [['ATTENDANCE_MAX_ACCURACY_M', saved.a], ['ATTENDANCE_RADIUS_M', saved.r]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  test('defaults are the confirmed values', () => {
    delete process.env.ATTENDANCE_MAX_ACCURACY_M;
    delete process.env.ATTENDANCE_RADIUS_M;
    expect(geoConfig()).toEqual({ maxAccuracyM: 50, radiusM: 100 });
    expect(r.DEFAULT_MAX_ACCURACY_M).toBe(50);
    expect(r.DEFAULT_RADIUS_M).toBe(100);
  });
  test('changing one never changes the other', () => {
    process.env.ATTENDANCE_MAX_ACCURACY_M = '30';
    delete process.env.ATTENDANCE_RADIUS_M;
    expect(geoConfig()).toEqual({ maxAccuracyM: 30, radiusM: 100 });
    delete process.env.ATTENDANCE_MAX_ACCURACY_M;
    process.env.ATTENDANCE_RADIUS_M = '150';
    expect(geoConfig()).toEqual({ maxAccuracyM: 50, radiusM: 150 });
  });
  test('an invalid override falls back to the confirmed default instead of disabling the check', () => {
    for (const bad of ['', 'abc', '0', '-5', 'NaN']) {
      process.env.ATTENDANCE_MAX_ACCURACY_M = bad;
      process.env.ATTENDANCE_RADIUS_M = bad;
      expect(geoConfig()).toEqual({ maxAccuracyM: 50, radiusM: 100 });
    }
  });
  test('with the defaults: a 49 m fix 20 m away is inside, a 51 m fix 20 m away is unverified, a 49 m fix 120 m away is outside', () => {
    const c = { radiusM: 100, maxAccuracyM: 50 };
    expect(r.classifyCheckIn({ fix: { ...north(20), accuracyM: 49 }, centre, config: c }).status).toBe('inside');
    expect(r.classifyCheckIn({ fix: { ...north(20), accuracyM: 51 }, centre, config: c }).status).toBe('unverified');
    expect(r.classifyCheckIn({ fix: { ...north(120), accuracyM: 49 }, centre, config: c }).status).toBe('outside');
    expect(r.classifyCheckIn({ fix: { ...north(20), accuracyM: 50 }, centre, config: c }).status).toBe('inside'); // the limit itself is accepted
  });
  test('the 3-day capture window is the existing DAR rule, not a new number', () => {
    expect(require('../../src/dar/constants').RULES.maxBackdateDays).toBe(3);
  });
});
