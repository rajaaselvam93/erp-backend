/**
 * Shared fixtures for the inventory golden (characterization) tests.
 *
 * Fixtures are created through plain SQL (not the app's models) so the tests do
 * not depend on the code they are characterizing. Everything the suite creates is
 * tagged and removed again by cleanup().
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
const request = require('supertest');

const env = require('./env');

const PASSWORD = 'Golden#Pass1';
const TAG = 'gld'; // every golden code / company slug carries this
const DOMAIN = 'gldtest.com'; // a real TLD: the login validator rejects e.g. .test
const GOLDEN_FILE = path.join(__dirname, '__golden__', 'legacy-shapes.json');

let pool;
let app;
const tokens = {};
const ctx = {};

const getApp = () => {
  if (!app) app = require('../../src/app'); // after env.js has set DB_NAME
  return app;
};

const db = () => {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT, 10) || 3306,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: env.db,
      dateStrings: true,
    });
  }
  return pool;
};

const q = async (sql, params) => (await db().query(sql, params))[0];
const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

const ROLE_USERS = {
  superAdmin: { role: 'super-admin' },
  admin: { role: 'admin' },
  manager: { role: 'manager' },
  employee: { role: 'employee' },
  // An employee that the DAR layer treats as a supervisor (users.metadata.darRole).
  supervisor: { role: 'employee', metadata: { darRole: 'supervisor' } },
  viewer: { role: 'viewer' },
};

async function insertUser({ email, role, companyId, metadata = {} }) {
  const [roleRow] = await q('SELECT id FROM roles WHERE slug = ?', [role]);
  if (!roleRow) throw new Error(`role ${role} missing in ${env.db}`);
  const hash = await bcrypt.hash(PASSWORD, 4);
  await q('DELETE FROM users WHERE email = ?', [email]);
  await q(
    `INSERT INTO users (id, first_name, last_name, email, password, company_id, role_id, status, metadata, created_at, updated_at)
     VALUES (?, 'Golden', ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    [uuid(), role, email, hash, companyId, roleRow.id, JSON.stringify(metadata), now(), now()]
  );
}

/** Creates the golden users (company A) and an unrelated company B with an admin. */
async function setup() {
  const [anchor] = await q(
    "SELECT company_id FROM users WHERE company_id IS NOT NULL AND email NOT LIKE ? ORDER BY created_at LIMIT 1",
    [`%@${DOMAIN}`]
  );
  if (!anchor) throw new Error('No company found in the rehearsal database');
  ctx.companyA = anchor.company_id;

  for (const [name, spec] of Object.entries(ROLE_USERS)) {
    await insertUser({
      email: `${TAG}.${name}@${DOMAIN}`.toLowerCase(),
      role: spec.role,
      companyId: ctx.companyA,
      metadata: spec.metadata,
    });
  }

  ctx.companyB = uuid();
  await q('DELETE FROM companies WHERE slug LIKE ?', [`${TAG}-other-%`]);
  await q(
    'INSERT INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    [ctx.companyB, 'Golden Other Co', `${TAG}-other-${ctx.companyB.slice(0, 8)}`, now(), now()]
  );
  await insertUser({
    email: `${TAG}.otheradmin@${DOMAIN}`,
    role: 'admin',
    companyId: ctx.companyB,
  });
  ctx.run = ctx.companyB.slice(0, 6).toUpperCase();
  return ctx;
}

const emailOf = (name) => `${TAG}.${name}@${DOMAIN}`.toLowerCase();

async function login(name) {
  if (tokens[name]) return tokens[name];
  const res = await request(getApp())
    .post('/api/v1/auth/login')
    .send({ email: name === 'otherAdmin' ? `${TAG}.otheradmin@${DOMAIN}` : emailOf(name), password: PASSWORD });
  if (res.status !== 200) {
    throw new Error(`login(${name}) -> ${res.status} ${JSON.stringify(res.body)}`);
  }
  tokens[name] = res.body.data.accessToken;
  return tokens[name];
}

/** supertest agent call with a role's bearer token. */
async function as(name, method, url, body) {
  const token = await login(name);
  let r = request(getApp())[method](`/api/v1${url}`).set('Authorization', `Bearer ${token}`);
  if (body !== undefined) r = r.send(body);
  return r;
}

async function cleanup() {
  await q("DELETE FROM inventory_items WHERE sku LIKE 'GLD-%'");
  await q("DELETE FROM warehouses WHERE warehouse_code LIKE 'GLD-%'");
  await q('DELETE FROM refresh_tokens WHERE user_id IN (SELECT id FROM users WHERE email LIKE ?)', [`%@${DOMAIN}`]);
  await q('DELETE FROM audit_logs WHERE user_id IN (SELECT id FROM users WHERE email LIKE ?)', [`%@${DOMAIN}`]);
  await q('DELETE FROM users WHERE email LIKE ?', [`%@${DOMAIN}`]);
  await q('DELETE FROM companies WHERE slug LIKE ?', [`${TAG}-other-%`]);
}

async function close() {
  if (pool) await pool.end();
  try {
    await require('../../src/config/database').sequelize.close();
  } catch {
    /* app never loaded */
  }
}

// ── shape snapshots ─────────────────────────────────────────────────────────
// A shape is the structure of a JSON value: key names and value types, never the
// values. A compatible legacy client only ever depends on the structure.
function shapeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : ['empty'];
  if (typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shapeOf(v[k])]));
  }
  return typeof v;
}

const recorded = {};
const golden = () => (fs.existsSync(GOLDEN_FILE) ? JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8')) : {});

/**
 * Structural match. A `null` on either side is a wildcard: whether a nullable
 * column is filled in depends on the sample row, never on the API contract, so
 * it must not make a test depend on which row happened to be sampled. Key sets
 * and the types of non-null values must match exactly.
 */
function shapeMatches(actual, expected) {
  if (actual === 'null' || expected === 'null') return true;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
    if (actual[0] === 'empty' || expected[0] === 'empty') return true;
    return shapeMatches(actual[0], expected[0]);
  }
  if (typeof actual === 'object' && typeof expected === 'object') {
    const a = Object.keys(actual).sort();
    const e = Object.keys(expected).sort();
    return a.length === e.length && a.every((k, i) => k === e[i] && shapeMatches(actual[k], expected[k]));
  }
  return actual === expected;
}

function expectShape(name, value) {
  const shape = shapeOf(value);
  if (process.env.UPDATE_GOLDEN) {
    recorded[name] = shape;
    return;
  }
  const expected = golden()[name];
  if (expected === undefined) {
    throw new Error(`No golden shape "${name}" — run once with UPDATE_GOLDEN=1 and review the diff.`);
  }
  if (!shapeMatches(shape, expected)) {
    // toEqual produces a readable diff of the two shapes
    expect(shape).toEqual(expected);
    throw new Error(`Shape "${name}" differs from its golden`);
  }
}

function flushGolden() {
  if (!process.env.UPDATE_GOLDEN) return;
  fs.mkdirSync(path.dirname(GOLDEN_FILE), { recursive: true });
  const merged = { ...golden(), ...recorded };
  const sorted = Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]));
  fs.writeFileSync(GOLDEN_FILE, `${JSON.stringify(sorted, null, 2)}\n`);
}

module.exports = {
  env, ctx, q, setup, cleanup, close, login, as, getApp, emailOf,
  shapeOf, expectShape, flushGolden, PASSWORD,
};
