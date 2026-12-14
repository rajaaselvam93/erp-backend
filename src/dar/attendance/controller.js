/**
 * Attendance HTTP layer: validation (snake_case wire format), error mapping and the reads.
 * Writes are in service.js and the rules in rules.js.
 */
const Joi = require('joi');
const { ok, httpError, paging } = require('../helpers');
const { today: todayIn, addDays, isValidDate } = require('../time');
const { AttendanceError } = require('./rules');
const svc = require('./service');

const check = (schema, data) => {
  const { error, value } = schema.validate(data || {}, { abortEarly: false, stripUnknown: true, convert: false });
  if (!error) return { value, errors: [] };
  return { value: null, errors: error.details.map((d) => ({ field: d.path.join('.'), message: d.message.replace(/["']/g, '') })) };
};

const clientId = Joi.string().pattern(/^[A-Za-z0-9_-]{8,64}$/).required().messages({ 'string.pattern.base': 'client_id must be 8 to 64 letters, digits, - or _' });
const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const uuid = Joi.string().guid({ version: ['uuidv4', 'uuidv1', 'uuidv5'] });

const schemas = {
  checkIn: Joi.object({
    client_id: clientId,
    captured_at: Joi.string().isoDate().required(),
    lat: Joi.number().min(-90).max(90).allow(null),
    lng: Joi.number().min(-180).max(180).allow(null),
    accuracy_m: Joi.number().min(0).max(100000).allow(null),
    is_mocked: Joi.boolean(),
    location_error: Joi.string().max(60).allow('', null),
    outside_reason: Joi.string().trim().max(1000).allow('', null),
  }),
  checkOut: Joi.object({
    client_id: clientId,
    captured_at: Joi.string().isoDate().required(),
    lat: Joi.number().min(-90).max(90).allow(null),
    lng: Joi.number().min(-180).max(180).allow(null),
    accuracy_m: Joi.number().min(0).max(100000).allow(null),
    location_error: Joi.string().max(60).allow('', null),
    note: Joi.string().trim().max(1000).allow('', null),
  }),
  workReport: Joi.object({
    client_id: clientId,
    work_date: day.required(),
    work_completed: Joi.string().trim().min(1).max(4000).required(),
    remarks: Joi.string().trim().max(2000).allow('', null),
  }),
  missed: Joi.object({ explanation: Joi.string().trim().min(3).max(2000).required(), client_id: Joi.string().pattern(/^[A-Za-z0-9_-]{8,64}$/) }),
  decision: Joi.object({ decision: Joi.string().valid('approve', 'reject').required(), remarks: Joi.string().trim().max(1000).allow('', null) }),
  member: Joi.object({ reports_to_user_id: uuid.allow(null).required() }),
};

const body = (schema, req) => {
  const { value, errors } = check(schema, req.body);
  if (errors.length) throw httpError(422, 'Validation failed', errors);
  return value;
};

const ctxOf = (req) => ({
  companyId: req.companyId,
  userId: req.userId,
  role: req.darRole,
  fullName: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim(),
  plantationId: (() => {
    const meta = req.user && req.user.metadata && typeof req.user.metadata === 'object' ? req.user.metadata : {};
    const n = Number(meta.assignedPlantationId);
    return Number.isInteger(n) && n > 0 ? n : null;
  })(),
});

const guard = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof AttendanceError) {
      const err = httpError(e.statusCode, e.message, e.errors, e.code);
      if (e.existing) err.existing = e.existing;
      return next(err);
    }
    return next(e);
  }
};

const range = (req) => {
  const to = req.query.to || todayIn();
  const from = req.query.from || addDays(to, -30);
  if (!isValidDate(from) || !isValidDate(to)) throw httpError(422, 'from and to must be valid dates (YYYY-MM-DD)');
  if (from > to) throw httpError(422, 'from must not be after to');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 366) throw httpError(422, 'The range may not be longer than 366 days');
  return { from, to };
};

const cap = (q) => {
  const p = paging(q);
  return { limit: p.limit, offset: p.offset, page: p.page };
};

// ─── Writes ──────────────────────────────────────────────────────────────────

const checkIn = guard(async (req, res) => {
  const b = body(schemas.checkIn, req);
  const out = await svc.checkIn(ctxOf(req), {
    clientId: b.client_id, capturedAt: b.captured_at, lat: b.lat ?? undefined, lng: b.lng ?? undefined, accuracyM: b.accuracy_m ?? undefined,
    isMocked: b.is_mocked === true, locationError: b.location_error || undefined, outsideReason: b.outside_reason || undefined,
  });
  return ok(res, out.attendance, out.replayed ? 'Already recorded' : 'Checked in', out.replayed ? 200 : 201);
});

const checkOut = guard(async (req, res) => {
  const b = body(schemas.checkOut, req);
  const out = await svc.checkOut(ctxOf(req), {
    clientId: b.client_id, capturedAt: b.captured_at, lat: b.lat ?? undefined, lng: b.lng ?? undefined, accuracyM: b.accuracy_m ?? undefined,
    locationError: b.location_error || undefined, note: b.note || undefined,
  });
  return ok(res, out.attendance, out.replayed ? 'Already recorded' : 'Checked out', out.replayed ? 200 : 201);
});

const submitWorkReport = guard(async (req, res) => {
  const b = body(schemas.workReport, req);
  if (!isValidDate(b.work_date)) throw httpError(422, 'work_date is not a valid date');
  const out = await svc.submitWorkReport(ctxOf(req), { clientId: b.client_id, workDate: b.work_date, workCompleted: b.work_completed, remarks: b.remarks || undefined });
  return ok(res, out.report, out.replayed ? 'Already recorded' : 'Work report saved', out.replayed ? 200 : 201);
});

const submitMissedCheckout = guard(async (req, res) => {
  const b = body(schemas.missed, req);
  const out = await svc.submitMissedCheckout(ctxOf(req), { attendanceId: Number(req.params.id), explanation: b.explanation, clientId: b.client_id });
  return ok(res, out.request, out.replayed ? 'Already recorded' : 'Explanation submitted', out.replayed ? 200 : 201);
});

const decideMissedCheckout = guard(async (req, res) => {
  const b = body(schemas.decision, req);
  const out = await svc.decideMissedCheckout(ctxOf(req), { id: Number(req.params.id), decision: b.decision, remarks: b.remarks || undefined });
  return ok(res, out.request, `Explanation ${b.decision === 'approve' ? 'approved' : 'rejected'}`);
});

const reassign = guard(async (req, res) => {
  const b = body(schemas.member, req);
  const out = await svc.reassign(ctxOf(req), { userId: req.params.userId, reportsToUserId: b.reports_to_user_id });
  return ok(res, { changed: out.changed, effective_from: out.effectiveFrom }, out.changed ? 'Takes effect from the next work date' : 'No change');
});

// ─── Reads ───────────────────────────────────────────────────────────────────

const listMine = guard(async (req, res) => ok(res, await svc.listMine(ctxOf(req), range(req))));

const listScoped = guard(async (req, res) => {
  const { limit, offset } = cap(req.query);
  const rows = await svc.listScoped(ctxOf(req), { ...range(req), userId: req.query.user_id, geoStatus: req.query.geo_status, limit, offset });
  return ok(res, rows);
});

const getOne = guard(async (req, res) => ok(res, await svc.getScoped(ctxOf(req), Number(req.params.id))));

const listMissed = guard(async (req, res) => ok(res, await svc.listMissedCheckouts(ctxOf(req), { status: req.query.status })));

const orgHierarchy = guard(async (req, res) => ok(res, await svc.orgTree(ctxOf(req))));

/** What the check-in screen needs to know: is check-in available, and why not. Never exposes coordinates. */
const config = guard(async (req, res) => {
  const c = svc.geoConfig();
  const site = await svc.siteFor(ctxOf(req));
  // The centre is the user's OWN plantation point, sent so the phone can preview inside/outside. The server
  // still recomputes the distance and decides; a null centre means check-in is not available yet.
  return ok(res, {
    radius_m: c.radiusM,
    accuracy_configured: c.maxAccuracyM !== null,
    max_accuracy_m: c.maxAccuracyM,
    plantation_assigned: site.plantationId !== null,
    geofence_configured: site.centre !== null,
    centre: site.centre,
    check_in_available: site.plantationId !== null && site.centre !== null && c.maxAccuracyM !== null,
  });
});

module.exports = {
  checkIn, checkOut, submitWorkReport, submitMissedCheckout, decideMissedCheckout, reassign,
  listMine, listScoped, getOne, listMissed, orgHierarchy, config,
  _internal: { check, schemas, ctxOf, range },
};
