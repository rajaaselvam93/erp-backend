/**
 * Fixtures and HTTP helpers for the refresh-rotation suite. Users are created with plain SQL and
 * removed again by cleanup(); every email carries the TAG so nothing real is touched.
 */
const http = require('http');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');

const env = require('./env');

const PASSWORD = 'ArfPass#Test1';
const TAG = 'arf';
const DOMAIN = 'artest.com';

let pool;
let app;
let server;
let base;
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
      connectionLimit: 10,
    });
  }
  return pool;
};
const q = async (sql, params) => (await db().query(sql, params))[0];
const uuid = () => crypto.randomUUID();
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const config = () => require('../../src/config');

const getApp = () => {
  if (!app) app = require('../../src/app');
  return app;
};

async function start() {
  if (server) return base;
  server = http.createServer(getApp()).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  return base;
}

/** The migration must be applied to the rehearsal database for this suite to mean anything. */
async function assertMigrated() {
  const cols = await q(
    "SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'refresh_tokens'"
  );
  const names = cols.map((r) => r.c);
  for (const c of ['revoked_at', 'replaced_by_id', 'rotated_at_sec', 'rotation_kid', 'token_hash']) {
    if (!names.includes(c)) throw new Error(`refresh_tokens.${c} is missing: apply the migration to ${env.db} first`);
  }
}

async function call(method, path, body, token) {
  await start();
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* no body */
  }
  return { status: res.status, json, headers: res.headers };
}
const refreshCall = (token) => call('POST', '/api/v1/dar/auth/refresh', { refreshToken: token });

async function setup() {
  await assertMigrated();
  const [anchor] = await q(
    'SELECT company_id FROM users WHERE company_id IS NOT NULL AND email NOT LIKE ? ORDER BY created_at LIMIT 1',
    [`%@${DOMAIN}`]
  );
  if (!anchor) throw new Error('No company found in the rehearsal database');
  ctx.companyId = anchor.company_id;
  const [role] = await q("SELECT id FROM roles WHERE slug = 'employee'");
  ctx.roleId = role.id;
  return ctx;
}

async function makeUser(name, { status = 'active' } = {}) {
  const email = `${TAG}.${name}@${DOMAIN}`;
  await q('DELETE FROM users WHERE email = ?', [email]);
  const id = uuid();
  const hash = await bcrypt.hash(PASSWORD, 4);
  await q(
    `INSERT INTO users (id, first_name, last_name, email, password, company_id, role_id, status, created_at, updated_at)
     VALUES (?, 'Arf', ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
    [id, name, email, hash, ctx.companyId, ctx.roleId, status]
  );
  return { id, email };
}

async function darLogin(email) {
  const r = await call('POST', '/api/v1/dar/auth/login', { username: email, password: PASSWORD });
  return { status: r.status, access: r.json?.data?.accessToken, refresh: r.json?.data?.refreshToken, json: r.json };
}
async function erpLogin(email) {
  const r = await call('POST', '/api/v1/auth/login', { email, password: PASSWORD });
  return { status: r.status, access: r.json?.data?.accessToken, refresh: r.json?.data?.refreshToken, json: r.json };
}

/** Mints a valid refresh token plus its row directly (fast, no bcrypt), as the DAR login would. */
async function mint(userId, { jti = true, mfa = false } = {}) {
  const token = jwt.sign(jti ? { id: userId, jti: uuid() } : { id: userId }, config().jwt.refreshSecret, {
    expiresIn: '7d',
    issuer: 'evvo-erp',
    audience: 'evvo-erp-client',
  });
  await q(
    'INSERT INTO refresh_tokens (id, user_id, token, device_info, ip_address, is_revoked, expires_at, created_at) VALUES (?,?,?,?,?,0,DATE_ADD(NOW(), INTERVAL 7 DAY), NOW())',
    [uuid(), userId, token, JSON.stringify({ mfa }), '127.0.0.1']
  );
  return token;
}

const rowOf = async (token) => (await q('SELECT * FROM refresh_tokens WHERE token_hash = ?', [sha256(token)]))[0];
const rowsOf = (userId) => q('SELECT * FROM refresh_tokens WHERE user_id = ?', [userId]);
const liveCount = async (userId) => (await q('SELECT COUNT(*) n FROM refresh_tokens WHERE user_id = ? AND is_revoked = 0', [userId]))[0].n;
const wipe = (userId) => q('DELETE FROM refresh_tokens WHERE user_id = ?', [userId]);
const dbNowSec = async () => Number((await q('SELECT UNIX_TIMESTAMP() n'))[0].n);

async function cleanup() {
  const ids = (await q('SELECT id FROM users WHERE email LIKE ?', [`%@${DOMAIN}`])).map((r) => r.id);
  if (ids.length) {
    await q('DELETE FROM refresh_tokens WHERE user_id IN (?)', [ids]);
    await q('DELETE FROM audit_logs WHERE user_id IN (?)', [ids]);
    await q('DELETE FROM dar_user_mfa WHERE user_id IN (?)', [ids]);
  }
  await q('DELETE FROM users WHERE email LIKE ?', [`%@${DOMAIN}`]);
}

async function close() {
  if (server) await new Promise((r) => server.close(r));
  if (pool) await pool.end();
  try {
    await require('../../src/config/database').sequelize.close();
  } catch {
    /* already closed */
  }
}

module.exports = {
  env, PASSWORD, ctx, q, uuid, sha256, sleep, config, call, refreshCall, setup, makeUser, darLogin, erpLogin, mint,
  rowOf, rowsOf, liveCount, wipe, dbNowSec, cleanup, close, start,
};
