/**
 * Attendance operations: one transaction per write, rules from rules.js, ownership and company enforced
 * on every query (a user can only punch for themselves; readers only see their scope).
 *
 * Idempotency: a retry of the same punch is answered FIRST (lookup by user + client id) with the stored
 * record, before any rule runs, so a delayed offline sync can never fail on a rule that changed meanwhile.
 *
 * Nothing here decides leave, calendar, rest days, retention or privacy: those are blocked.
 */
const crypto = require('crypto');
const { sequelize } = require('../../models');
const { writeAudit, writeNotification } = require('../support');
const { today: todayIn } = require('../time');
const rules = require('./rules');
const { AttendanceError } = rules;

const SELECT = (sql, replacements, t) => sequelize.query(sql, { replacements, transaction: t, type: sequelize.QueryTypes.SELECT });
const EXEC = (sql, replacements, t) => sequelize.query(sql, { replacements, transaction: t });

const isDeadlock = (e) => e && (e.original?.code === 'ER_LOCK_DEADLOCK' || e.parent?.code === 'ER_LOCK_DEADLOCK');

/**
 * One transaction per write. InnoDB resolves two writers colliding on the same day by killing one of them
 * (a deadlock); the loser is rolled back completely and is simply run again (at most twice), after which it
 * sees the winner's committed row and answers correctly (a replay or "already checked in").
 */
const tx = async (fn) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await sequelize.transaction(fn);
    } catch (e) {
      if (!isDeadlock(e) || attempt >= 2) throw e;
    }
  }
};

const isDup = (e) => e && (e.original?.code === 'ER_DUP_ENTRY' || e.parent?.code === 'ER_DUP_ENTRY');

/**
 * Radius and accuracy tolerance. Defaults are the CONFIRMED values (100 m radius, 50 m accuracy); an environment
 * variable may override either without a code change. They are separate settings and never derived from each other.
 * An invalid override is ignored (the confirmed default applies) rather than disabling the check.
 */
const geoConfig = () => {
  const acc = parseFloat(process.env.ATTENDANCE_MAX_ACCURACY_M);
  const radius = parseFloat(process.env.ATTENDANCE_RADIUS_M);
  return {
    maxAccuracyM: Number.isFinite(acc) && acc > 0 ? acc : rules.DEFAULT_MAX_ACCURACY_M,
    radiusM: Number.isFinite(radius) && radius > 0 ? radius : rules.DEFAULT_RADIUS_M,
  };
};

const iso = (v) => (v ? new Date(v).toISOString() : null);
const ymd = (v) => (v ? String(v).slice(0, 10) : null);

const view = (r) => ({
  id: Number(r.id), uuid: r.uuid, userId: r.user_id, workDate: ymd(r.work_date), plantationId: r.plantation_id === null ? null : Number(r.plantation_id),
  checkInAt: iso(r.check_in_at), geoStatus: r.geo_status, distanceM: r.check_in_distance_m === null ? null : Number(r.check_in_distance_m),
  accuracyM: r.check_in_accuracy_m === null ? null : Number(r.check_in_accuracy_m), outsideReason: r.outside_reason,
  checkInClientId: r.check_in_client_id, supervisorId: r.supervisor_id, managerId: r.manager_id, supervisorNotified: Boolean(r.supervisor_notified_at),
  checkOutAt: iso(r.check_out_at), checkOutLocationStatus: r.check_out_location_status, checkOutNote: r.check_out_note, checkOutClientId: r.check_out_client_id,
});

const toMs = (v) => (v === undefined || v === null ? NaN : new Date(v).getTime());

const audit = (t, ctx, { action, resourceType, resourceId, description, newValues }) =>
  writeAudit(t, { userId: ctx.userId, companyId: ctx.companyId, module: 'attendance', event: action, resourceType, resourceId, description, newValues });

// ─── Hierarchy ───────────────────────────────────────────────────────────────

const loadPeriods = async (companyId, userIds, t) => {
  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  const map = new Map(ids.map((i) => [i, []]));
  if (!ids.length) return map;
  const rows = await SELECT('SELECT id, user_id, reports_to_user_id, effective_from, effective_to FROM dar_team_members WHERE company_id = :c AND user_id IN (:ids) ORDER BY effective_from', { c: companyId, ids }, t);
  for (const r of rows) map.get(String(r.user_id)).push({ id: r.id, reportsTo: r.reports_to_user_id, effectiveFrom: ymd(r.effective_from), effectiveTo: ymd(r.effective_to) });
  return map;
};

