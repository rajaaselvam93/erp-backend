/**
 * Inventory HTTP layer: validation, wire format (snake_case), error mapping, and the read endpoints.
 * All reads are bound to the caller's company. Writes go through service.js.
 */
const { ok, okList, httpError, paging } = require('../helpers');
const { InventoryError } = require('./errors');
const { isLockTimeout, sequelize } = require('./db');
const { check, schemas } = require('./validation');
const svc = require('./service');
const { today: todayIn, addDays } = require('../time');
const { writeAudit } = require('../support');

const SELECT = (sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });

const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const toWire = (v) => {
  if (Array.isArray(v)) return v.map(toWire);
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).map(([k, val]) => [snake(k), toWire(val)]));
  return v;
};

const ctxOf = (req) => ({ companyId: req.companyId, userId: req.userId, permissions: req.darPermissions, ip: req.ip });

const body = (schema, req) => {
  const { value, errors } = check(schema, req.body);
  if (errors.length) throw httpError(422, 'Validation failed', errors);
  return value;
};

/** Business-rule and lock errors become clean DAR errors; anything else is a real fault. */
const guard = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof InventoryError) return next(httpError(e.statusCode, e.message, e.errors, e.code));
    if (isLockTimeout(e)) return next(Object.assign(httpError(503, 'The stock is busy, please try again', null, 'inventory_busy'), { retryAfter: 2 }));
    return next(e);
  }
};

const camel = (b) => ({
  itemId: b.item_id, warehouseId: b.warehouse_id, type: b.type, quantity: b.quantity, batchId: b.batch_id ?? undefined,
  batchNumber: b.batch_number || undefined, expiryDate: b.expiry_date || undefined, status: b.status, reasonCode: b.reason_code || undefined,
  fefoReason: b.fefo_reason || undefined, notes: b.notes || undefined, referenceType: b.reference_type || undefined,
  referenceId: b.reference_id || undefined, occurredAt: b.occurred_at, clientTxnId: b.client_txn_id,
});

// ─── Writes ──────────────────────────────────────────────────────────────────

const postMovement = guard(async (req, res) => {
  const result = await svc.postMovement(ctxOf(req), camel(body(schemas.movement, req)));
  return ok(res, toWire(result.movement), result.replayed ? 'Already recorded' : 'Movement recorded', result.replayed ? 200 : 201);
});

const requestAdjustment = guard(async (req, res) => {
  const b = body(schemas.adjustment, req);
  const result = await svc.requestAdjustment(ctxOf(req), {
    itemId: b.item_id, warehouseId: b.warehouse_id, batchId: b.batch_id ?? undefined, stockStatus: b.stock_status, direction: b.direction,
    quantity: b.quantity, reasonCode: b.reason_code, notes: b.notes || undefined, clientTxnId: b.client_txn_id,
  });
  return ok(res, toWire(result.adjustment), result.replayed ? 'Already requested' : 'Adjustment requested for approval', result.replayed ? 200 : 201);
});

const decideAdjustment = guard(async (req, res) => {
  const b = body(schemas.decision, req);
  const out = await svc.decideAdjustment(ctxOf(req), { id: Number(req.params.id), decision: b.decision, note: b.note || undefined, stepUpCode: b.step_up_code });
  if (out.expired) throw new InventoryError('request_expired', 'This request has expired and can no longer be approved', { status: 409 });
  return ok(res, toWire(out.adjustment), b.decision === 'approve' ? 'Adjustment approved and posted' : 'Adjustment rejected');
});

const dispatchTransfer = guard(async (req, res) => {
  const b = body(schemas.transfer, req);
  const result = await svc.dispatchTransfer(ctxOf(req), {
    fromWarehouseId: b.from_warehouse_id, toWarehouseId: b.to_warehouse_id, notes: b.notes || undefined, clientTxnId: b.client_txn_id,
    lines: b.lines.map((l) => ({ itemId: l.item_id, batchId: l.batch_id ?? undefined, quantity: l.quantity, fefoReason: l.fefo_reason || undefined })),
  });
  return ok(res, toWire(result.transfer), result.replayed ? 'Already dispatched' : 'Transfer dispatched', result.replayed ? 200 : 201);
});

const receiveTransfer = guard(async (req, res) => {
  const b = body(schemas.receive, req);
  const result = await svc.receiveTransfer(ctxOf(req), {
    id: Number(req.params.id), closeWithDiscrepancy: Boolean(b.close_with_discrepancy),
    receipts: b.receipts.map((r) => ({ lineId: r.line_id, quantity: r.quantity })),
  });
  return ok(res, toWire(result.transfer), 'Receipt recorded');
});

