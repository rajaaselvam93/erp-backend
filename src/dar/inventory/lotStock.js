/**
 * Stock held at a LOT: a field worker records "stock used" in the day's update, a supervisor receives / returns
 * stock for the lot and asks the manager for more, and the manager approves all, part or none of a request.
 *
 * Every public function is one transaction; stock arithmetic is exact (BigInt units) and the CHECK constraint on
 * `dar_inv_lot_stock.quantity >= 0` backs up the explicit check. Approving a request moves stock OUT of a warehouse
 * (ledger `transfer_out`, FEFO) and INTO the lot (`allocation`) in the same transaction, so the two can never disagree.
 *
 * Who may do what is decided here from the caller's DAR role (the permission matrix is deliberately unchanged):
 *   use      : field_worker, supervisor, manager, super_admin
 *   receive / return / request : supervisor, manager, super_admin
 *   decide   : manager, super_admin
 */
const crypto = require('crypto');
const { writeAudit, writeNotification } = require('../support');
const { today: todayIn } = require('../time');
const { toUnits, fromUnits } = require('./quantity');
const { InventoryError } = require('./errors');
const rules = require('./rules');
const { inTransaction, isDuplicate } = require('./db');
const { lockStock, batchView, applyDelta } = require('./ledger');

/** Low-stock alert level, in one place (decided: 2 units). */
const LOW_STOCK_LEVEL = '2';
const RETURN_REASONS = ['defective', 'expired'];

const ROLES = {
  use: ['field_worker', 'supervisor', 'manager', 'super_admin'],
  stock: ['supervisor', 'manager', 'super_admin'],
  decide: ['manager', 'super_admin'],
};
const requireRole = (ctx, group) => {
  if (!ROLES[group].includes(ctx.role)) throw new InventoryError('forbidden', 'Your role cannot do this', { status: 403 });
};

/** '4.0000' -> '4', '1.5000' -> '1.5': quantities in messages people read. */
const plain = (q) => String(q).includes('.') ? String(q).replace(/0+$/, '').replace(/\.$/, '') : String(q);

const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
const positive = (v) => {
  let u;
  try { u = toUnits(v); } catch (e) { throw new InventoryError('invalid_quantity', e.message); }
  if (u <= 0n) throw new InventoryError('invalid_quantity', 'Quantity must be more than zero');
  return u;
};
const occurredAtOf = (value, now = new Date()) => {
  if (value === undefined || value === null || value === '') return now;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new InventoryError('invalid_time', 'occurredAt is not a valid time');
  if (d.getTime() > now.getTime() + 5 * 60 * 1000) throw new InventoryError('future_time', 'occurredAt is in the future');
  return d;
};

const audit = (t, ctx, a) =>
  writeAudit(t, { userId: ctx.userId, companyId: ctx.companyId, module: 'inventory', event: a.action, resourceType: a.resourceType, resourceId: a.resourceId, description: a.description, newValues: a.newValues, ipAddress: ctx.ip });

// ─── Loading ────────────────────────────────────────────────────────────────

const loadLot = async ({ q }, ctx, lotId) => {
  const [lot] = await q(
    `SELECT l.id, l.lot_code, l.lot_name, d.plantation_id
       FROM dar_lots l
       LEFT JOIN dar_blocks b ON b.id = l.block_id
       LEFT JOIN dar_districts d ON d.id = b.district_id
      WHERE l.id = :l AND l.company_id = :c`,
    { l: lotId, c: ctx.companyId }
  );
  if (!lot) throw new InventoryError('lot_not_found', 'Lot not found', { status: 404 });
  // Managers and above work across plantations; everyone else only in the plantation they are assigned to.
  if (!['manager', 'super_admin', 'admin'].includes(ctx.role)) {
    if (!ctx.plantationId || String(ctx.plantationId) !== String(lot.plantation_id)) {
      throw new InventoryError('lot_out_of_scope', 'This lot is not in your plantation', { status: 403 });
    }
  }
  return { id: Number(lot.id), code: lot.lot_code, name: lot.lot_name, plantationId: lot.plantation_id };
};