/** Supervisor and manager of a user on a date. Two lookups (the user's boss, then that boss's boss). */
const attributionFor = async (companyId, userId, day, t) => {
  const first = await loadPeriods(companyId, [userId], t);
  const sup = rules.snapshotFor({ periodsByUser: first, userId, ymd: day }).supervisorId;
  if (!sup) return { supervisorId: null, managerId: null };
  const both = await loadPeriods(companyId, [userId, sup], t);
  return rules.snapshotFor({ periodsByUser: both, userId, ymd: day });
};

/** The signed-in user's own plantation and its approved centre (null until real coordinates are entered). */
const siteFor = async (ctx) => {
  if (!ctx.plantationId) return { plantationId: null, centre: null };
  const [p] = await SELECT('SELECT id, gps_latitude, gps_longitude FROM dar_plantations WHERE id = :p AND (company_id = :c OR company_id IS NULL) AND deleted_at IS NULL', { p: ctx.plantationId, c: ctx.companyId });
  if (!p) return { plantationId: null, centre: null };
  const centre = p.gps_latitude === null || p.gps_longitude === null ? null : { lat: Number(p.gps_latitude), lng: Number(p.gps_longitude) };
  return { plantationId: Number(p.id), centre };
};

// ─── Check-in ────────────────────────────────────────────────────────────────

const findByClient = async (userId, column, clientId, t) => (await SELECT(`SELECT * FROM dar_attendance WHERE user_id = :u AND ${column} = :c`, { u: userId, c: clientId }, t))[0] || null;

const notifySupervisor = async (t, ctx, row) => {
  if (!row.supervisor_id) return false; // unrouted: recorded, nobody to tell
  await writeNotification(
    t,
    {
      userId: row.supervisor_id, companyId: ctx.companyId, type: 'warning', title: `Check-in ${row.geo_status}`, module: 'attendance',
      resourceId: String(row.id), message: `${ctx.fullName || 'A team member'} checked in ${row.geo_status}${row.check_in_distance_m === null ? '' : ` (${row.check_in_distance_m} m)`}: ${row.outside_reason || ''}`.trim(),
      link: `/attendance/${row.id}`, metadata: { attendanceId: Number(row.id), userId: row.user_id, geoStatus: row.geo_status, distanceM: row.check_in_distance_m, accuracyM: row.check_in_accuracy_m },
    }
  );
  return true;
};

