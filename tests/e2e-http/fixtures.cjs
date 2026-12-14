/**
 * Tagged fixtures for the HTTP and device end-to-end runs. REHEARSAL DATABASE ONLY.
 *
 *   node tests/e2e-http/fixtures.cjs setup  <credentials-out.json>   create the tagged records
 *   node tests/e2e-http/fixtures.cjs report                          count every tagged record (read-only)
 *   node tests/e2e-http/fixtures.cjs teardown                        remove exactly the tagged records
 *
 * Everything is identified by the tag `e2edev` (emails end in @e2edev.example; codes and skus start with e2edev-).
 * The test plantation uses a FAKE point in the middle of the Atlantic (1.0, -30.0). It is not a real site.
 * Passwords are random, written only to the credentials file the caller names (never to source or logs).
 * The temporary AUTH-13 user is never touched.
 */
const BE = 'D:/foss_backend/erp-backend';
require(BE + '/node_modules/dotenv').config({ path: BE + '/.env' });
const mysql = require(BE + '/node_modules/mysql2/promise');
const bcrypt = require(BE + '/node_modules/bcryptjs');
const crypto = require('crypto');
const fs = require('fs');

const DB = 'evvo_erp_rehearsal';
const TAG = 'e2edev';
const DOMAIN = 'foss.test'; // reserved test TLD: no real mailbox can exist here; teardown removes only this domain
const PASSWORD = 'Demo@1234'; // simple on purpose: these users only exist in the rehearsal DB for the duration of a test run
const NAMES = { manager: ['Anitha', 'Raj'], supervisor: ['Meena', 'Devi'], worker: ['Arun', 'Kumar'], worker2: ['Bala', 'Murugan'], worker3: ['Chitra', 'Selvam'], devworker: ['Dinesh', 'Kumar'], devworker2: ['Esther', 'Rani'], noplot: ['Farook', 'Ali'], stranger: ['Gopal', 'Nair'], admin: ['Hari', 'Prasad'], stocker: ['Ravi', 'Shankar'], stocker2: ['Sathya', 'Priya'], viewer: ['Tamil', 'Selvi'] };
const WH_NAMES = { 'wh-a': 'Main Store', 'wh-b': 'Field Store' };
const ITEM_NAMES = { plain: 'Urea Fertiliser', batch: 'Pesticide Spray' };
const FAKE_CENTRE = { lat: 1.0, lng: -30.0 };