const loadItem = async ({ q }, ctx, itemId) => {
  const [item] = await q('SELECT id, item_name, is_active, tracks_batches, tracks_expiry FROM inventory_items WHERE id = :i AND company_id = :c AND deleted_at IS NULL', { i: itemId, c: ctx.companyId });
  if (!item) throw new InventoryError('item_not_found', 'Item not found', { status: 404 });
  if (!item.is_active) throw new InventoryError('item_inactive', 'This item is not active');
  return { id: item.id, name: item.item_name, tracksBatches: Boolean(item.tracks_batches), tracksExpiry: Boolean(item.tracks_expiry), isActive: true };
};

/** The person this user reports to today (supervisor of a worker, manager of a supervisor), or null. */
const bossOf = async ({ q }, ctx, userId) => {
  const [r] = await q(
    `SELECT reports_to_user_id FROM dar_team_members
      WHERE company_id = :c AND user_id = :u AND effective_from <= CURDATE() AND (effective_to IS NULL OR effective_to >= CURDATE())
      ORDER BY effective_from DESC LIMIT 1`,
    { c: ctx.companyId, u: userId }
  );
  return r ? r.reports_to_user_id : null;
};

/** Managers (and the requester's own manager first) who should hear about a new request. */
const managersFor = async (conn, ctx, userId) => {
  const boss = await bossOf(conn, ctx, userId);
  if (boss) return [boss];
  const rows = await conn.q(
    `SELECT id FROM users WHERE company_id = :c AND deleted_at IS NULL AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.darRole')) = 'manager'`,
    { c: ctx.companyId }
  );
  return rows.map((r) => r.id);
};

// ─── Lot ledger ─────────────────────────────────────────────────────────────

/** Replay lookup: the same user + client_txn_id always returns the original movement. */
const findReplay = async ({ q }, ctx, clientTxnId) => {
  if (!clientTxnId) return null;
  const [m] = await q('SELECT * FROM dar_inv_lot_movements WHERE company_id = :c AND created_by = :u AND client_txn_id = :t', { c: ctx.companyId, u: ctx.userId, t: clientTxnId });
  return m || null;
};

/** Applies one signed delta to a lot's balance and writes the lot ledger row. Returns the new balance (units). */
const applyLotDelta = async ({ q, x }, ctx, m) => {
  // Make sure the slot exists, then lock it. (Plain INSERT .. ON DUPLICATE avoids a gap lock on a missing row.)
  await x('INSERT INTO dar_inv_lot_stock (company_id, lot_id, item_id, quantity, updated_at) VALUES (:c,:l,:i,0,NOW()) ON DUPLICATE KEY UPDATE id = id', { c: ctx.companyId, l: m.lotId, i: m.itemId });
  const [row] = await q('SELECT id, quantity FROM dar_inv_lot_stock WHERE lot_id = :l AND item_id = :i FOR UPDATE', { l: m.lotId, i: m.itemId });
  const before = toUnits(row.quantity);
  const after = before + m.delta;
  if (after < 0n) {
    throw new InventoryError('insufficient_stock', `Only ${fromUnits(before)} left on this lot`, { status: 409, details: [{ onHand: fromUnits(before), requested: fromUnits(-m.delta) }] });
  }
  await x('UPDATE dar_inv_lot_stock SET quantity = :n, updated_at = NOW() WHERE id = :id', { n: fromUnits(after), id: row.id });
  const uuid = crypto.randomUUID();
  const [movementId] = await x(
    `INSERT INTO dar_inv_lot_movements
       (uuid, company_id, lot_id, item_id, movement_type, quantity_delta, balance_after, reason_code, notes, request_id,
        reference_type, reference_id, client_txn_id, occurred_at, created_by, created_at)
     VALUES (:uuid,:c,:l,:i,:type,:d,:bal,:reason,:notes,:req,:rt,:rid,:txn,:at,:by,NOW())`,
    {
      uuid, c: ctx.companyId, l: m.lotId, i: m.itemId, type: m.type, d: fromUnits(m.delta), bal: fromUnits(after),
      reason: m.reasonCode ?? null, notes: m.notes ?? null, req: m.requestId ?? null, rt: m.referenceType ?? null,
      rid: m.referenceId ?? null, txn: m.clientTxnId ?? null, at: m.occurredAt, by: ctx.userId,
    }
  );
  return { movementId, uuid, before, after };
};

