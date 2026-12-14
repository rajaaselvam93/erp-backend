/**
 * Daily activity capture (BRD 4.2) with the Annex B validation rules, plus the
 * submit / approve workflow transitions.
 */
const { Op } = require('sequelize');
const { sequelize, Activity, Lot, ACTIVITY_INCLUDE } = require('../models');
const { applyDecision } = require('../approvals');
const serialize = require('../serializers');
const schemas = require('../validation');
const { ACTIVITY_TYPES, APPROVAL_STATUSES, RULES } = require('../constants');
const { acceptImage, publicPhotoPath } = require('../middleware');
const { decide } = require('../workflow');
const { ok, okList, fail, httpError, paging, scope, pad, removeFile, audit } = require('../helpers');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const loadFull = (id) => Activity.findByPk(id, { include: ACTIVITY_INCLUDE });

const findVisible = async (req, id) => {
  const where = { id, ...scope(req) };
  if (req.darRole === 'field_worker') where.createdBy = req.userId;
  const row = await Activity.findOne({ where, include: ACTIVITY_INCLUDE });
  if (!row) throw httpError(404, 'Activity not found');
  return row;
};

const list = async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = { ...scope(req) };

  // A field worker only ever sees their own entries.
  if (req.darRole === 'field_worker') where.createdBy = req.userId;

  const { approval_status: status, lot_id: lotId, activity_type: type } = req.query;
  if (status) {
    if (!APPROVAL_STATUSES.includes(status)) throw httpError(422, 'Valid approval_status required');
    where.approvalStatus = status;
  }
  if (lotId) where.lotId = lotId;
  if (type) where.activityType = type;

  const { count, rows } = await Activity.findAndCountAll({
    where,
    include: ACTIVITY_INCLUDE,
    order: [['dateTime', 'DESC'], ['id', 'DESC']],
    limit,
    offset,
    distinct: true,
  });
  return okList(res, rows.map(serialize.activity), { page, limit, total: count });
};

const get = async (req, res) => ok(res, serialize.activity(await findVisible(req, req.params.id)));