const connect = async () => {
  const c = await mysql.createConnection({ host: process.env.DB_HOST || 'localhost', port: +(process.env.DB_PORT || 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: DB, dateStrings: true });
  const [[{ d }]] = await c.query('select database() d');
  if (d !== DB) throw new Error(`refusing: connected to ${d}`);
  return c;
};

const tagged = async (c) => {
  const users = (await c.query('select id from users where email like ?', [`%@${DOMAIN}`]))[0].map((r) => r.id);
  const items = (await c.query('select id from inventory_items where sku like ?', [`${TAG}-%`]))[0].map((r) => r.id);
  const whs = (await c.query('select id from warehouses where warehouse_code like ?', [`${TAG}-%`]))[0].map((r) => r.id);
  const plants = (await c.query('select id from dar_plantations where plantation_code like ?', [`${TAG}-%`]))[0].map((r) => r.id);
  const lots = (await c.query('select l.id from dar_lots l join dar_blocks b on b.id = l.block_id where b.block_code like ?', [`${TAG}-%`]))[0].map((r) => r.id);
  return { users, items, whs, plants, lots };
};

const IN = (a) => (a.length ? a : ['__none__']);

const counts = async (c) => {
  const t = await tagged(c);
  const one = async (sql, p) => (await c.query(sql, p))[0][0].n;
  return {
    activities_on_lots: await one('select count(*) n from dar_activities where lot_id in (?)', [IN(t.lots)]),
    lots: t.lots.length, lot_stock: await one('select count(*) n from dar_inv_lot_stock where lot_id in (?)', [IN(t.lots)]),
    lot_movements: await one('select count(*) n from dar_inv_lot_movements where lot_id in (?)', [IN(t.lots)]),
    stock_requests: await one('select count(*) n from dar_inv_stock_requests where lot_id in (?)', [IN(t.lots)]),
    users: t.users.length, plantations: t.plants.length, items: t.items.length, warehouses: t.whs.length,
    team_members: await one('select count(*) n from dar_team_members where user_id in (?) or reports_to_user_id in (?)', [IN(t.users), IN(t.users)]),
    attendance: await one('select count(*) n from dar_attendance where user_id in (?)', [IN(t.users)]),
    work_reports: await one('select count(*) n from dar_work_reports where user_id in (?)', [IN(t.users)]),
    missed_checkout_requests: await one('select count(*) n from dar_missed_checkout_requests where user_id in (?)', [IN(t.users)]),
    inv_movements: await one('select count(*) n from dar_inv_movements where item_id in (?)', [IN(t.items)]),
    inv_stock: await one('select count(*) n from dar_inv_stock where item_id in (?)', [IN(t.items)]),
    inv_batches: await one('select count(*) n from dar_inv_batches where item_id in (?)', [IN(t.items)]),
    inv_adjustments: await one('select count(*) n from dar_inv_adjustments where item_id in (?)', [IN(t.items)]),
    inv_transfer_lines: await one('select count(*) n from dar_inv_transfer_lines where item_id in (?)', [IN(t.items)]),
    notifications: await one('select count(*) n from notifications where user_id in (?)', [IN(t.users)]),
    audit_logs: await one('select count(*) n from audit_logs where user_id in (?)', [IN(t.users)]),
    refresh_tokens: await one('select count(*) n from refresh_tokens where user_id in (?)', [IN(t.users)]),
  };
};

const setup = async (credsOut) => {
  const c = await connect();
  if ((await tagged(c)).users.length) throw new Error('tagged records already exist: run teardown first');
  const [[anchor]] = await c.query('select company_id from users where company_id is not null and email not like ? order by created_at limit 1', [`%@${DOMAIN}`]);
  const [[role]] = await c.query("select id from roles where slug = 'employee'");
  const plantationId = (await c.query(
    'insert into dar_plantations (uuid, company_id, plantation_code, plantation_name, gps_latitude, gps_longitude, is_active, created_at, updated_at) values (?,?,?,?,?,?,1,NOW(),NOW())',
    [crypto.randomUUID(), anchor.company_id, `${TAG}-site`, 'E2E TEST SITE (fake coordinates, not a real plantation)', FAKE_CENTRE.lat, FAKE_CENTRE.lng]
  ))[0].insertId;
  const creds = { centre: FAKE_CENTRE, plantationId, users: {} };
  const mk = async (name, darRole, withPlantation = true) => {
    const id = crypto.randomUUID();
    const pw = PASSWORD;
    const email = `${name}@${DOMAIN}`;
    const meta = { darRole, ...(withPlantation ? { assignedPlantationId: plantationId } : {}) };
    await c.query(
      "insert into users (id, first_name, last_name, email, password, company_id, role_id, status, metadata, created_at, updated_at) values (?,?,?,?,?,?,?,'active',?,NOW(),NOW())",
      [id, (NAMES[name] || ['E2E', name])[0], (NAMES[name] || ['E2E', name])[1], email, await bcrypt.hash(pw, 10), anchor.company_id, role.id, JSON.stringify(meta)]
    );
    creds.users[name] = { id, email, password: pw, darRole };
    return id;
  };
  const mgr = await mk('manager', 'manager', false);
  const sup = await mk('supervisor', 'supervisor');
  const worker = await mk('worker', 'field_worker');
  await mk('worker2', 'field_worker'); // second worker: used for the offline and sign-out device runs
  await mk('worker3', 'field_worker'); // HTTP claim-ignored test
  await mk('devworker', 'field_worker'); // reserved for the emulator run
  await mk('devworker2', 'field_worker'); // reserved for the emulator sign-out run
  await mk('noplot', 'field_worker', false); // no plantation: check-in must be refused
  await mk('stranger', 'supervisor', false); // a supervisor with no link to the worker
  await mk('admin', 'admin', false);
  // Ledger-posting stand-ins: super_admin is the only role that holds inventory:post/transfer/adjust (there is no storekeeper role).
  await mk('stocker', 'super_admin', false);
  await mk('stocker2', 'super_admin', false);
  await mk('viewer', 'viewer', false);
  const link = (u, boss) => c.query("insert into dar_team_members (company_id, user_id, reports_to_user_id, effective_from, created_at) values (?,?,?,'2026-01-01',NOW())", [anchor.company_id, u, boss]);
  await link(worker, sup);
  await link(creds.users.worker2.id, sup);
  for (const n of ['worker3', 'devworker', 'devworker2']) await link(creds.users[n].id, sup);
  await link(sup, mgr);
  // Inventory master data (two warehouses, a plain item, a batch-and-expiry item).
  const wh = async (n) => { const id = crypto.randomUUID(); await c.query('insert into warehouses (id, company_id, warehouse_code, warehouse_name, is_active, created_at, updated_at) values (?,?,?,?,1,NOW(),NOW())', [id, anchor.company_id, `${TAG}-${n}`, WH_NAMES[n] || `E2E TEST warehouse ${n}`]); return id; };
  const item = async (n, batches) => { const id = crypto.randomUUID(); await c.query('insert into inventory_items (id, company_id, sku, item_name, tracks_batches, tracks_expiry, is_active, created_at, updated_at) values (?,?,?,?,?,?,1,NOW(),NOW())', [id, anchor.company_id, `${TAG}-${n}`, ITEM_NAMES[n] || `E2E TEST item ${n}`, batches ? 1 : 0, batches ? 1 : 0]); return id; };
  creds.warehouses = { a: await wh('wh-a'), b: await wh('wh-b') };
  creds.items = { plain: await item('plain', false), batch: await item('batch', true) };
  // A lot with 10 of the plain item already on it (Block 4, Lot A). Block/district carry the tag; the lot's own
  // code and name are what a person sees, so they stay clean.
  const ins = async (sql, p) => (await c.query(sql, p))[0].insertId;
  const district = await ins('insert into dar_districts (uuid, company_id, plantation_id, district_code, district_name, is_active, created_at, updated_at) values (?,?,?,?,?,1,NOW(),NOW())', [crypto.randomUUID(), anchor.company_id, plantationId, `${TAG}-d`, 'North']);
  const block = await ins('insert into dar_blocks (uuid, company_id, district_id, block_code, block_name, is_active, created_at, updated_at) values (?,?,?,?,?,1,NOW(),NOW())', [crypto.randomUUID(), anchor.company_id, district, `${TAG}-b`, 'Block 4']);
  const lotId = await ins("insert into dar_lots (uuid, company_id, block_id, lot_code, lot_name, total_area_hectares, status, version, created_at, updated_at) values (?,?,?,?,?,2.50,'active',1,NOW(),NOW())", [crypto.randomUUID(), anchor.company_id, block, 'A-04', 'Block 4, Lot A']);
  await c.query('insert into dar_inv_lot_stock (company_id, lot_id, item_id, quantity, updated_at) values (?,?,?,10,NOW())', [anchor.company_id, lotId, creds.items.plain]);
  await c.query("insert into dar_inv_lot_movements (uuid, company_id, lot_id, item_id, movement_type, quantity_delta, balance_after, reason_code, notes, occurred_at, created_by, created_at) values (?,?,?,?,'receipt',10,10,NULL,'Opening stock for the demo lot',NOW(),?,NOW())", [crypto.randomUUID(), anchor.company_id, lotId, creds.items.plain, creds.users.supervisor.id]);
  creds.lot = { id: lotId, code: 'A-04', name: 'Block 4, Lot A' };
  fs.writeFileSync(credsOut, JSON.stringify(creds, null, 2));
  console.log(JSON.stringify({ created: await counts(c), centre: FAKE_CENTRE, plantationId }, null, 2));
  await c.end();
};

const teardown = async () => {
  const c = await connect();
  const before = await counts(c);
  const t = await tagged(c);
  const q = (sql, p) => c.query(sql, p);
  if (t.lots.length) {
    // activities the test workers saved against the fixture lot (a phone run syncs them)
    await q('delete from dar_activities where lot_id in (?)', [t.lots]);
    await q('delete from dar_inv_lot_movements where lot_id in (?)', [t.lots]);
    await q('delete from dar_inv_stock_requests where lot_id in (?)', [t.lots]);
    await q('delete from dar_inv_lot_stock where lot_id in (?)', [t.lots]);
  }
  if (t.items.length || t.whs.length) {
    const tr = (await q('select distinct transfer_id id from dar_inv_transfer_lines where item_id in (?)', [IN(t.items)]))[0].map((r) => r.id);
    const tr2 = (await q('select id from dar_inv_transfers where from_warehouse_id in (?) or to_warehouse_id in (?)', [IN(t.whs), IN(t.whs)]))[0].map((r) => r.id);
    const transfers = [...new Set([...tr, ...tr2])];
    if (transfers.length) {
      await q('delete from dar_inv_movements where transfer_id in (?)', [transfers]);
      await q('delete from dar_inv_transfer_lines where transfer_id in (?)', [transfers]);
      await q('delete from dar_inv_transfers where id in (?)', [transfers]);
    }
    const adj = (await q('select id from dar_inv_adjustments where item_id in (?) or warehouse_id in (?)', [IN(t.items), IN(t.whs)]))[0].map((r) => r.id);
    if (adj.length) {
      await q('delete from dar_inv_movements where adjustment_id in (?)', [adj]);
      await q('delete from dar_inv_adjustment_decisions where adjustment_id in (?)', [adj]);
      await q('delete from dar_inv_adjustments where id in (?)', [adj]);
    }
    await q('delete from dar_inv_alert_rules where item_id in (?)', [IN(t.items)]);
    await q('delete from dar_inv_movements where item_id in (?) or warehouse_id in (?)', [IN(t.items), IN(t.whs)]);
    await q('delete from dar_inv_stock where item_id in (?) or warehouse_id in (?)', [IN(t.items), IN(t.whs)]);
    await q('delete from dar_inv_batches where item_id in (?)', [IN(t.items)]);
    await q('delete from inventory_items where id in (?)', [IN(t.items)]);
    await q('delete from warehouses where id in (?)', [IN(t.whs)]);
  }
  if (t.users.length) {
    const att = (await q('select id from dar_attendance where user_id in (?)', [t.users]))[0].map((r) => r.id);
    if (att.length) await q('delete from dar_missed_checkout_requests where attendance_id in (?)', [att]);
    await q('delete from dar_missed_checkout_requests where user_id in (?)', [t.users]);
    await q('delete from dar_work_reports where user_id in (?)', [t.users]);
    await q('delete from dar_attendance where user_id in (?)', [t.users]);
    await q('delete from dar_team_members where user_id in (?) or reports_to_user_id in (?)', [t.users, t.users]);
    await q('delete from notifications where user_id in (?)', [t.users]);
    await q('delete from audit_logs where user_id in (?)', [t.users]);
    await q('delete from refresh_tokens where user_id in (?)', [t.users]);
    await q('delete from users where id in (?)', [t.users]);
  }
  if (t.lots.length) await q('delete from dar_lots where id in (?)', [t.lots]);
  await q('delete from dar_blocks where block_code like ?', [`${TAG}-%`]);
  await q('delete from dar_districts where district_code like ?', [`${TAG}-%`]);
  await q('delete from dar_plantations where plantation_code like ?', [`${TAG}-%`]);
  const after = await counts(c);
  console.log(JSON.stringify({ before, after }, null, 2));
  await c.end();
};

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'setup') { if (!arg) throw new Error('credentials output path required'); await setup(arg); }
  else if (cmd === 'report') { const c = await connect(); console.log(JSON.stringify(await counts(c), null, 2)); await c.end(); }
  else if (cmd === 'teardown') await teardown();
  else throw new Error('usage: setup <creds.json> | report | teardown');
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