const cancelTransfer = guard(async (req, res) => {
  const result = await svc.cancelTransfer(ctxOf(req), { id: Number(req.params.id) });
  return ok(res, toWire(result.transfer), 'Transfer cancelled');
});

/** The owner explicitly discarded a pending or failed movement on the phone: record who, what and why. */
const recordDiscard = guard(async (req, res) => {
  const b = body(schemas.discard, req);
  const ctx = ctxOf(req);
  // Stock-used lines are written by field workers, who hold no inventory permission; the other kinds need one.
  const may = b.kind === 'lotUse' || ['inventory:post', 'inventory:adjust', 'inventory:transfer'].some((p) => req.darPermissions.includes(p));
  if (!may) throw httpError(403, 'Permission required: inventory:post or inventory:adjust or inventory:transfer');
  await writeAudit(null, {
    userId: ctx.userId, companyId: ctx.companyId, module: 'inventory', event: 'inventory_outbox_discard', resourceType: `inventory_${b.kind}`,
    resourceId: b.client_txn_id, description: `Owner discarded a pending ${b.kind}: ${b.reason}`, newValues: { summary: b.summary || null }, ipAddress: ctx.ip,
  });
  return ok(res, { client_txn_id: b.client_txn_id }, 'Discard recorded', 201);
});

// ─── Reads ───────────────────────────────────────────────────────────────────

const listWarehouses = guard(async (req, res) => {
  const rows = await SELECT(
    'SELECT id, warehouse_code, warehouse_name, is_active, is_central, plantation_id FROM warehouses WHERE company_id = :c AND deleted_at IS NULL ORDER BY warehouse_name',
    { c: req.companyId }
  );
  return ok(res, toWire(rows.map((w) => ({ id: w.id, code: w.warehouse_code, name: w.warehouse_name, isActive: Boolean(w.is_active), isCentral: Boolean(w.is_central), plantationId: w.plantation_id }))));
});

const listItems = guard(async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = ['i.company_id = :c', 'i.deleted_at IS NULL'];
  const r = { c: req.companyId, limit, offset };
  if (req.query.search) { where.push('(i.sku LIKE :s OR i.item_name LIKE :s)'); r.s = `%${String(req.query.search).slice(0, 80)}%`; }
  if (req.query.active !== undefined) { where.push('i.is_active = :a'); r.a = req.query.active === 'false' ? 0 : 1; }
  const stockJoin = req.query.warehouse_id ? 'AND s.warehouse_id = :w' : '';
  if (req.query.warehouse_id) r.w = req.query.warehouse_id;
  const [{ total }] = await SELECT(`SELECT COUNT(*) AS total FROM inventory_items i WHERE ${where.join(' AND ')}`, r);
  const rows = await SELECT(
    `SELECT i.id, i.sku, i.item_name, i.unit_of_measure, i.is_active, i.tracks_batches, i.tracks_expiry,
            COALESCE(SUM(CASE WHEN s.status = 'available' THEN s.quantity END), 0) AS available,
            COALESCE(SUM(CASE WHEN s.status = 'quarantine' THEN s.quantity END), 0) AS quarantined
       FROM inventory_items i LEFT JOIN dar_inv_stock s ON s.item_id = i.id ${stockJoin}
      WHERE ${where.join(' AND ')} GROUP BY i.id ORDER BY i.item_name LIMIT :limit OFFSET :offset`,
    r
  );
  return okList(res, toWire(rows.map((i) => ({ id: i.id, sku: i.sku, name: i.item_name, unit: i.unit_of_measure, isActive: Boolean(i.is_active), tracksBatches: Boolean(i.tracks_batches), tracksExpiry: Boolean(i.tracks_expiry), available: String(i.available), quarantined: String(i.quarantined) }))), { page, limit, total: Number(total) });
});