const create = async (req, res, next) => {
  const file = req.file;
  let stored = false; // once the row is committed its photo must be kept
  try {
    const { value, errors } = schemas.validate(schemas.activityCreate, req.body);
    const problems = [...errors];

    // GPS and a photo are mandatory for every submission (BRD Annex B §6.1).
    if (!file) problems.push({ field: 'photo', message: 'Photo attachment is mandatory' });
    else if (!(await acceptImage(file))) {
      problems.push({ field: 'photo', message: 'Photo must be a valid JPEG or PNG image' });
    }
    if (problems.length) {
      removeFile(file && file.path);
      return fail(res, 422, problems[0].message, problems);
    }

    // Timestamp integrity: no unauthorised backdating, no future entries (§6.3).
    const when = value.date_time.getTime();
    const now = Date.now();
    if (when > now + RULES.futureToleranceMinutes * MINUTE) {
      throw httpError(422, 'Activity date/time cannot be in the future');
    }
    if (now - when > RULES.maxBackdateDays * DAY) {
      throw httpError(422, `Backdating beyond ${RULES.maxBackdateDays} days is not allowed`);
    }

    const created = await sequelize.transaction(async (transaction) => {
      // Locking the lot row serialises concurrent submissions for the same lot,
      // so the duplicate check below cannot be raced past.
      const lot = await Lot.findOne({
        where: { id: value.lot_id, status: 'active', ...scope(req) },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!lot) throw httpError(422, 'Valid lot_id required');

      const lotArea = Number(lot.totalAreaHectares);
      if (value.area_covered > lotArea) {
        throw httpError(
          422,
          `Area covered (${value.area_covered} ha) cannot exceed the lot area (${lotArea} ha)`
        );
      }

      const window = RULES.duplicateWindowMinutes * MINUTE;
      const duplicate = await Activity.findOne({
        where: {
          lotId: lot.id,
          activityType: value.activity_type,
          dateTime: { [Op.between]: [new Date(when - window), new Date(when + window)] },
          // A rejected entry must be re-enterable, so it never counts as a duplicate.
          approvalStatus: { [Op.ne]: 'rejected' },
        },
        transaction,
      });
      if (duplicate) {
        throw httpError(
          409,
          `Duplicate activity: this lot already has ${value.activity_type.replace(/_/g, ' ')} ` +
            `recorded within ${RULES.duplicateWindowMinutes} minutes`
        );
      }

      const row = await Activity.create(
        {
          companyId: req.companyId || null,
          lotId: lot.id,
          activityType: value.activity_type,
          activityCategory: ACTIVITY_TYPES[value.activity_type],
          dateTime: value.date_time,
          areaCovered: value.area_covered,
          quantity: value.quantity,
          laborCount: value.labor_count,
          durationHours: value.duration_hours,
          gpsLatitude: value.gps_latitude,
          gpsLongitude: value.gps_longitude,
          photoPath: publicPhotoPath(file),
          remarks: value.remarks || null,
          equipmentUsed: value.equipment_used || null,
          approvalStatus: 'draft',
          createdBy: req.userId,
        },
        { transaction }
      );
      await row.update({ activityCode: `ACT-${pad(row.id)}` }, { transaction });
      return row;
    });

    stored = true;
    const full = await loadFull(created.id);
    await audit(req, {
      action: 'create',
      resourceType: 'dar_activity',
      resourceId: created.id,
      description: `Created activity ${full.activityCode} (${full.activityType})`,
      newValues: serialize.activity(full),
    });
    return ok(res, serialize.activity(full), 'Activity created', 201);
  } catch (err) {
    // If nothing was stored for this request, do not keep its photo.
    if (!stored) removeFile(file && file.path);
    return next(err);
  }
};

/** draft → submitted. Idempotent, so an offline retry after success is harmless. */
const submit = async (req, res) => {
  const row = await findVisible(req, req.params.id);

  if (row.approvalStatus !== 'draft') {
    if (['submitted', 'supervisor_approved', 'manager_approved'].includes(row.approvalStatus)) {
      return ok(res, serialize.activity(row), 'Activity already submitted');
    }
    throw httpError(422, `Only draft activities can be submitted (current status: ${row.approvalStatus})`);
  }
  if (row.createdBy !== req.userId && !['supervisor', 'manager', 'super_admin'].includes(req.darRole)) {
    throw httpError(403, 'Only the author can submit this activity');
  }

  await row.update({ approvalStatus: 'submitted', submittedAt: new Date(), rejectionReason: null });
  await audit(req, {
    action: 'update',
    resourceType: 'dar_activity',
    resourceId: row.id,
    description: `Submitted activity ${row.activityCode}`,
    oldValues: { approval_status: 'draft' },
    newValues: { approval_status: 'submitted' },
  });
  return ok(res, serialize.activity(row), 'Activity submitted');
};

/** Approve or reject at the caller's level of the chain. */
const approve = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.approvalAction, req.body);
  if (errors.length) return fail(res, 422, errors[0].message, errors);

  const row = await findVisible(req, req.params.id);
  const outcome = decide({
    status: row.approvalStatus,
    role: req.darRole,
    action: value.action,
    remarks: value.remarks,
    isAuthor: row.createdBy === req.userId,
  });
  if (outcome.error) throw httpError(outcome.statusCode, outcome.error);
  if (outcome.unchanged) return ok(res, serialize.activity(row), 'No change');

  const before = row.approvalStatus;
  await applyDecision({
    row,
    resourceType: 'activity',
    newStatus: outcome.status,
    action: value.action,
    remarks: value.remarks,
    req,
  });
  await audit(req, {
    action: value.action === 'reject' ? 'reject' : 'approve',
    resourceType: 'dar_activity',
    resourceId: row.id,
    description: `${value.action === 'reject' ? 'Rejected' : 'Approved'} activity ${row.activityCode}`,
    oldValues: { approval_status: before },
    newValues: { approval_status: outcome.status, remarks: value.remarks || null },
  });
  // Reload so the response carries the decision just recorded in `approvals`.
  const fresh = await loadFull(row.id);
  return ok(res, serialize.activity(fresh), value.action === 'reject' ? 'Activity rejected' : 'Activity approved');
};

module.exports = { list, get, create, submit, approve };