const checkIn = async (ctx, b) => {
  const replay = await findByClient(ctx.userId, 'check_in_client_id', b.clientId);
  if (replay) return { replayed: true, attendance: view(replay) };

  const nowMs = Date.now();
  const workDate = rules.checkCaptureTime(toMs(b.capturedAt), nowMs);
  if (!ctx.plantationId) throw new AttendanceError('no_plantation_assigned', 'You are not assigned to a plantation, so check-in is not available', { status: 409 });

  try {
    return await tx(async (t) => {
      const [plantation] = await SELECT(
        'SELECT id, gps_latitude, gps_longitude, is_active FROM dar_plantations WHERE id = :p AND (company_id = :c OR company_id IS NULL) AND deleted_at IS NULL',
        { p: ctx.plantationId, c: ctx.companyId }, t
      );
      if (!plantation) throw new AttendanceError('no_plantation_assigned', 'Your plantation was not found', { status: 409 });
      const centre = plantation.gps_latitude === null || plantation.gps_longitude === null ? null : { lat: Number(plantation.gps_latitude), lng: Number(plantation.gps_longitude) };
      const verdict = rules.classifyCheckIn({
        fix: { lat: b.lat, lng: b.lng, accuracyM: b.accuracyM, mocked: b.isMocked, error: b.locationError },
        centre, config: geoConfig(),
      });
      const reason = typeof b.outsideReason === 'string' ? b.outsideReason.trim() : '';
      if (verdict.reasonRequired && reason.length < 3) throw new AttendanceError('reason_required', 'A reason is required when you are not verified inside the work area');

      // A plain read, NOT FOR UPDATE: locking a row that does not exist yet takes a gap lock, and two simultaneous
      // first check-ins would then deadlock. The unique (user, work date) key is the real guard; a loser gets a duplicate-key
      // error, handled below.
      const existing = (await SELECT('SELECT * FROM dar_attendance WHERE user_id = :u AND work_date = :d', { u: ctx.userId, d: workDate }, t))[0];
      if (existing && existing.check_in_client_id === b.clientId) return { replayed: true, attendance: view(existing) };
      if (existing) throw Object.assign(new AttendanceError('already_checked_in', 'You already checked in for this day', { status: 409 }), { existing: view(existing) });

      const { supervisorId, managerId } = await attributionFor(ctx.companyId, ctx.userId, workDate, t);
      const uuid = crypto.randomUUID();
      const [id] = await EXEC(
        `INSERT INTO dar_attendance (uuid, company_id, user_id, work_date, plantation_id, check_in_at, check_in_received_at, check_in_lat, check_in_lng,
           check_in_accuracy_m, check_in_mocked, check_in_distance_m, geo_status, outside_reason, check_in_client_id, supervisor_id, manager_id, created_at, updated_at)
         VALUES (:uuid,:c,:u,:d,:p,:at,NOW(),:lat,:lng,:acc,:mock,:dist,:geo,:reason,:cid,:sup,:mgr,NOW(),NOW())`,
        {
          uuid, c: ctx.companyId, u: ctx.userId, d: workDate, p: ctx.plantationId, at: new Date(toMs(b.capturedAt)), lat: b.lat ?? null, lng: b.lng ?? null,
          acc: b.accuracyM ?? null, mock: b.isMocked ? 1 : 0, dist: verdict.distanceM, geo: verdict.status, reason: reason || null, cid: b.clientId, sup: supervisorId, mgr: managerId,
        }, t
      );
      let [row] = await SELECT('SELECT * FROM dar_attendance WHERE id = :id', { id }, t);
      if (verdict.status !== 'inside' && (await notifySupervisor(t, ctx, row))) {
        await EXEC('UPDATE dar_attendance SET supervisor_notified_at = NOW() WHERE id = :id', { id }, t);
        [row] = await SELECT('SELECT * FROM dar_attendance WHERE id = :id', { id }, t);
      }
      await audit(t, ctx, { action: 'attendance_check_in', resourceType: 'attendance', resourceId: id, description: `check-in ${verdict.status}`, newValues: { workDate, geoStatus: verdict.status, distanceM: verdict.distanceM, supervisorId, managerId } });
      return { replayed: false, attendance: view(row) };
    });
  } catch (e) {
    if (isDup(e)) {
      // A retry racing its first attempt: answer it as a replay if that is what happened.
      const again = await findByClient(ctx.userId, 'check_in_client_id', b.clientId);
      if (again) return { replayed: true, attendance: view(again) };
      throw new AttendanceError('already_checked_in', 'You already checked in for this day', { status: 409 });
    }
    throw e;
  }
};

// ─── Check-out ───────────────────────────────────────────────────────────────

const checkOut = async (ctx, b) => {
  const replay = await findByClient(ctx.userId, 'check_out_client_id', b.clientId);
  if (replay) return { replayed: true, attendance: view(replay) };
  const workDate = rules.checkCaptureTime(toMs(b.capturedAt), Date.now());
  try {
    return await tx(async (t) => {
      const [row] = await SELECT('SELECT * FROM dar_attendance WHERE user_id = :u AND work_date = :d FOR UPDATE', { u: ctx.userId, d: workDate }, t);
      rules.planCheckOut({
        attendance: row && { checkInAtMs: new Date(row.check_in_at).getTime(), checkOutAt: row.check_out_at, checkOutClientId: row.check_out_client_id },
        capturedAtMs: toMs(b.capturedAt), clientId: b.clientId,
      });
      const located = typeof b.lat === 'number' && typeof b.lng === 'number' && !b.locationError;
      await EXEC(
        `UPDATE dar_attendance SET check_out_at = :at, check_out_received_at = NOW(), check_out_lat = :lat, check_out_lng = :lng, check_out_accuracy_m = :acc,
           check_out_location_status = :ls, check_out_note = :note, check_out_client_id = :cid, updated_at = NOW() WHERE id = :id`,
        { at: new Date(toMs(b.capturedAt)), lat: located ? b.lat : null, lng: located ? b.lng : null, acc: located ? b.accuracyM ?? null : null, ls: located ? 'recorded' : 'unavailable', note: b.note || null, cid: b.clientId, id: row.id }, t
      );
      const [after] = await SELECT('SELECT * FROM dar_attendance WHERE id = :id', { id: row.id }, t);
      await audit(t, ctx, { action: 'attendance_check_out', resourceType: 'attendance', resourceId: row.id, description: 'check-out', newValues: { workDate, locationStatus: located ? 'recorded' : 'unavailable' } });
      return { replayed: false, attendance: view(after) };
    });
  } catch (e) {
    if (isDup(e)) {
      const again = await findByClient(ctx.userId, 'check_out_client_id', b.clientId);
      if (again) return { replayed: true, attendance: view(again) };
    }
    throw e;
  }
};

