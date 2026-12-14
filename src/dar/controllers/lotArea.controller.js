/**
 * Lot-area governance (BRD 4.1.2 — CDO directive).
 *
 * Lot area is the baseline for every productivity metric, so it is never edited
 * in place. Instead:
 *
 *   1. a manager requests a change, with a reason            (PUT  …/area)
 *   2. a DIFFERENT manager or super admin approves/rejects   (POST …/area/:id/decision)
 *   3. only on approval does the lot's area change and its version increment
 *
 * Every step is stored (dar_lot_area_changes) and audited, giving the full
 * version history the BRD requires.
 */
const { Op } = require('sequelize');
const { sequelize, Lot, Activity, LotAreaChange } = require('../models');
const serialize = require('../serializers');
const schemas = require('../validation');
const { ok, okList, fail, httpError, paging, scope, audit } = require('../helpers');

const num = Number;

const findLot = async (req, id, options = {}) => {
  const lot = await Lot.findOne({ where: { id, ...scope(req) }, ...options });
  if (!lot) throw httpError(404, 'Lot not found');
  return lot;
};

/**
 * A lot cannot be shrunk below an area that has already been worked: that would
 * leave recorded activities exceeding their own lot (BRD §5.2 data integrity).
 */
const assertAreaCoversRecordedWork = async (lotId, newArea, transaction) => {
  const largest = await Activity.max('areaCovered', {
    where: { lotId, approvalStatus: { [Op.ne]: 'rejected' } },
    transaction,
  });
  if (largest !== null && largest !== undefined && num(largest) > newArea) {
    throw httpError(
      422,
      `Lot area cannot be reduced below ${num(largest)} ha: an existing activity already covers that area`
    );
  }
};

/** Version history of a lot's area, newest first (pending requests included). */
const history = async (req, res) => {
  const lot = await findLot(req, req.params.id);
  const { limit, offset, page } = paging(req.query);
  const { count, rows } = await LotAreaChange.findAndCountAll({
    where: { lotId: lot.id },
    order: [['id', 'DESC']],
    limit,
    offset,
  });
  return okList(res, rows.map(serialize.lotAreaChange), { page, limit, total: count });
};

/** Raises a change request. The lot itself is NOT modified. */
const request = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.lotAreaRequest, req.body);
  if (errors.length) return fail(res, 422, errors[0].message, errors);

  const change = await sequelize.transaction(async (transaction) => {
    const lot = await findLot(req, req.params.id, { transaction, lock: transaction.LOCK.UPDATE });

    const proposed = num(value.total_area_hectares);
    if (proposed === num(lot.totalAreaHectares)) {
      throw httpError(422, 'The new area is the same as the current area');
    }
    const open = await LotAreaChange.findOne({ where: { lotId: lot.id, status: 'pending' }, transaction });
    if (open) throw httpError(409, 'This lot already has a lot-area change awaiting a decision');

    await assertAreaCoversRecordedWork(lot.id, proposed, transaction);

    return LotAreaChange.create(
      {
        companyId: lot.companyId,
        lotId: lot.id,
        oldAreaHectares: lot.totalAreaHectares,
        newAreaHectares: proposed,
        changeReason: value.reason,
        status: 'pending',
        versionBefore: lot.version,
        requestedBy: req.userId,
      },
      { transaction }
    );
  });

  await audit(req, {
    action: 'update',
    resourceType: 'dar_lot_area',
    resourceId: change.lotId,
    description: `Requested lot area change ${change.oldAreaHectares} → ${change.newAreaHectares} ha`,
    newValues: serialize.lotAreaChange(change),
  });
  return ok(res, serialize.lotAreaChange(change), 'Lot area change submitted for approval', 201);
};

/** Approve or reject a pending request. */
const decide = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.approvalAction, req.body);
  if (errors.length) return fail(res, 422, errors[0].message, errors);

  if (!['manager', 'super_admin'].includes(req.darRole)) {
    throw httpError(403, 'Only a manager or super admin can decide a lot area change');
  }
  const remarks = (value.remarks || '').trim();
  if (value.action === 'reject' && !remarks) throw httpError(422, 'Rejection reason is required');

  const target = value.action === 'approve' ? 'approved' : 'rejected';

  const result = await sequelize.transaction(async (transaction) => {
    const lot = await findLot(req, req.params.id, { transaction, lock: transaction.LOCK.UPDATE });
    const change = await LotAreaChange.findOne({
      where: { id: req.params.changeId, lotId: lot.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!change) throw httpError(404, 'Lot area change not found');

    // A retry of the same decision is harmless.
    if (change.status === target) return { change, repeated: true };
    if (change.status !== 'pending') {
      throw httpError(409, `This request was already ${change.status}`);
    }
    // Segregation of duties: nobody approves their own request.
    if (change.requestedBy === req.userId) {
      throw httpError(403, 'The person who requested a lot area change cannot decide it');
    }

    if (target === 'approved') {
      // The request was raised against a specific version of the lot.
      if (lot.version !== change.versionBefore) {
        throw httpError(409, 'The lot changed after this request was raised — raise a new request');
      }
      await assertAreaCoversRecordedWork(lot.id, num(change.newAreaHectares), transaction);
      await lot.update(
        { totalAreaHectares: change.newAreaHectares, version: lot.version + 1 },
        { transaction }
      );
    }

    await change.update(
      {
        status: target,
        decidedBy: req.userId,
        decidedAt: new Date(),
        decisionRemarks: remarks || null,
        versionAfter: target === 'approved' ? lot.version : null,
      },
      { transaction }
    );
    return { change, repeated: false, lot };
  });

  if (!result.repeated) {
    await audit(req, {
      action: target === 'approved' ? 'approve' : 'reject',
      resourceType: 'dar_lot_area',
      resourceId: result.change.lotId,
      description: `${target === 'approved' ? 'Approved' : 'Rejected'} lot area change ` +
        `${result.change.oldAreaHectares} → ${result.change.newAreaHectares} ha`,
      newValues: serialize.lotAreaChange(result.change),
    });
  }
  return ok(
    res,
    serialize.lotAreaChange(result.change),
    result.repeated ? 'No change' : `Lot area change ${target}`
  );
};

module.exports = { history, request, decide };
