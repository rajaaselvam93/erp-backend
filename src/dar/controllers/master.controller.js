/**
 * Master-data endpoints (plantations, districts, blocks, lots, workers,
 * equipment). One factory builds list / get / create / update for each entity so
 * hierarchy integrity, code uniqueness, tenant scoping and auditing behave the
 * same everywhere.
 */
const { Op } = require('sequelize');
const {
  sequelize,
  Plantation,
  District,
  Block,
  Lot,
  Worker,
  Equipment,
} = require('../models');
const serialize = require('../serializers');
const schemas = require('../validation');
const { ok, okList, fail, httpError, paging, scope, pad, audit } = require('../helpers');

/**
 * Builds the controller for one entity.
 *
 * - `fields`        request key → model attribute (what create/update may write).
 * - `codeKey`       request key carrying the human code (e.g. `lot_id`).
 * - `parents`       request key → { model, label } to validate against the
 *                   caller's tenant (hierarchy integrity, BRD §5.2).
 * - `filters`       query key → model attribute for equality filters.
 * - `searchAttrs`   attributes matched by `?search=`.
 * - `readonlyOnUpdate` request keys that may not change through a plain update.
 */
const makeEntity = ({
  model,
  resource,
  prefix,
  codeAttr,
  codeKey,
  label,
  fields,
  parents = {},
  filters = {},
  searchAttrs = [],
  schema,
  serializer,
  readonlyOnUpdate = {},
  order = [['id', 'ASC']],
}) => {
  const duplicateMessage = `${label} code already exists`;

  const assertParents = async (values, req, transaction) => {
    for (const [key, { model: parentModel, label: parentLabel }] of Object.entries(parents)) {
      if (values[key] === undefined || values[key] === null) continue;
      const parent = await parentModel.findOne({ where: { id: values[key], ...scope(req) }, transaction });
      if (!parent) throw httpError(422, `Valid ${key} required`, [{ field: key, message: `${parentLabel} not found` }]);
    }
  };

  const assertCodeFree = async (code, req, transaction, exceptId = null) => {
    const clash = await model.findOne({
      where: { [codeAttr]: code, ...scope(req), ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) },
      paranoid: false,
      transaction,
    });
    if (clash) throw httpError(409, duplicateMessage);
  };

  const toAttributes = (values) => {
    const attrs = {};
    for (const [key, attr] of Object.entries(fields)) {
      if (values[key] !== undefined) attrs[attr] = values[key];
    }
    return attrs;
  };

  const list = async (req, res) => {
    const { limit, offset, page } = paging(req.query);
    const where = { ...scope(req) };
    for (const [key, attr] of Object.entries(filters)) {
      if (req.query[key] !== undefined && req.query[key] !== '') where[attr] = req.query[key];
    }
    if (req.query.search && searchAttrs.length) {
      const like = `%${req.query.search}%`;
      where[Op.or] = searchAttrs.map((attr) => ({ [attr]: { [Op.like]: like } }));
    }
    const { count, rows } = await model.findAndCountAll({ where, order, limit, offset });
    return okList(res, rows.map(serializer), { page, limit, total: count });
  };

  const get = async (req, res) => {
    const row = await model.findOne({ where: { id: req.params.id, ...scope(req) } });
    if (!row) throw httpError(404, `${label} not found`);
    return ok(res, serializer(row));
  };

  const create = async (req, res) => {
    const { value, errors } = schemas.validate(schema.create, req.body);
    if (errors.length) return fail(res, 422, errors[0].message, errors);

    const row = await sequelize.transaction(async (transaction) => {
      await assertParents(value, req, transaction);
      const requestedCode = value[codeKey];
      if (requestedCode) await assertCodeFree(requestedCode, req, transaction);

      // Without a supplied code, insert a unique placeholder then derive the
      // sequential code from the new id inside the same transaction.
      const placeholder = `PENDING-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const created = await model.create(
        { ...toAttributes(value), [codeAttr]: requestedCode || placeholder, companyId: req.companyId || null, createdBy: req.userId },
        { transaction }
      );
      if (!requestedCode) await created.update({ [codeAttr]: `${prefix}-${pad(created.id)}` }, { transaction });
      return created;
    });

    await audit(req, {
      action: 'create',
      resourceType: resource,
      resourceId: row.id,
      description: `Created ${label.toLowerCase()} ${row[codeAttr]}`,
      newValues: serializer(row),
    });
    return ok(res, serializer(row), `${label} created`, 201);
  };

  const update = async (req, res) => {
    const { value, errors } = schemas.validate(schema.update, req.body);
    if (errors.length) return fail(res, 422, errors[0].message, errors);

    const row = await model.findOne({ where: { id: req.params.id, ...scope(req) } });
    if (!row) throw httpError(404, `${label} not found`);

    // Governed fields (e.g. lot area) cannot be changed by a plain update.
    for (const [key, { attr, message }] of Object.entries(readonlyOnUpdate)) {
      if (value[key] !== undefined && Number(value[key]) !== Number(row[attr])) {
        throw httpError(422, message, [{ field: key, message }]);
      }
      delete value[key];
    }

    const before = serializer(row);
    await sequelize.transaction(async (transaction) => {
      await assertParents(value, req, transaction);
      if (value[codeKey] && value[codeKey] !== row[codeAttr]) {
        await assertCodeFree(value[codeKey], req, transaction, row.id);
      }
      await row.update(toAttributes(value), { transaction });
    });

    await audit(req, {
      action: 'update',
      resourceType: resource,
      resourceId: row.id,
      description: `Updated ${label.toLowerCase()} ${row[codeAttr]}`,
      oldValues: before,
      newValues: serializer(row),
    });
    return ok(res, serializer(row), `${label} updated`);
  };

  return { list, get, create, update };
};

// ─── Entities ────────────────────────────────────────────────────────────────

const plantations = makeEntity({
  model: Plantation,
  resource: 'dar_plantation',
  prefix: 'PLT',
  codeAttr: 'plantationCode',
  codeKey: 'plantation_id',
  label: 'Plantation',
  fields: {
    plantation_id: 'plantationCode',
    plantation_name: 'plantationName',
    region: 'region',
    province: 'province',
    municipality: 'municipality',
    total_area_ha: 'totalAreaHa',
    gps_latitude: 'gpsLatitude',
    gps_longitude: 'gpsLongitude',
    is_active: 'isActive',
  },
  searchAttrs: ['plantationName', 'plantationCode'],
  schema: schemas.plantation,
  serializer: serialize.plantation,
});

const districts = makeEntity({
  model: District,
  resource: 'dar_district',
  prefix: 'DST',
  codeAttr: 'districtCode',
  codeKey: 'district_id',
  label: 'District',
  fields: {
    district_id: 'districtCode',
    district_name: 'districtName',
    plantation_id: 'plantationId',
    total_area_ha: 'totalAreaHa',
    is_active: 'isActive',
  },
  parents: { plantation_id: { model: Plantation, label: 'Plantation' } },
  filters: { plantation_id: 'plantationId' },
  searchAttrs: ['districtName', 'districtCode'],
  schema: schemas.district,
  serializer: serialize.district,
});

const blocks = makeEntity({
  model: Block,
  resource: 'dar_block',
  prefix: 'BLK',
  codeAttr: 'blockCode',
  codeKey: 'block_id',
  label: 'Block',
  fields: {
    block_id: 'blockCode',
    block_name: 'blockName',
    district_id: 'districtId',
    total_area_ha: 'totalAreaHa',
    is_active: 'isActive',
  },
  parents: { district_id: { model: District, label: 'District' } },
  filters: { district_id: 'districtId' },
  searchAttrs: ['blockName', 'blockCode'],
  schema: schemas.block,
  serializer: serialize.block,
});

const lots = makeEntity({
  model: Lot,
  resource: 'dar_lot',
  prefix: 'LOT',
  codeAttr: 'lotCode',
  codeKey: 'lot_id',
  label: 'Lot',
  fields: {
    lot_id: 'lotCode',
    lot_name: 'lotName',
    block_id: 'blockId',
    total_area_hectares: 'totalAreaHectares',
    crop_variety: 'cropVariety',
    planting_date: 'plantingDate',
    expected_harvest_date: 'expectedHarvestDate',
    status: 'status',
    gps_latitude: 'gpsLatitude',
    gps_longitude: 'gpsLongitude',
  },
  parents: { block_id: { model: Block, label: 'Block' } },
  filters: { block_id: 'blockId', status: 'status' },
  searchAttrs: ['lotName', 'lotCode'],
  schema: schemas.lot,
  serializer: serialize.lot,
  // Lot area is the baseline for every productivity metric: it must change only
  // through the approval workflow with an audit trail (BRD 4.1.2).
  readonlyOnUpdate: {
    total_area_hectares: {
      attr: 'totalAreaHectares',
      message:
        'Lot area changes require the approval workflow: request one with PUT /master/lots/:id/area',
    },
  },
});

const workers = makeEntity({
  model: Worker,
  resource: 'dar_worker',
  prefix: 'WRK',
  codeAttr: 'workerCode',
  codeKey: 'worker_id',
  label: 'Worker',
  fields: {
    worker_id: 'workerCode',
    full_name: 'fullName',
    role: 'role',
    assigned_block_id: 'assignedBlockId',
    user_id: 'userId',
    phone_number: 'phoneNumber',
    employment_date: 'employmentDate',
    status: 'status',
  },
  parents: { assigned_block_id: { model: Block, label: 'Block' } },
  filters: { block_id: 'assignedBlockId', status: 'status', role: 'role' },
  searchAttrs: ['fullName', 'workerCode'],
  schema: schemas.worker,
  serializer: serialize.worker,
});

const equipment = makeEntity({
  model: Equipment,
  resource: 'dar_equipment',
  prefix: 'EQP',
  codeAttr: 'equipmentCode',
  codeKey: 'equipment_id',
  label: 'Equipment',
  fields: {
    equipment_id: 'equipmentCode',
    name: 'name',
    type: 'type',
    brand: 'brand',
    model: 'model',
    serial_number: 'serialNumber',
    assigned_block_id: 'assignedBlockId',
    status: 'status',
    purchase_date: 'purchaseDate',
    last_service_date: 'lastServiceDate',
    notes: 'notes',
  },
  parents: { assigned_block_id: { model: Block, label: 'Block' } },
  filters: { status: 'status', type: 'type', block_id: 'assignedBlockId' },
  searchAttrs: ['name', 'equipmentCode', 'serialNumber'],
  schema: schemas.equipment,
  serializer: serialize.equipment,
});

const setEquipmentStatus = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.equipmentStatus, req.body);
  if (errors.length) return fail(res, 422, errors[0].message, errors);

  const row = await Equipment.findOne({ where: { id: req.params.id, ...scope(req) } });
  if (!row) throw httpError(404, 'Equipment not found');

  const previous = row.status;
  await row.update({ status: value.status });
  await audit(req, {
    action: 'update',
    resourceType: 'dar_equipment',
    resourceId: row.id,
    description: `Equipment ${row.equipmentCode} status ${previous} → ${value.status}`,
    oldValues: { status: previous },
    newValues: { status: value.status },
  });
  return ok(res, serialize.equipment(row), 'Equipment status updated');
};

module.exports = { plantations, districts, blocks, lots, workers, equipment, setEquipmentStatus };