// ─── Work report (separate from attendance and from the missed-check-out explanation) ───

const workReportView = (r) => ({ id: Number(r.id), userId: r.user_id, workDate: ymd(r.work_date), workCompleted: r.work_completed, remarks: r.remarks, clientId: r.client_id, submittedAt: iso(r.submitted_at) });

const submitWorkReport = async (ctx, b) => {
  const [replay] = await SELECT('SELECT * FROM dar_work_reports WHERE user_id = :u AND client_id = :c', { u: ctx.userId, c: b.clientId });
  if (replay) return { replayed: true, report: workReportView(replay) };
  if (!b.workCompleted || !String(b.workCompleted).trim()) throw new AttendanceError('work_required', 'Describe the work completed');
  const day = String(b.workDate);
  const [att] = await SELECT('SELECT id FROM dar_attendance WHERE user_id = :u AND work_date = :d', { u: ctx.userId, d: day });
  if (!att) throw new AttendanceError('no_check_in', 'There is no check-in for that day', { status: 409 });
  try {
    const [id] = await EXEC(
      'INSERT INTO dar_work_reports (company_id, user_id, work_date, work_completed, remarks, client_id, submitted_at, created_at) VALUES (:c,:u,:d,:w,:r,:cid,NOW(),NOW())',
      { c: ctx.companyId, u: ctx.userId, d: day, w: String(b.workCompleted).trim(), r: b.remarks || null, cid: b.clientId }
    );
    const [row] = await SELECT('SELECT * FROM dar_work_reports WHERE id = :id', { id });
    return { replayed: false, report: workReportView(row) };
  } catch (e) {
    if (isDup(e)) {
      const [stored] = await SELECT('SELECT * FROM dar_work_reports WHERE user_id = :u AND work_date = :d', { u: ctx.userId, d: day });
      throw Object.assign(new AttendanceError('report_exists', 'A work report for this day already exists', { status: 409 }), { existing: stored ? workReportView(stored) : null });
    }
    throw e;
  }
};

// ─── Missed check-out ────────────────────────────────────────────────────────

const mcoView = (r) => ({ id: Number(r.id), attendanceId: Number(r.attendance_id), userId: r.user_id, explanation: r.explanation, status: r.status, submittedAt: iso(r.submitted_at), decidedBy: r.decided_by, decidedAt: iso(r.decided_at), decisionRemarks: r.decision_remarks });

