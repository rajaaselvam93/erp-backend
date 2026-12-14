/**
 * Fixtures for the inventory and attendance database integration tests. Plain SQL (not the models under test),
 * every row tagged so cleanup() removes exactly what a run created. NOT YET EXECUTED against any database.
 */
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const env = require('./env');

const TAG = 'dbt';
const DOMAIN = 'dbtest.example';
const uuid = () => crypto.randomUUID();
let pool;
const ctx = {};

const db = () => {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT, 10) || 3306,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: env.db,
      dateStrings: true,
      connectionLimit: 20,
    });
  }
  return pool;
};
const q = async (sql, p) => (await db().query(sql, p))[0];

/** The suites need all four migrations. Say so plainly if they are not there. */
async function assertMigrated() {
  const need = ['dar_inv_stock', 'dar_inv_movements', 'dar_inv_adjustments', 'dar_inv_transfers', 'dar_attendance', 'dar_team_members', 'dar_work_reports', 'dar_missed_checkout_requests'];
  const have = (await q('SELECT table_name t FROM information_schema.tables WHERE table_schema = DATABASE()')).map((r) => r.t);
  const missing = need.filter((t) => !have.includes(t));
  if (missing.length) throw new Error(`Apply the inventory and attendance migrations to ${env.db} first (missing: ${missing.join(', ')})`);
}

async function baseContext() {
  const [anchor] = await q('SELECT company_id FROM users WHERE company_id IS NOT NULL AND email NOT LIKE ? ORDER BY created_at LIMIT 1', [`%@${DOMAIN}`]);
  if (!anchor) throw new Error('No company found in the rehearsal database');
  ctx.companyId = anchor.company_id;
  const [role] = await q("SELECT id FROM roles WHERE slug = 'employee'");
  ctx.roleId = role.id;
  // A second company to prove isolation. A company row is the only thing needed.
  ctx.otherCompanyId = uuid();
  await q('INSERT INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, NOW(), NOW())', [ctx.otherCompanyId, `${TAG} other company`, `${TAG}-other-${ctx.otherCompanyId.slice(0, 6)}`]);
  return ctx;
}

async function makeUser(name, { companyId = ctx.companyId, metadata = {} } = {}) {
  const id = uuid();
  const email = `${TAG}.${name}.${id.slice(0, 8)}@${DOMAIN}`;
  await q(
    `INSERT INTO users (id, first_name, last_name, email, password, company_id, role_id, status, metadata, created_at, updated_at)
     VALUES (?, 'Dbt', ?, ?, 'not-a-real-hash', ?, ?, 'active', ?, NOW(), NOW())`,
    [id, name, email, companyId, ctx.roleId, JSON.stringify(metadata)]
  );
  return { id, email };
}

async function makeWarehouse(name, { companyId = ctx.companyId } = {}) {
  const id = uuid();
  await q(
    "INSERT INTO warehouses (id, company_id, warehouse_code, warehouse_name, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, NOW(), NOW())",
    [id, companyId, `${TAG}-${id.slice(0, 6)}`, `${TAG} ${name}`]
  );
  return id;
}

async function makeItem(name, { tracksBatches = false, tracksExpiry = false, companyId = ctx.companyId } = {}) {
  const id = uuid();
  await q(
    "INSERT INTO inventory_items (id, company_id, sku, item_name, tracks_batches, tracks_expiry, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NOW(), NOW())",
    [id, companyId, `${TAG}-${id.slice(0, 8)}`, `${TAG} ${name}`, tracksBatches ? 1 : 0, tracksExpiry ? 1 : 0]
  );
  return { id, sku: `${TAG}-${id.slice(0, 8)}` };
}

/** Plantation → district → block → lot, all tagged. Returns { plantationId, lotId }. */
async function makeLot(name, { plantationId } = {}) {
  const ins = async (sql, p) => (await db().query(sql, p))[0].insertId;
  const plantation = plantationId || await ins('INSERT INTO dar_plantations (uuid, company_id, plantation_code, plantation_name, is_active, created_at, updated_at) VALUES (?,?,?,?,1,NOW(),NOW())', [uuid(), ctx.companyId, `${TAG}-p-${uuid().slice(0, 6)}`, `${TAG} plantation ${name}`]);
  const code = `${TAG}-${uuid().slice(0, 6)}`;
  const district = await ins('INSERT INTO dar_districts (uuid, company_id, plantation_id, district_code, district_name, is_active, created_at, updated_at) VALUES (?,?,?,?,?,1,NOW(),NOW())', [uuid(), ctx.companyId, plantation, code, `${TAG} district`]);
  const block = await ins('INSERT INTO dar_blocks (uuid, company_id, district_id, block_code, block_name, is_active, created_at, updated_at) VALUES (?,?,?,?,?,1,NOW(),NOW())', [uuid(), ctx.companyId, district, code, `${TAG} block`]);
  const lot = await ins("INSERT INTO dar_lots (uuid, company_id, block_id, lot_code, lot_name, total_area_hectares, status, version, created_at, updated_at) VALUES (?,?,?,?,?,1.00,'active',1,NOW(),NOW())", [uuid(), ctx.companyId, block, code, `${TAG} lot ${name}`]);
  return { plantationId: plantation, lotId: lot };
}