const stockRows = (companyId, { itemId, warehouseId }) => {
  const where = ['s.company_id = :c'];
  const r = { c: companyId };
  if (itemId) { where.push('s.item_id = :i'); r.i = itemId; }
  if (warehouseId) { where.push('s.warehouse_id = :w'); r.w = warehouseId; }
  return SELECT(
    `SELECT s.item_id, s.warehouse_id, w.warehouse_name, s.batch_id, b.batch_number, b.expiry_date, s.status, s.quantity
       FROM dar_inv_stock s JOIN warehouses w ON w.id = s.warehouse_id LEFT JOIN dar_inv_batches b ON b.id = s.batch_id
      WHERE ${where.join(' AND ')} AND s.quantity <> 0 ORDER BY w.warehouse_name, b.expiry_date, s.id`,
    r
  );
};
const stockView = (s) => ({ itemId: s.item_id, warehouseId: s.warehouse_id, warehouseName: s.warehouse_name, batchId: s.batch_id === null ? null : Number(s.batch_id), batchNumber: s.batch_number, expiryDate: s.expiry_date ? String(s.expiry_date).slice(0, 10) : null, status: s.status, quantity: String(s.quantity) });

const getItem = guard(async (req, res) => {
  const [item] = await SELECT('SELECT id, sku, item_name, description, unit_of_measure, is_active, tracks_batches, tracks_expiry FROM inventory_items WHERE id = :i AND company_id = :c AND deleted_at IS NULL', { i: req.params.id, c: req.companyId });
  if (!item) throw httpError(404, 'Item not found');
  const stock = await stockRows(req.companyId, { itemId: item.id });
  return ok(res, toWire({ id: item.id, sku: item.sku, name: item.item_name, description: item.description, unit: item.unit_of_measure, isActive: Boolean(item.is_active), tracksBatches: Boolean(item.tracks_batches), tracksExpiry: Boolean(item.tracks_expiry), stock: stock.map(stockView) }));
});

const listStock = guard(async (req, res) => {
  const rows = await stockRows(req.companyId, { itemId: req.query.item_id, warehouseId: req.query.warehouse_id });
  return ok(res, toWire(rows.map(stockView)));
});

const listMovements = guard(async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = ['m.company_id = :c'];
  const r = { c: req.companyId, limit, offset };
  for (const [q, col] of [['item_id', 'm.item_id'], ['warehouse_id', 'm.warehouse_id'], ['type', 'm.movement_type'], ['batch_id', 'm.batch_id']]) {
    if (req.query[q]) { where.push(`${col} = :${q}`); r[q] = req.query[q]; }
  }
  if (req.query.from) { where.push('m.occurred_at >= :from'); r.from = req.query.from; }
  if (req.query.to) { where.push('m.occurred_at < :to'); r.to = req.query.to; }
  if (req.query.mine === 'true') { where.push('m.created_by = :u'); r.u = req.userId; }
  const [{ total }] = await SELECT(`SELECT COUNT(*) AS total FROM dar_inv_movements m WHERE ${where.join(' AND ')}`, r);
  const rows = await SELECT(`SELECT m.* FROM dar_inv_movements m WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT :limit OFFSET :offset`, r);
  return okList(res, toWire(rows.map(svc.movementView)), { page, limit, total: Number(total) });
});

const listAdjustments = guard(async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = ['company_id = :c'];
  const r = { c: req.companyId, limit, offset };
  if (req.query.status) { where.push('status = :s'); r.s = req.query.status; }
  if (req.query.mine === 'true') { where.push('requested_by = :u'); r.u = req.userId; }
  const [{ total }] = await SELECT(`SELECT COUNT(*) AS total FROM dar_inv_adjustments WHERE ${where.join(' AND ')}`, r);
  const rows = await SELECT(`SELECT * FROM dar_inv_adjustments WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT :limit OFFSET :offset`, r);
  return okList(res, toWire(rows.map(svc.adjustmentView)), { page, limit, total: Number(total) });
});

const listTransfers = guard(async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = ['company_id = :c'];
  const r = { c: req.companyId, limit, offset };
  if (req.query.status) { where.push('status = :s'); r.s = req.query.status; }
  for (const [q, col] of [['from_warehouse_id', 'from_warehouse_id'], ['to_warehouse_id', 'to_warehouse_id']]) if (req.query[q]) { where.push(`${col} = :${q}`); r[q] = req.query[q]; }
  const [{ total }] = await SELECT(`SELECT COUNT(*) AS total FROM dar_inv_transfers WHERE ${where.join(' AND ')}`, r);
  const rows = await SELECT(`SELECT * FROM dar_inv_transfers WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT :limit OFFSET :offset`, r);
  const ids = rows.map((x) => x.id);
  const lines = ids.length ? await SELECT('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id IN (:ids) ORDER BY id', { ids }) : [];
  return okList(res, toWire(rows.map((t) => svc.transferView(t, lines.filter((l) => l.transfer_id === t.id)))), { page, limit, total: Number(total) });
});