const submitMissedCheckout = async (ctx, { attendanceId, explanation, clientId }) => {
  if (clientId) {
    const [replay] = await SELECT('SELECT * FROM dar_missed_checkout_requests WHERE user_id = :u AND client_id = :c', { u: ctx.userId, c: clientId });
    if (replay) return { replayed: true, request: mcoView(replay) };
  }
  const text = rules.validateExplanation(explanation);
  return tx(async (t) => {
    // Owner only: another user's attendance id is simply "not found".
    const [att] = await SELECT('SELECT * FROM dar_attendance WHERE id = :id AND user_id = :u AND company_id = :c FOR UPDATE', { id: attendanceId, u: ctx.userId, c: ctx.companyId }, t);
    const [{ n }] = att ? await SELECT("SELECT COUNT(*) AS n FROM dar_missed_checkout_requests WHERE attendance_id = :a AND status = 'pending'", { a: att.id }, t) : [{ n: 0 }];
    rules.checkMissedCheckoutEligibility({ attendance: att && { workDate: ymd(att.work_date), checkOutAt: att.check_out_at }, pendingCount: Number(n), todayYmd: todayIn() });
    const [id] = await EXEC(
      "INSERT INTO dar_missed_checkout_requests (company_id, attendance_id, user_id, explanation, status, submitted_at, client_id, created_at) VALUES (:c,:a,:u,:e,'pending',NOW(),:cid,NOW())",
      { c: ctx.companyId, a: att.id, u: ctx.userId, e: text, cid: clientId || null }, t
    );
    // Tell whoever is responsible NOW (the current supervisor), not the one of the old work date.
    const current = await attributionFor(ctx.companyId, ctx.userId, todayIn(), t);
    if (current.supervisorId) {
      await writeNotification(t, { userId: current.supervisorId, companyId: ctx.companyId, type: 'approval', title: 'Missed check-out explanation', module: 'attendance', resourceId: String(id), message: `${ctx.fullName || 'A team member'} explained a missed check-out for ${ymd(att.work_date)}`, link: `/missed-checkout-requests/${id}` });
    }
    const [row] = await SELECT('SELECT * FROM dar_missed_checkout_requests WHERE id = :id', { id }, t);
    await audit(t, ctx, { action: 'attendance_missed_checkout_submitted', resourceType: 'missed_checkout_request', resourceId: id, description: `explanation for ${ymd(att.work_date)}` });
    return { replayed: false, request: mcoView(row) };
  });
};

const decideMissedCheckout = async (ctx, { id, decision, remarks }) => {
  if (!['approve', 'reject'].includes(decision)) throw new AttendanceError('invalid_decision', 'Decision must be approve or reject');
  return tx(async (t) => {
    const [req] = await SELECT('SELECT * FROM dar_missed_checkout_requests WHERE id = :id AND company_id = :c FOR UPDATE', { id, c: ctx.companyId }, t);
    // Outside the actor's authority looks exactly like "not found".
    if (!req) throw new AttendanceError('not_found', 'Request not found', { status: 404 });
    const current = await attributionFor(ctx.companyId, req.user_id, todayIn(), t);
    if (!rules.canDecideMissedCheckout({ actorId: ctx.userId, requesterId: req.user_id, currentSupervisorId: current.supervisorId, currentManagerId: current.managerId })) {
      throw new AttendanceError('not_found', 'Request not found', { status: 404 });
    }
    if (req.status !== 'pending') throw new AttendanceError('already_decided', 'This request was already decided', { status: 409 });
    await EXEC('UPDATE dar_missed_checkout_requests SET status = :s, decided_by = :by, decided_at = NOW(), decision_remarks = :r WHERE id = :id', { s: decision === 'approve' ? 'approved' : 'rejected', by: ctx.userId, r: remarks || null, id }, t);
    await writeNotification(t, { userId: req.user_id, companyId: ctx.companyId, type: decision === 'approve' ? 'success' : 'warning', title: `Missed check-out ${decision === 'approve' ? 'approved' : 'rejected'}`, module: 'attendance', resourceId: String(id), message: remarks || '' });
    const [row] = await SELECT('SELECT * FROM dar_missed_checkout_requests WHERE id = :id', { id }, t);
    await audit(t, ctx, { action: `attendance_missed_checkout_${decision === 'approve' ? 'approved' : 'rejected'}`, resourceType: 'missed_checkout_request', resourceId: id, description: `${decision} by the current responsible person`, newValues: { requesterId: req.user_id } });
    return { request: mcoView(row) };
  });
};

// ─── Reads and scope ─────────────────────────────────────────────────────────

/**
 * People whose attendance a reader may see. FAIL CLOSED: a supervisor or manager with no hierarchy rows sees
 * no one. `admin` is company-wide by the Revision 23 access matrix; `super_admin` is NOT included (SPC decision open).
 * Returns { companyWide, userIds }.
 */