const movementView = (m) => ({
  id: m.uuid, lotId: Number(m.lot_id), itemId: m.item_id, type: m.movement_type, quantityDelta: String(m.quantity_delta),
  balanceAfter: String(m.balance_after), reasonCode: m.reason_code, notes: m.notes, occurredAt: m.occurred_at, clientTxnId: m.client_txn_id,
});

const runLotChange = (ctx, input, { group, type, sign, reasonRequired }) =>
  inTransaction(async (conn) => {
    requireRole(ctx, group);
    const replay = await findReplay(conn, ctx, input.clientTxnId);
    if (replay) return { replayed: true, movement: movementView(replay), balance: String(replay.balance_after) };
    const qty = positive(input.quantity);
    const lot = await loadLot(conn, ctx, input.lotId);
    const item = await loadItem(conn, ctx, input.itemId);
    if (reasonRequired === 'return') {
      if (!RETURN_REASONS.includes(input.reasonCode)) throw new InventoryError('invalid_reason', `A return is only for: ${RETURN_REASONS.join(' or ')}`);
    }
    const now = new Date();
    let res;
    try {
      res = await applyLotDelta(conn, ctx, {
        lotId: lot.id, itemId: item.id, delta: sign * qty, type, reasonCode: input.reasonCode, notes: input.notes,
        referenceType: input.referenceType, referenceId: input.referenceId, clientTxnId: input.clientTxnId, occurredAt: occurredAtOf(input.occurredAt, now),
      });
    } catch (e) {
      if (isDuplicate(e)) throw new InventoryError('duplicate_request', 'This was already recorded', { status: 409 });
      throw e;
    }
    await audit(conn.t, ctx, {
      action: `inventory_lot_${type}`, resourceType: 'dar_inv_lot_movement', resourceId: res.movementId,
      description: `${type} ${fromUnits(qty)} of ${item.name} on lot ${lot.code}`,
      newValues: { lotId: lot.id, itemId: item.id, delta: fromUnits(sign * qty), balanceAfter: fromUnits(res.after), reasonCode: input.reasonCode || null },
    });
    if (sign < 0n) await maybeAlertLow(conn, ctx, lot, item, res.before, res.after);
    const [m] = await conn.q('SELECT * FROM dar_inv_lot_movements WHERE id = :id', { id: res.movementId });
    return { replayed: false, movement: movementView(m), balance: fromUnits(res.after) };
  });

/** Tells the boss when a lot's balance falls from above the alert level to at-or-below it. */
const maybeAlertLow = async (conn, ctx, lot, item, before, after) => {
  const level = toUnits(LOW_STOCK_LEVEL);
  if (!(before > level && after <= level)) return;
  const boss = await bossOf(conn, ctx, ctx.userId);
  const targets = new Set();
  if (boss) targets.add(boss);
  if (ctx.role === 'supervisor' || !boss) for (const m of await managersFor(conn, ctx, ctx.userId)) targets.add(m);
  targets.delete(ctx.userId);
  for (const userId of targets) {
    await writeNotification(conn.t, {
      userId, companyId: ctx.companyId, type: 'warning', module: 'inventory', resourceId: lot.id,
      title: 'Low stock',
      message: `${item.name} on lot ${lot.code} is down to ${plain(fromUnits(after))}.`,
      metadata: { event: 'lot_stock_low', lotId: lot.id, itemId: item.id, balance: fromUnits(after) },
    });
  }
};

/** A field worker (or anyone on the lot) records stock used. */
const useStock = (ctx, input) => runLotChange(ctx, input, { group: 'use', type: 'usage', sign: -1n });
/** Stock that arrived at the lot outside a request. */
const receiveStock = (ctx, input) => runLotChange(ctx, input, { group: 'stock', type: 'receipt', sign: 1n });
/** Defective or expired stock taken off the lot. */
const returnStock = (ctx, input) => runLotChange(ctx, input, { group: 'stock', type: 'return', sign: -1n, reasonRequired: 'return' });

