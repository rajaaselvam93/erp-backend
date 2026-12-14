/**
 * Attendance business rules as PURE functions (no database, no clock).
 *
 * Confirmed rules encoded here (Attendance Revisions 21 to 25, decisions of 2026-12-07):
 *   - check-in within 100 m of the site is accepted normally; outside needs a reason and notifies the supervisor
 *   - check-out can happen anywhere
 *   - the SERVER computes the distance and the status; a status sent by the phone is never trusted
 *   - an inaccurate location is never shown as verified ("unverified" is its own state)
 *   - a missed check-out explanation is separate from the daily work report
 *   - the supervisor and manager of the WORK DATE are snapshotted and never rewritten
 *   - a reassignment takes effect from the NEXT work date
 *
 * FAIL CLOSED where a value is not decided:
 *   - no geofence centre for the plantation  -> check-in refused (never guessed, never bypassed)
 *   - an invalid accuracy tolerance          -> check-in refused (the confirmed default is 50 m)
 */
const { addDays, today: todayIn } = require('../time');
const { RULES } = require('../constants');

class AttendanceError extends Error {
  constructor(code, message, { status = 422, details = null } = {}) {
    super(message);
    this.name = 'AttendanceError';
    this.code = code;
    this.statusCode = status;
    this.details = details;
    this.errors = Array.isArray(details) ? details : null;
    this.darError = true;
  }
}

const need = (cond, code, message, extra) => {
  if (!cond) throw new AttendanceError(code, message, extra);
};
const hasText = (s) => typeof s === 'string' && s.trim().length > 0;

const GEO_STATUSES = Object.freeze(['inside', 'outside', 'unverified', 'unavailable']);
const DEFAULT_RADIUS_M = 100; // confirmed: the geofence radius
// Confirmed 2026-12-07 (decision D3, Revision 21): the GPS ACCURACY tolerance. It is a different quantity from the
// radius: radius says how far from the site is still "inside"; this says how good a fix must be before the
// distance can be trusted at all. A worse fix is "unverified", never "inside".
const DEFAULT_MAX_ACCURACY_M = 50;

// ─── Geometry ────────────────────────────────────────────────────────────────

const toRad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
const haversineMeters = (lat1, lng1, lat2, lng2) => {
  const R = 6371008.8;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
};

const validCoord = (lat, lng) =>
  typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

// ─── Check-in classification ─────────────────────────────────────────────────

/**
 * fix    : { lat, lng, accuracyM, mocked, error }  (what the phone reported)
 * centre : { lat, lng } | null                      (the plantation's approved point)
 * config : { radiusM, maxAccuracyM }                (maxAccuracyM null = not decided)
 * Returns { status, distanceM, reasonRequired }.
 */
const classifyCheckIn = ({ fix, centre, config }) => {
  need(centre && validCoord(centre.lat, centre.lng), 'geofence_not_configured', 'Check-in is not available: this plantation has no approved geofence location yet', { status: 409 });
  const radius = config.radiusM ?? DEFAULT_RADIUS_M;
  need(Number.isFinite(radius) && radius > 0, 'geofence_not_configured', 'Check-in is not available: the geofence radius is not valid', { status: 409 });
  need(typeof config.maxAccuracyM === 'number' && config.maxAccuracyM > 0, 'accuracy_not_configured', 'Check-in is not available: the GPS accuracy tolerance has not been set yet', { status: 409 });

  const f = fix || {};
  if (f.error || !validCoord(f.lat, f.lng)) {
    return { status: 'unavailable', distanceM: null, reasonRequired: true };
  }
  const distanceM = Math.round(haversineMeters(f.lat, f.lng, centre.lat, centre.lng));
  const accuracyKnown = typeof f.accuracyM === 'number' && Number.isFinite(f.accuracyM) && f.accuracyM >= 0;
  if (f.mocked === true || !accuracyKnown || f.accuracyM > config.maxAccuracyM) {
    return { status: 'unverified', distanceM, reasonRequired: true };
  }
  return distanceM <= radius
    ? { status: 'inside', distanceM, reasonRequired: false }
    : { status: 'outside', distanceM, reasonRequired: true };
};

// ─── Time ────────────────────────────────────────────────────────────────────

/** The plantation's calendar day of an instant. */
const workDateOf = (instantMs) => todayIn(instantMs);

/**
 * A capture time must not be in the future (beyond clock drift) and not older than the DAR backdating window.
 * (The 3-day window is the existing DAR rule; attendance has not set its own, so it is reused and flagged.)
 */
const checkCaptureTime = (capturedAtMs, nowMs, { maxBackdateDays = RULES.maxBackdateDays, futureToleranceMinutes = RULES.futureToleranceMinutes } = {}) => {
  need(Number.isFinite(capturedAtMs), 'time_invalid', 'captured_at is not a valid time');
  need(capturedAtMs <= nowMs + futureToleranceMinutes * 60000, 'time_invalid', 'captured_at is in the future');
  need(nowMs - capturedAtMs <= maxBackdateDays * 86400000, 'time_invalid', `captured_at is more than ${maxBackdateDays} days old`);
  return workDateOf(capturedAtMs);
};

// ─── Check-out and reports ───────────────────────────────────────────────────

