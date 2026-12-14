/** HTTP layer for lot stock and stock requests (see lotStock.js for the rules and who may do what). */
const { ok, httpError } = require('../helpers');
const { InventoryError } = require('./errors');
const { isLockTimeout } = require('./db');
const { check, schemas } = require('./validation');
const svc = require('./lotStock');

const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const toWire = (v) => {
  if (Array.isArray(v)) return v.map(toWire);
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).map(([k, val]) => [snake(k), toWire(val)]));
  return v;
};

const ctxOf = (req) => ({
  companyId: req.companyId, userId: req.userId, role: req.darRole, ip: req.ip,
  plantationId: (req.user && req.user.metadata && req.user.metadata.assignedPlantationId) || null,
});

const body = (schema, req) => {
  const { value, errors } = check(schema, req.body);
  if (errors.length) throw httpError(422, 'Validation failed', errors);
  return value;
};

const guard = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof InventoryError) return next(httpError(e.statusCode, e.message, e.errors, e.code));
    if (isLockTimeout(e)) return next(Object.assign(httpError(503, 'The stock is busy, please try again', null, 'inventory_busy'), { retryAfter: 2 }));
    return next(e);
  }
};

const change = (fn, done) => guard(async (req, res) => {
  const b = body(schemas.lotChange, req);
  const r = await fn(ctxOf(req), {
    lotId: b.lot_id, itemId: b.item_id, quantity: b.quantity, reasonCode: b.reason_code || undefined, notes: b.notes || undefined,
    referenceType: b.reference_type || undefined, referenceId: b.reference_id || undefined, occurredAt: b.occurred_at, clientTxnId: b.client_txn_id,
  });
  return ok(res, toWire({ ...r.movement, balance: r.balance }), r.replayed ? 'Already recorded' : done, r.replayed ? 200 : 201);
});

const useStock = change(svc.useStock, 'Stock used recorded');
const receiveStock = change(svc.receiveStock, 'Stock received');
const returnStock = change(svc.returnStock, 'Stock returned');

const listBalances = guard(async (req, res) => ok(res, toWire(await svc.listBalances(ctxOf(req), { lotId: req.query.lot_id })), 'OK'));

const createRequest = guard(async (req, res) => {
  const b = body(schemas.stockRequest, req);
  const r = await svc.createRequest(ctxOf(req), { lotId: b.lot_id, itemId: b.item_id, quantity: b.quantity, note: b.note || undefined, clientTxnId: b.client_txn_id });
  return ok(res, toWire(r.request), r.replayed ? 'Already requested' : 'Request sent', r.replayed ? 200 : 201);
});

const listRequests = guard(async (req, res) =>
  ok(res, toWire(await svc.listRequests(ctxOf(req), { status: req.query.status, mine: req.query.mine === 'true' })), 'OK'));

const decideRequest = guard(async (req, res) => {
  const b = body(schemas.requestDecision, req);
  const r = await svc.decideRequest(ctxOf(req), {
    id: Number(req.params.id), decision: b.decision, approvedQuantity: b.approved_quantity, sourceWarehouseId: b.source_warehouse_id, note: b.note || undefined,
  });
  return ok(res, toWire(r.request), 'Decision saved');
});

const listItems = guard(async (req, res) => ok(res, toWire(await svc.listItems(ctxOf(req))), 'OK'));

const listLots = guard(async (req, res) => ok(res, toWire(await svc.listLots(ctxOf(req))), 'OK'));

module.exports = { listLots, listItems, useStock, receiveStock, returnStock, listBalances, createRequest, listRequests, decideRequest };