const scopeOf = async (ctx) => {
  if (ctx.role === 'admin') return { companyWide: true, userIds: [] };
  const day = todayIn();
  // "Current" means the period covers today. Ended periods (a former supervisor) and not-yet-started ones
  // (a reassignment taking effect tomorrow) grant nothing: a former supervisor sees only rows attributed to them.
  const covers = (alias) => `${alias}.effective_from <= :day AND (${alias}.effective_to IS NULL OR ${alias}.effective_to >= :day)`;
  const rows = await SELECT(
    `SELECT DISTINCT t.user_id FROM dar_team_members t
      WHERE t.company_id = :c AND ${covers('t')} AND (t.reports_to_user_id = :me
         OR t.reports_to_user_id IN (SELECT m.user_id FROM dar_team_members m WHERE m.company_id = :c AND ${covers('m')} AND m.reports_to_user_id = :me))`,
    { c: ctx.companyId, me: ctx.userId, day }
  );
  return { companyWide: false, userIds: rows.map((r) => r.user_id) };
};

const listMine = async (ctx, { from, to }) => {
  const rows = await SELECT('SELECT * FROM dar_attendance WHERE user_id = :u AND company_id = :c AND work_date BETWEEN :f AND :t ORDER BY work_date DESC', { u: ctx.userId, c: ctx.companyId, f: from, t: to });
  const reports = await SELECT('SELECT * FROM dar_work_reports WHERE user_id = :u AND work_date BETWEEN :f AND :t', { u: ctx.userId, f: from, t: to });
  return rows.map((r) => ({ ...view(r), workReport: (reports.find((x) => ymd(x.work_date) === ymd(r.work_date)) && workReportView(reports.find((x) => ymd(x.work_date) === ymd(r.work_date)))) || null }));
};

/**
 * Rows a reader may see: people in their current scope, PLUS rows attributed to them by snapshot (read only,
 * those dates only). Nothing else, and nothing at all if they have neither.
 */
const listScoped = async (ctx, { from, to, userId, geoStatus, limit = 100, offset = 0 }) => {
  const scope = await scopeOf(ctx);
  const where = ['a.company_id = :c', 'a.work_date BETWEEN :f AND :t'];
  const r = { c: ctx.companyId, f: from, t: to, me: ctx.userId, limit, offset };
  if (!scope.companyWide) {
    const parts = ['a.supervisor_id = :me', 'a.manager_id = :me'];
    if (scope.userIds.length) { parts.push('a.user_id IN (:scoped)'); r.scoped = scope.userIds; }
    where.push(`(${parts.join(' OR ')})`);
  }
  if (userId) { where.push('a.user_id = :uid'); r.uid = userId; }
  if (geoStatus) { where.push('a.geo_status = :geo'); r.geo = geoStatus; }
  const rows = await SELECT(`SELECT a.* FROM dar_attendance a WHERE ${where.join(' AND ')} ORDER BY a.work_date DESC, a.id DESC LIMIT :limit OFFSET :offset`, r);
  return rows.map(view);
};

const getScoped = async (ctx, id) => {
  const [row] = await SELECT('SELECT * FROM dar_attendance WHERE id = :id AND company_id = :c', { id, c: ctx.companyId });
  if (!row) throw new AttendanceError('not_found', 'Attendance record not found', { status: 404 });
  if (String(row.user_id) === String(ctx.userId)) return view(row);
  const scope = await scopeOf(ctx);
  const attributed = [row.supervisor_id, row.manager_id].filter(Boolean).map(String).includes(String(ctx.userId));
  if (!(scope.companyWide || attributed || scope.userIds.map(String).includes(String(row.user_id)))) {
    throw new AttendanceError('not_found', 'Attendance record not found', { status: 404 }); // outside scope is indistinguishable from absent
  }
  return view(row);
};

const listMissedCheckouts = async (ctx, { status }) => {
  const scope = await scopeOf(ctx);
  const where = ['m.company_id = :c'];
  const r = { c: ctx.companyId, me: ctx.userId };
  if (status) { where.push('m.status = :s'); r.s = status; }
  if (!scope.companyWide) {
    where.push('(m.user_id = :me' + (scope.userIds.length ? ' OR m.user_id IN (:scoped)' : '') + ')');
    if (scope.userIds.length) r.scoped = scope.userIds;
  }
  const rows = await SELECT(`SELECT m.* FROM dar_missed_checkout_requests m WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT 200`, r);
  return rows.map(mcoView);
};

