/**
 * Harvest records (BRD 4.2 / Annex B §4.2). Average weight, rejected weight and
 * yield per hectare are always calculated by the server — never accepted from
 * the client (BRD: no manual override of computed metrics).
 */
const { sequelize, Harvest, Lot, LOT_HIERARCHY_INCLUDE } = require('../models');
const serialize = require('../serializers');
const schemas = require('../validation');
const { APPROVAL_STATUSES } = require('../constants');
const { acceptImage, publicPhotoPath } = require('../middleware');
const { decide } = require('../workflow');
const { applyDecision } = require('../approvals');
const { ok, okList, fail, httpError, paging, scope, pad, removeFile, audit } = require('../helpers');

const DAY = 24 * 60 * 60 * 1000;

const loadFull = (id) => Harvest.findByPk(id, { include: LOT_HIERARCHY_INCLUDE });

const findVisible = async (req, id) => {
  const where = { id, ...scope(req) };
  if (req.darRole === 'field_worker') where.createdBy = req.userId;
  const row = await Harvest.findOne({ where, include: LOT_HIERARCHY_INCLUDE });
  if (!row) throw httpError(404, 'Harvest not found');
  return row;
};

const list = async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = { ...scope(req) };
  if (req.darRole === 'field_worker') where.createdBy = req.userId;

  const { approval_status: status, lot_id: lotId } = req.query;
  if (status) {
    if (!APPROVAL_STATUSES.includes(status)) throw httpError(422, 'Valid approval_status required');
    where.approvalStatus = status;
  }
  if (lotId) where.lotId = lotId;

  const { count, rows } = await Harvest.findAndCountAll({
    where,
    include: LOT_HIERARCHY_INCLUDE,
    order: [['harvestDate', 'DESC'], ['id', 'DESC']],
    limit,
    offset,
    distinct: true,
  });
  return okList(res, rows.map(serialize.harvest), { page, limit, total: count });
};

const get = async (req, res) => ok(res, serialize.harvest(await findVisible(req, req.params.id)));

const create = async (req, res, next) => {
  const file = req.file;
  let stored = false; // once the row is committed its photo must be kept
  try {
    const { value, errors } = schemas.validate(schemas.harvestCreate, req.body);
    const problems = [...errors];
    // A photo is optional for harvests, but if one is sent it must be a real image.
    if (file && !(await acceptImage(file))) {
      problems.push({ field: 'photo', message: 'Photo must be a valid JPEG or PNG image' });
    }
    if (problems.length) {
      removeFile(file && file.path);
      return fail(res, 422, problems[0].message, problems);
    }

    // A harvest date is a calendar date; allow a day of slack for timezones
    // (a device ahead of UTC is already on "tomorrow"), but nothing beyond.
    if (Date.parse(value.harvest_date) > Date.now() + DAY) {
      throw httpError(422, 'Harvest date cannot be in the future');
    }

    const totalWeight = Number(value.total_weight);
    const bunches = Number(value.number_of_bunches);
    const rejectionRate = Number(value.rejection_rate);

    const created = await sequelize.transaction(async (transaction) => {
      const lot = await Lot.findOne({
        where: { id: value.lot_id, status: 'active', ...scope(req) },
        transaction,
      });
      if (!lot) throw httpError(422, 'Valid lot_id required');

      const row = await Harvest.create(
        {
          companyId: req.companyId || null,
          lotId: lot.id,
          harvestDate: value.harvest_date,
          numberOfBunches: bunches,
          totalWeight,
          avgWeight: Number((totalWeight / bunches).toFixed(2)),
          rejectionRate,
          rejectedWeight: Number(((totalWeight * rejectionRate) / 100).toFixed(2)),
          harvestTeamSize: value.harvest_team_size ?? null,
          supervisorId: null,
          photoPath: file ? publicPhotoPath(file) : null,
          remarks: value.remarks || null,
          // The app has no separate submit step for harvests: a created record
          // enters the approval queue straight away.
          approvalStatus: 'submitted',
          createdBy: req.userId,
        },
        { transaction }
      );
      await row.update({ harvestCode: `HRV-${pad(row.id)}` }, { transaction });
      return row;
    });

    stored = true;
    const full = await loadFull(created.id);
    await audit(req, {
      action: 'create',
      resourceType: 'dar_harvest',
      resourceId: created.id,
      description: `Created harvest ${full.harvestCode}`,
      newValues: serialize.harvest(full),
    });
    return ok(res, serialize.harvest(full), 'Harvest created', 201);
  } catch (err) {
    if (!stored) removeFile(file && file.path);
    return next(err);
  }
};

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
  if (outcome.unchanged) return ok(res, serialize.harvest(row), 'No change');

  const before = row.approvalStatus;
  await applyDecision({
    row,
    resourceType: 'harvest',
    newStatus: outcome.status,
    action: value.action,
    remarks: value.remarks,
    req,
  });
  await audit(req, {
    action: value.action === 'reject' ? 'reject' : 'approve',
    resourceType: 'dar_harvest',
    resourceId: row.id,
    description: `${value.action === 'reject' ? 'Rejected' : 'Approved'} harvest ${row.harvestCode}`,
    oldValues: { approval_status: before },
    newValues: { approval_status: outcome.status, remarks: value.remarks || null },
  });
  return ok(res, serialize.harvest(row), value.action === 'reject' ? 'Harvest rejected' : 'Harvest approved');
};

module.exports = { list, get, create, approve };