const getTransfer = guard(async (req, res) => {
  const [t] = await SELECT('SELECT * FROM dar_inv_transfers WHERE id = :id AND company_id = :c', { id: req.params.id, c: req.companyId });
  if (!t) throw httpError(404, 'Transfer not found');
  const lines = await SELECT('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id = :id ORDER BY id', { id: t.id });
  return ok(res, toWire(svc.transferView(t, lines)));
});

/**
 * Alerts are computed when read, so they are always exact. They need rules (reorder levels and lead days
 * are still undecided, INV-F13): with no rules the answer says so rather than inventing thresholds.
 */
const alerts = guard(async (req, res) => {
  const rules = await SELECT('SELECT * FROM dar_inv_alert_rules WHERE company_id = :c AND is_active = 1', { c: req.companyId });
  if (!rules.length) return ok(res, { configured: false, low_stock: [], expiry_soon: [] });
  const out = { configured: true, low_stock: [], expiry_soon: [] };
  const day = todayIn();
  for (const rule of rules.filter((x) => x.kind === 'low_stock')) {
    const rows = await SELECT(
      `SELECT s.item_id, s.warehouse_id, SUM(s.quantity) AS available FROM dar_inv_stock s
        WHERE s.company_id = :c AND s.status = 'available' ${rule.item_id ? 'AND s.item_id = :i' : ''} ${rule.warehouse_id ? 'AND s.warehouse_id = :w' : ''}
        GROUP BY s.item_id, s.warehouse_id HAVING SUM(s.quantity) <= :t`,
      { c: req.companyId, i: rule.item_id, w: rule.warehouse_id, t: rule.threshold }
    );
    out.low_stock.push(...rows.map((x) => ({ item_id: x.item_id, warehouse_id: x.warehouse_id, available: String(x.available), threshold: String(rule.threshold) })));
  }
  for (const rule of rules.filter((x) => x.kind === 'expiry_soon')) {
    const rows = await SELECT(
      `SELECT s.item_id, s.warehouse_id, s.batch_id, b.batch_number, b.expiry_date, s.quantity FROM dar_inv_stock s JOIN dar_inv_batches b ON b.id = s.batch_id
        WHERE s.company_id = :c AND s.status = 'available' AND s.quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= :limit
          ${rule.item_id ? 'AND s.item_id = :i' : ''} ${rule.warehouse_id ? 'AND s.warehouse_id = :w' : ''} ORDER BY b.expiry_date`,
      { c: req.companyId, limit: addDays(day, rule.lead_days), i: rule.item_id, w: rule.warehouse_id }
    );
    out.expiry_soon.push(...rows.map((x) => ({ item_id: x.item_id, warehouse_id: x.warehouse_id, batch_id: Number(x.batch_id), batch_number: x.batch_number, expiry_date: String(x.expiry_date).slice(0, 10), quantity: String(x.quantity), expired: String(x.expiry_date).slice(0, 10) <= day })));
  }
  return ok(res, out);
});

/** Does every balance equal the sum of its ledger rows? Returns the rows that do not (should always be empty). */
const reconcile = guard(async (req, res) => {
  const rows = await SELECT(
    `SELECT s.item_id, s.warehouse_id, s.batch_id, s.status, s.quantity AS balance, COALESCE(SUM(m.quantity_delta), 0) AS ledger
       FROM dar_inv_stock s LEFT JOIN dar_inv_movements m
         ON m.item_id = s.item_id AND m.warehouse_id = s.warehouse_id AND m.status = s.status AND (m.batch_id <=> s.batch_id)
      WHERE s.company_id = :c GROUP BY s.id HAVING balance <> ledger`,
    { c: req.companyId }
  );
  return ok(res, { consistent: rows.length === 0, mismatches: toWire(rows.map((x) => ({ itemId: x.item_id, warehouseId: x.warehouse_id, batchId: x.batch_id, status: x.status, balance: String(x.balance), ledger: String(x.ledger) }))) });
});

module.exports = {
  postMovement, requestAdjustment, decideAdjustment, dispatchTransfer, receiveTransfer, cancelTransfer, recordDiscard,
  listWarehouses, listItems, getItem, listStock, listMovements, listAdjustments, listTransfers, getTransfer, alerts, reconcile,
  _internal: { toWire, camel, snake },
};
