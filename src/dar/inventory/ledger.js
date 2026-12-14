/**
 * The ONLY code that changes stock. Every stock change is a locked UPDATE of one `dar_inv_stock`
 * row plus one INSERT into `dar_inv_movements`, in the caller's transaction, so a balance can never
 * move without a ledger row and vice versa. `quantity >= 0` is also enforced by a CHECK constraint
 * in the database as a last line of defence.
 */
const crypto = require('crypto');
const { toUnits, fromUnits } = require('./quantity');
const { InventoryError } = require('./errors');

/** Locks and returns every stock row of one item in one warehouse, in a fixed order (no deadlocks between orderings). */
const lockStock = async ({ q }, { companyId, itemId, warehouseId }) => {
  const rows = await q(
    'SELECT id, batch_id, status, quantity FROM dar_inv_stock WHERE company_id = :c AND item_id = :i AND warehouse_id = :w ORDER BY id FOR UPDATE',
    { c: companyId, i: itemId, w: warehouseId }
  );
  return rows.map((r) => ({ ...r, units: toUnits(r.quantity) }));
};

const slotOf = (rows, batchId, status) =>
  rows.find((r) => (r.batch_id === null ? null : Number(r.batch_id)) === (batchId ?? null) && r.status === status) || null;

/** Available stock per batch, from locked rows (for FEFO and expiry checks). */
const batchView = async ({ q }, rows) => {
  const ids = [...new Set(rows.filter((r) => r.batch_id !== null).map((r) => Number(r.batch_id)))];
  const info = ids.length ? await q('SELECT id, batch_number, expiry_date FROM dar_inv_batches WHERE id IN (:ids)', { ids }) : [];
  const byId = new Map(info.map((b) => [Number(b.id), b]));
  const out = new Map();
  for (const r of rows) {
    if (r.batch_id === null) continue;
    const id = Number(r.batch_id);
    const b = byId.get(id);
    const cur = out.get(id) || { id, batchNumber: b ? b.batch_number : null, expiryDate: b && b.expiry_date ? String(b.expiry_date).slice(0, 10) : null, available: 0n, quarantined: 0n };
    if (r.status === 'available') cur.available += r.units;
    else cur.quarantined += r.units;
    out.set(id, cur);
  }
  return [...out.values()];
};

/**
 * Applies one signed delta and writes the ledger row. `rows` is the locked set for the item and
 * warehouse and is updated in place so several lines of one document see each other.
 * Returns { movementId, balanceAfter }.
 */
const applyDelta = async ({ x, q }, rows, m) => {
  const slot = slotOf(rows, m.batchId, m.status);
  const before = slot ? slot.units : 0n;
  const after = before + m.delta;
  if (after < 0n) throw new InventoryError('insufficient_stock', 'Not enough stock', { status: 409 });

  if (slot) {
    await x('UPDATE dar_inv_stock SET quantity = :n, updated_at = NOW() WHERE id = :id', { n: fromUnits(after), id: slot.id });
    slot.units = after;
    slot.quantity = fromUnits(after);
  } else {
    const [res] = await x(
      'INSERT INTO dar_inv_stock (company_id, item_id, warehouse_id, batch_id, status, quantity, updated_at) VALUES (:c,:i,:w,:b,:s,:n,NOW())',
      { c: m.companyId, i: m.itemId, w: m.warehouseId, b: m.batchId ?? null, s: m.status, n: fromUnits(after) }
    );
    rows.push({ id: res, batch_id: m.batchId ?? null, status: m.status, quantity: fromUnits(after), units: after });
  }

  const uuid = crypto.randomUUID();
  const [movementId] = await x(
    `INSERT INTO dar_inv_movements
       (uuid, company_id, item_id, warehouse_id, batch_id, status, movement_type, quantity_delta, balance_after,
        reason_code, fefo_deviation, fefo_reason, notes, reference_type, reference_id, transfer_id, adjustment_id,
        client_txn_id, occurred_at, created_by, created_at)
     VALUES (:uuid,:c,:i,:w,:b,:s,:type,:d,:bal,:reason,:fd,:fr,:notes,:rt,:rid,:tid,:aid,:txn,:at,:by,NOW())`,
    {
      uuid, c: m.companyId, i: m.itemId, w: m.warehouseId, b: m.batchId ?? null, s: m.status, type: m.type,
      d: fromUnits(m.delta), bal: fromUnits(after), reason: m.reasonCode ?? null, fd: m.fefoDeviation ? 1 : 0,
      fr: m.fefoReason ?? null, notes: m.notes ?? null, rt: m.referenceType ?? null, rid: m.referenceId ?? null,
      tid: m.transferId ?? null, aid: m.adjustmentId ?? null, txn: m.clientTxnId ?? null, at: m.occurredAt, by: m.userId,
    }
  );
  return { movementId, uuid, balanceAfter: after };
};

module.exports = { lockStock, slotOf, batchView, applyDelta };