// ─── Hierarchy administration ────────────────────────────────────────────────

const orgTree = async (ctx) => {
  const scope = await scopeOf(ctx);
  const where = ['t.company_id = :c', 't.effective_from <= :day', '(t.effective_to IS NULL OR t.effective_to >= :day)'];
  const r = { c: ctx.companyId, day: todayIn() };
  if (!scope.companyWide) {
    if (!scope.userIds.length) return [];
    where.push('t.user_id IN (:ids)');
    r.ids = scope.userIds;
  }
  return (await SELECT(`SELECT t.user_id, t.reports_to_user_id, t.effective_from FROM dar_team_members t WHERE ${where.join(' AND ')}`, r)).map((x) => ({ userId: x.user_id, reportsToUserId: x.reports_to_user_id, effectiveFrom: ymd(x.effective_from) }));
};

const reassign = async (ctx, { userId, reportsToUserId }) =>
  tx(async (t) => {
    const day = todayIn();
    const [target] = await SELECT('SELECT id FROM users WHERE id = :u AND company_id = :c', { u: userId, c: ctx.companyId }, t);
    if (!target) throw new AttendanceError('not_found', 'User not found', { status: 404 });
    if (reportsToUserId) {
      const [boss] = await SELECT('SELECT id FROM users WHERE id = :u AND company_id = :c', { u: reportsToUserId, c: ctx.companyId }, t);
      if (!boss) throw new AttendanceError('not_found', 'Supervisor not found', { status: 404 });
    }
    // A manager may only change people inside their own structure; an admin may change anyone in the company.
    if (ctx.role !== 'admin') {
      const scope = await scopeOf(ctx);
      if (!scope.userIds.map(String).includes(String(userId))) throw new AttendanceError('not_found', 'User not found', { status: 404 });
    }
    const mine = (await loadPeriods(ctx.companyId, [userId], t)).get(String(userId));
    const cache = new Map();
    const bossOf = async (u, d) => {
      if (!cache.has(u)) cache.set(u, (await loadPeriods(ctx.companyId, [u], t)).get(String(u)));
      const p = rules.periodFor(cache.get(u), d);
      return p ? p.reportsTo : null;
    };
    // The loop check needs synchronous lookups: pre-load the chain above the new boss.
    const chain = new Map();
    let cursor = reportsToUserId ? String(reportsToUserId) : null;
    for (let i = 0; i < 50 && cursor; i += 1) {
      const next = await bossOf(cursor, rules.workDateOf(Date.now() + 86400000));
      chain.set(cursor, next);
      cursor = next ? String(next) : null;
    }
    const plan = rules.planReassignment({ userId, newReportsTo: reportsToUserId, periods: mine, todayYmd: day, reportsToOf: (u) => chain.get(String(u)) || null });
    if (plan.noChange) return { changed: false, effectiveFrom: null };
    if (plan.replaceFutureId) await EXEC('DELETE FROM dar_team_members WHERE id = :id AND company_id = :c', { id: plan.replaceFutureId, c: ctx.companyId }, t);
    if (plan.closeCurrent) await EXEC('UPDATE dar_team_members SET effective_to = :d WHERE id = :id AND company_id = :c', { d: plan.closeCurrent.effectiveTo, id: plan.closeCurrent.id, c: ctx.companyId }, t);
    await EXEC('INSERT INTO dar_team_members (company_id, user_id, reports_to_user_id, effective_from, effective_to, created_by, created_at) VALUES (:c,:u,:r,:f,NULL,:by,NOW())', { c: ctx.companyId, u: userId, r: plan.insert.reportsTo, f: plan.insert.effectiveFrom, by: ctx.userId }, t);
    await audit(t, ctx, { action: 'attendance_reassignment', resourceType: 'team_member', resourceId: userId, description: `reports to ${plan.insert.reportsTo || 'nobody'} from ${plan.insert.effectiveFrom}`, newValues: plan.insert });
    return { changed: true, effectiveFrom: plan.insert.effectiveFrom };
  });

module.exports = {
  checkIn, checkOut, submitWorkReport, submitMissedCheckout, decideMissedCheckout,
  listMine, listScoped, getScoped, listMissedCheckouts, orgTree, reassign,
  view, scopeOf, geoConfig, siteFor,
};