const callerCtx = (user, extra = {}) => ({ companyId: ctx.companyId, userId: user.id, permissions: [], ip: '127.0.0.1', ...extra });

/** What the ledger says vs what the balance says, for one item and warehouse. */
async function ledgerVsBalance(itemId, warehouseId) {
  const [bal] = await q("SELECT COALESCE(SUM(quantity), 0) AS n FROM dar_inv_stock WHERE item_id = ? AND warehouse_id = ?", [itemId, warehouseId]);
  const [led] = await q("SELECT COALESCE(SUM(quantity_delta), 0) AS n FROM dar_inv_movements WHERE item_id = ? AND warehouse_id = ?", [itemId, warehouseId]);
  return { balance: String(bal.n), ledger: String(led.n) };
}

async function cleanup() {
  const items = (await q('SELECT id FROM inventory_items WHERE sku LIKE ?', [`${TAG}-%`])).map((r) => r.id);
  const whs = (await q('SELECT id FROM warehouses WHERE warehouse_code LIKE ?', [`${TAG}-%`])).map((r) => r.id);
  const users = (await q('SELECT id FROM users WHERE email LIKE ?', [`%@${DOMAIN}`])).map((r) => r.id);
  const lots = (await q('SELECT id FROM dar_lots WHERE lot_code LIKE ?', [`${TAG}-%`])).map((r) => r.id);
  if (lots.length) {
    await q('DELETE FROM dar_inv_lot_movements WHERE lot_id IN (?)', [lots]);
    await q('DELETE FROM dar_inv_stock_requests WHERE lot_id IN (?)', [lots]);
    await q('DELETE FROM dar_inv_lot_stock WHERE lot_id IN (?)', [lots]);
  }
  if (items.length) {
    await q('DELETE FROM dar_inv_alert_rules WHERE item_id IN (?)', [items]);
    const tr = (await q('SELECT DISTINCT transfer_id FROM dar_inv_transfer_lines WHERE item_id IN (?)', [items])).map((r) => r.transfer_id);
    if (tr.length) {
      await q('DELETE FROM dar_inv_movements WHERE transfer_id IN (?)', [tr]);
      await q('DELETE FROM dar_inv_transfer_lines WHERE transfer_id IN (?)', [tr]);
      await q('DELETE FROM dar_inv_transfers WHERE id IN (?)', [tr]);
    }
    const adj = (await q('SELECT id FROM dar_inv_adjustments WHERE item_id IN (?)', [items])).map((r) => r.id);
    if (adj.length) {
      await q('DELETE FROM dar_inv_movements WHERE adjustment_id IN (?)', [adj]);
      await q('DELETE FROM dar_inv_adjustment_decisions WHERE adjustment_id IN (?)', [adj]);
      await q('DELETE FROM dar_inv_adjustments WHERE id IN (?)', [adj]);
    }
    await q('DELETE FROM dar_inv_movements WHERE item_id IN (?)', [items]);
    await q('DELETE FROM dar_inv_stock WHERE item_id IN (?)', [items]);
    await q('DELETE FROM dar_inv_batches WHERE item_id IN (?)', [items]);
    await q('DELETE FROM inventory_items WHERE id IN (?)', [items]);
  }
  if (whs.length) await q('DELETE FROM warehouses WHERE id IN (?)', [whs]);
  if (users.length) {
    const att = (await q('SELECT id FROM dar_attendance WHERE user_id IN (?)', [users])).map((r) => r.id);
    if (att.length) await q('DELETE FROM dar_missed_checkout_requests WHERE attendance_id IN (?)', [att]);
    await q('DELETE FROM dar_work_reports WHERE user_id IN (?)', [users]);
    await q('DELETE FROM dar_attendance WHERE user_id IN (?)', [users]);
    await q('DELETE FROM dar_team_members WHERE user_id IN (?) OR reports_to_user_id IN (?)', [users, users]);
    await q('DELETE FROM notifications WHERE user_id IN (?)', [users]);
    await q('DELETE FROM audit_logs WHERE user_id IN (?)', [users]);
    await q('DELETE FROM users WHERE id IN (?)', [users]);
  }
  if (lots.length) {
    await q('DELETE FROM dar_lots WHERE id IN (?)', [lots]);
    await q('DELETE FROM dar_blocks WHERE block_code LIKE ?', [`${TAG}-%`]);
    await q('DELETE FROM dar_districts WHERE district_code LIKE ?', [`${TAG}-%`]);
  }
  await q("DELETE FROM dar_plantations WHERE plantation_code LIKE ?", [`${TAG}-%`]);
  await q('DELETE FROM companies WHERE slug LIKE ?', [`${TAG}-other-%`]);
}

async function close() {
  if (pool) await pool.end();
  try { await require('../../src/models').sequelize.close(); } catch { /* not loaded */ }
}

module.exports = { env, TAG, DOMAIN, ctx, uuid, q, db, assertMigrated, baseContext, makeUser, makeWarehouse, makeItem, makeLot, callerCtx, ledgerVsBalance, cleanup, close };