// ─── Requests ───────────────────────────────────────────────────────────────

const requestView = (r) => ({
  id: Number(r.id), uuid: r.uuid, lotId: Number(r.lot_id), lotCode: r.lot_code, itemId: r.item_id, itemName: r.item_name,
  requestedQuantity: String(r.requested_quantity), approvedQuantity: r.approved_quantity === null ? null : String(r.approved_quantity),
  status: r.status, requestNote: r.request_note, decisionNote: r.decision_note, sourceWarehouseId: r.source_warehouse_id,
  requestedBy: r.requested_by, requestedByName: r.requested_by_name, decidedBy: r.decided_by, decidedAt: r.decided_at, createdAt: r.created_at,
});

const REQUEST_SELECT = `
  SELECT r.*, l.lot_code, i.item_name, CONCAT_WS(' ', u.first_name, u.last_name) AS requested_by_name
    FROM dar_inv_stock_requests r
    JOIN dar_lots l ON l.id = r.lot_id
    JOIN inventory_items i ON i.id = r.item_id
    LEFT JOIN users u ON u.id = r.requested_by`;

const createRequest = (ctx, input) =>
  inTransaction(async (conn) => {
    requireRole(ctx, 'stock');
    if (input.clientTxnId) {
      const [prev] = await conn.q(`${REQUEST_SELECT} WHERE r.company_id = :c AND r.requested_by = :u AND r.client_txn_id = :t`, { c: ctx.companyId, u: ctx.userId, t: input.clientTxnId });
      if (prev) return { replayed: true, request: requestView(prev) };
    }
    const qty = positive(input.quantity);
    const lot = await loadLot(conn, ctx, input.lotId);
    const item = await loadItem(conn, ctx, input.itemId);
    const uuid = crypto.randomUUID();
    let id;
    try {
      [id] = await conn.x(
        `INSERT INTO dar_inv_stock_requests (uuid, company_id, lot_id, item_id, requested_quantity, status, request_note, requested_by, client_txn_id, created_at, updated_at)
         VALUES (:uuid,:c,:l,:i,:q,'pending',:n,:u,:t,NOW(),NOW())`,
        { uuid, c: ctx.companyId, l: lot.id, i: item.id, q: fromUnits(qty), n: input.note || null, u: ctx.userId, t: input.clientTxnId || null }
      );
    } catch (e) {
      if (isDuplicate(e)) throw new InventoryError('duplicate_request', 'This request was already sent', { status: 409 });
      throw e;
    }
    await audit(conn.t, ctx, { action: 'inventory_stock_request', resourceType: 'dar_inv_stock_request', resourceId: id, description: `Requested ${fromUnits(qty)} of ${item.name} for lot ${lot.code}`, newValues: { lotId: lot.id, itemId: item.id, quantity: fromUnits(qty) } });
    for (const userId of await managersFor(conn, ctx, ctx.userId)) {
      if (userId === ctx.userId) continue;
      await writeNotification(conn.t, {
        userId, companyId: ctx.companyId, type: 'approval', module: 'inventory', resourceId: id,
        title: 'Stock request', message: `${plain(fromUnits(qty))} of ${item.name} requested for lot ${lot.code}.`,
        metadata: { event: 'stock_request_created', requestId: id, lotId: lot.id, itemId: item.id },
      });
    }
    const [r] = await conn.q(`${REQUEST_SELECT} WHERE r.id = :id`, { id });
    return { replayed: false, request: requestView(r) };
  });

/**
 * Manager decision. `approvedQuantity` (≤ requested) of 0 or decision 'reject' rejects; less than requested is a
 * partial approval and gets a note (the manager's own, or "You asked for 10, only 4 available" when left empty).
 */