const planCheckOut = ({ attendance, capturedAtMs, clientId }) => {
  need(attendance, 'no_check_in', 'There is no check-in for that day', { status: 409 });
  if (attendance.checkOutAt) {
    // Same client id = a retry of the same punch (handled as a replay before this runs); anything else is refused.
    need(attendance.checkOutClientId === clientId, 'already_checked_out', 'This day already has a check-out', { status: 409 });
  }
  need(capturedAtMs >= attendance.checkInAtMs, 'time_invalid', 'Check-out cannot be before check-in');
  return { ok: true };
};

/** A missed-check-out explanation: past date, no check-out, nothing pending. */
const checkMissedCheckoutEligibility = ({ attendance, pendingCount, todayYmd }) => {
  need(attendance, 'not_found', 'Attendance record not found', { status: 404 });
  need(attendance.workDate < todayYmd, 'not_past_date', 'A missed check-out can only be explained for a past day', { status: 409 });
  need(!attendance.checkOutAt, 'has_check_out', 'This day already has a check-out', { status: 409 });
  need(pendingCount === 0, 'already_pending', 'An explanation for this day is already waiting for a decision', { status: 409 });
  return true;
};

const validateExplanation = (text) => {
  need(hasText(text) && text.trim().length >= 3, 'explanation_required', 'Explain why there was no check-out');
  return text.trim();
};

/**
 * Who may decide a missed-check-out explanation: the requester's CURRENT supervisor or that supervisor's manager.
 * Admin is view-only until SPC decides otherwise. Nobody decides their own.
 */
const canDecideMissedCheckout = ({ actorId, requesterId, currentSupervisorId, currentManagerId }) => {
  if (!actorId || String(actorId) === String(requesterId)) return false;
  return [currentSupervisorId, currentManagerId].filter(Boolean).map(String).includes(String(actorId));
};

// ─── Hierarchy periods ───────────────────────────────────────────────────────

const inPeriod = (p, ymd) => p.effectiveFrom <= ymd && (p.effectiveTo === null || p.effectiveTo === undefined || ymd <= p.effectiveTo);

/** The period of one user covering a date, or null. Overlaps are a data error and are refused loudly. */
const periodFor = (periods, ymd) => {
  const hits = periods.filter((p) => inPeriod(p, ymd));
  need(hits.length <= 1, 'hierarchy_overlap', 'The reporting history has overlapping periods', { status: 500 });
  return hits[0] || null;
};

/** Supervisor and manager of `userId` on `ymd`, from each person's own periods. Missing data gives nulls. */
const snapshotFor = ({ periodsByUser, userId, ymd }) => {
  const mine = periodFor(periodsByUser.get(String(userId)) || [], ymd);
  const supervisorId = mine && mine.reportsTo ? String(mine.reportsTo) : null;
  const boss = supervisorId ? periodFor(periodsByUser.get(supervisorId) || [], ymd) : null;
  const managerId = boss && boss.reportsTo ? String(boss.reportsTo) : null;
  return { supervisorId, managerId };
};

/**
 * Plans a reassignment made on `todayYmd`: the current period ends today and the new one starts TOMORROW,
 * so today's attendance keeps its attribution. A not-yet-started period is replaced.
 * `reportsToOf(userId, ymd)` is used to refuse a reporting loop.
 */
const planReassignment = ({ userId, newReportsTo, periods, todayYmd, reportsToOf }) => {
  const effectiveFrom = addDays(todayYmd, 1);
  need(!newReportsTo || String(newReportsTo) !== String(userId), 'self_reporting', 'A person cannot report to themselves');
  if (newReportsTo) {
    let cursor = String(newReportsTo);
    const seen = new Set([String(userId)]);
    for (let i = 0; i < 50 && cursor; i += 1) {
      need(!seen.has(cursor), 'reporting_loop', 'That would create a reporting loop');
      seen.add(cursor);
      cursor = reportsToOf(cursor, effectiveFrom) ? String(reportsToOf(cursor, effectiveFrom)) : null;
    }
  }
  const current = periods.find((p) => inPeriod(p, todayYmd)) || null;
  const future = periods.find((p) => p.effectiveFrom >= effectiveFrom) || null;
  const sameBoss = (a, b) => (a ? String(a) : null) === (b ? String(b) : null);
  const noChange = !future && current && sameBoss(current.reportsTo, newReportsTo);
  return {
    effectiveFrom,
    noChange: Boolean(noChange),
    closeCurrent: current && !noChange && current.effectiveFrom <= todayYmd ? { id: current.id, effectiveTo: todayYmd } : null,
    replaceFutureId: future ? future.id : null,
    insert: noChange ? null : { reportsTo: newReportsTo ? String(newReportsTo) : null, effectiveFrom },
  };
};

module.exports = {
  AttendanceError,
  GEO_STATUSES,
  DEFAULT_RADIUS_M,
  DEFAULT_MAX_ACCURACY_M,
  haversineMeters,
  classifyCheckIn,
  workDateOf,
  checkCaptureTime,
  planCheckOut,
  checkMissedCheckoutEligibility,
  validateExplanation,
  canDecideMissedCheckout,
  inPeriod,
  periodFor,
  snapshotFor,
  planReassignment,
};