const decideRequest = (ctx, input) =>
  inTransaction(async (conn) => {
    requireRole(ctx, 'decide');
    const [r] = await conn.q('SELECT * FROM dar_inv_stock_requests WHERE id = :id AND company_id = :c FOR UPDATE', { id: input.id, c: ctx.companyId });
    if (!r) throw new InventoryError('request_not_found', 'Request not found', { status: 404 });
    if (r.status !== 'pending') throw new InventoryError('not_pending', `This request is already ${r.status}`, { status: 409 });
    const requested = toUnits(r.requested_quantity);
    const item = await loadItem(conn, ctx, r.item_id);
    const lot = await loadLot(conn, ctx, Number(r.lot_id));

    let approved = 0n;
    let source = null;
    let status = 'rejected';
    let note = hasText(input.note) ? input.note.trim() : null;

    if (input.decision === 'approve') {
      source = input.sourceWarehouseId;
      if (!source) throw new InventoryError('warehouse_required', 'Choose the store the stock comes from');
      const [w] = await conn.q('SELECT id, is_active FROM warehouses WHERE id = :w AND company_id = :c AND deleted_at IS NULL', { w: source, c: ctx.companyId });
      if (!w || !w.is_active) throw new InventoryError('warehouse_not_found', 'Store not found', { status: 404 });
      approved = input.approvedQuantity === undefined || input.approvedQuantity === null ? requested : positive(input.approvedQuantity);
      if (approved > requested) throw new InventoryError('over_requested', 'You cannot approve more than was asked for');

      const rows = await lockStock(conn, { companyId: ctx.companyId, itemId: item.id, warehouseId: source });
      const today = todayIn();
      const batches = rules.fefoCandidates(await batchView(conn, rows), today);
      const nonBatchSlot = rows.find((s) => s.batch_id === null && s.status === 'available');
      const available = item.tracksBatches ? batches.reduce((a, b) => a + b.available, 0n) : (nonBatchSlot ? nonBatchSlot.units : 0n);
      if (available < approved) {
        throw new InventoryError('insufficient_stock', `Only ${fromUnits(available)} available in that store`, { status: 409, details: [{ onHand: fromUnits(available), requested: fromUnits(approved) }] });
      }
      // Take it out of the store (earliest expiry first) …
      let left = approved;
      const takes = item.tracksBatches ? batches.map((b) => ({ batchId: b.id, avail: b.available })) : [{ batchId: null, avail: available }];
      for (const tk of takes) {
        if (left <= 0n) break;
        const take = tk.avail < left ? tk.avail : left;
        if (take <= 0n) continue;
        await applyDelta(conn, rows, {
          companyId: ctx.companyId, itemId: item.id, warehouseId: source, batchId: tk.batchId, status: 'available', delta: -take, type: 'transfer_out',
          referenceType: 'lot_request', referenceId: String(r.id), occurredAt: new Date(), userId: ctx.userId,
          notes: `To lot ${lot.code}`,
        });
        left -= take;
      }
      // … and put it on the lot.
      await applyLotDelta(conn, ctx, {
        lotId: lot.id, itemId: item.id, delta: approved, type: 'allocation', requestId: Number(r.id), referenceType: 'lot_request',
        referenceId: String(r.id), occurredAt: new Date(), notes: note,
      });
      status = approved === requested ? 'approved' : 'partial';
      if (status === 'partial' && !note) note = `You asked for ${plain(fromUnits(requested))}, only ${plain(fromUnits(approved))} available.`;
    } else if (input.decision !== 'reject') {
      throw new InventoryError('invalid_decision', 'Decision must be approve or reject');
    } else if (!note) {
      throw new InventoryError('note_required', 'Tell them why it was rejected');
    }

    await conn.x(
      'UPDATE dar_inv_stock_requests SET status = :s, approved_quantity = :a, decision_note = :n, source_warehouse_id = :w, decided_by = :u, decided_at = NOW(), updated_at = NOW() WHERE id = :id',
      { s: status, a: fromUnits(approved), n: note, w: source, u: ctx.userId, id: r.id }
    );
    await audit(conn.t, ctx, {
      action: status === 'rejected' ? 'inventory_stock_request_reject' : 'inventory_stock_request_approve', resourceType: 'dar_inv_stock_request', resourceId: r.id,
      description: `${status} ${fromUnits(approved)} of ${fromUnits(requested)} ${item.name} for lot ${lot.code}`, newValues: { status, approved: fromUnits(approved), warehouseId: source },
    });
    const words = status === 'rejected' ? 'was rejected' : status === 'partial' ? `was approved in part (${plain(fromUnits(approved))} of ${plain(fromUnits(requested))})` : 'was approved';
    await writeNotification(conn.t, {
      userId: r.requested_by, companyId: ctx.companyId, type: status === 'rejected' ? 'error' : 'success', module: 'inventory', resourceId: r.id,
      title: 'Stock request', message: `Your request for ${item.name} on lot ${lot.code} ${words}.${note ? ` ${note}` : ''}`,
      metadata: { event: 'stock_request_decided', requestId: Number(r.id), status },
    });
    const [out] = await conn.q(`${REQUEST_SELECT} WHERE r.id = :id`, { id: r.id });
    return { request: requestView(out) };
  });

// ─── Reads ──────────────────────────────────────────────────────────────────

const listBalances = async (ctx, { lotId }) => {
  const { sequelize } = require('./db');
  const sel = (sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });
  const conn = { q: sel };
  if (lotId) await loadLot(conn, ctx, Number(lotId));
  const rows = await sel(
    `SELECT s.lot_id, l.lot_code, s.item_id, i.item_name, s.quantity
       FROM dar_inv_lot_stock s JOIN dar_lots l ON l.id = s.lot_id JOIN inventory_items i ON i.id = s.item_id
       LEFT JOIN dar_blocks b ON b.id = l.block_id LEFT JOIN dar_districts d ON d.id = b.district_id
      WHERE s.company_id = :c ${lotId ? 'AND s.lot_id = :l' : ''}
        ${['manager', 'super_admin', 'admin'].includes(ctx.role) ? '' : 'AND d.plantation_id = :p'}
      ORDER BY l.lot_code, i.item_name`,
    { c: ctx.companyId, l: lotId ? Number(lotId) : null, p: ctx.plantationId || null }
  );
  const level = toUnits(LOW_STOCK_LEVEL);
  return rows.map((r) => ({ lotId: Number(r.lot_id), lotCode: r.lot_code, itemId: r.item_id, itemName: r.item_name, quantity: String(r.quantity), low: toUnits(r.quantity) <= level }));
};

const listRequests = async (ctx, { status, mine } = {}) => {
  const { sequelize } = require('./db');
  const sel = (sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });
  const where = ['r.company_id = :c'];
  const rep = { c: ctx.companyId, u: ctx.userId };
  if (!ROLES.decide.includes(ctx.role) || mine) { where.push('r.requested_by = :u'); }
  if (status) { where.push('r.status = :s'); rep.s = status; }
  const rows = await sel(`${REQUEST_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT 200`, rep);
  return rows.map(requestView);
};

/** Active items a lot can hold (an item picker for people who do not have the general inventory:read permission). */
const listItems = async (ctx) => {
  const { sequelize } = require('./db');
  const rows = await sequelize.query('SELECT id, sku, item_name FROM inventory_items WHERE company_id = :c AND is_active = 1 AND deleted_at IS NULL ORDER BY item_name LIMIT 500', { replacements: { c: ctx.companyId }, type: sequelize.QueryTypes.SELECT });
  return rows.map((r) => ({ id: r.id, sku: r.sku, name: r.item_name }));
};

/** The lots this user may work with: their own plantation's, or all for a manager and above. */
const listLots = async (ctx) => {
  const { sequelize } = require('./db');
  const wide = ['manager', 'super_admin', 'admin'].includes(ctx.role);
  const rows = await sequelize.query(
    `SELECT l.id, l.lot_code, l.lot_name FROM dar_lots l
       LEFT JOIN dar_blocks b ON b.id = l.block_id LEFT JOIN dar_districts d ON d.id = b.district_id
      WHERE l.company_id = :c ${wide ? '' : 'AND d.plantation_id = :p'} ORDER BY l.lot_code LIMIT 500`,
    { replacements: { c: ctx.companyId, p: ctx.plantationId || null }, type: sequelize.QueryTypes.SELECT }
  );
  return rows.map((r) => ({ id: Number(r.id), code: r.lot_code, name: r.lot_name }));
};

module.exports = { listLots, listItems, LOW_STOCK_LEVEL, RETURN_REASONS, useStock, receiveStock, returnStock, createRequest, decideRequest, listBalances, listRequests };
