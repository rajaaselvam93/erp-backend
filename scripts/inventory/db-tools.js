#!/usr/bin/env node
/**
 * Inventory rollout — database safety tooling.
 *
 *   node scripts/inventory/db-tools.js backup  [--out=<dir>]
 *   node scripts/inventory/db-tools.js restore --file=<dump.sql> --target=<name>_rehearsal
 *   node scripts/inventory/db-tools.js snapshot --db=<name> --out=<file.json>
 *   node scripts/inventory/db-tools.js compare <before.json> <after.json> [--allow=table1,table2,prefix_*]
 *   node scripts/inventory/db-tools.js drop-rehearsal --target=<name>_rehearsal
 *
 * Rules enforced here (not just documented):
 *   - `restore` and `drop-rehearsal` only ever act on a database whose name ends
 *     in `_rehearsal`, so they can never overwrite or drop the live database.
 *   - `snapshot` and `backup` are strictly read-only on the source database.
 *   - `compare` fails (exit 1) on ANY change to an EXISTING `dar_*` table, whatever the
 *     allow-list says: DAR tables must stay untouched. A NEW `dar_*` table may be added
 *     only if --allow names it.
 *
 * The DB password is read from .env and handed to the MySQL client through the
 * environment (MYSQL_PWD) — it is never put on a command line or printed.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const mysql = require('mysql2/promise');

const MYSQL_BIN =
  process.env.MYSQL_BIN || 'C:/Program Files/MySQL/MySQL Server 8.0/bin';
const exe = (name) => path.join(MYSQL_BIN, process.platform === 'win32' ? `${name}.exe` : name);

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const conn = (database) => ({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT, 10) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ...(database ? { database } : {}),
});

const clientEnv = () => ({ ...process.env, MYSQL_PWD: process.env.DB_PASSWORD || '' });
const clientArgs = () => [
  `--host=${process.env.DB_HOST || 'localhost'}`,
  `--port=${process.env.DB_PORT || 3306}`,
  `--user=${process.env.DB_USER}`,
];

const assertRehearsal = (name) => {
  if (!name || !/^[A-Za-z0-9_]+_rehearsal$/.test(name)) {
    throw new Error(`Refusing: "${name}" is not a *_rehearsal database.`);
  }
  if (name === process.env.DB_NAME) {
    throw new Error('Refusing: target equals the live database.');
  }
};

const run = (cmd, args, { stdin, stdout } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: clientEnv(), stdio: [stdin ? 'pipe' : 'ignore', stdout ? 'pipe' : 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    if (stdin) fs.createReadStream(stdin).pipe(child.stdin);
    if (stdout) child.stdout.pipe(fs.createWriteStream(stdout));
    child.on('error', reject);
    child.on('close', (code) => {
      // mysqldump prints a harmless "Using a password on the command line" only
      // when -p is used; we do not use it, so any stderr with a non-zero exit is real.
      if (code === 0) return resolve(stderr);
      return reject(new Error(`${path.basename(cmd)} exited ${code}: ${stderr.trim()}`));
    });
  });

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ── backup ──────────────────────────────────────────────────────────────────
async function backup() {
  const dir = path.resolve(arg('out', 'D:/foss_backend/_db_backups'));
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${process.env.DB_NAME}-${stamp}.sql`);
  await run(
    exe('mysqldump'),
    [
      ...clientArgs(),
      '--single-transaction', '--routines', '--triggers', '--events',
      '--hex-blob', '--no-tablespaces', '--default-character-set=utf8mb4',
      process.env.DB_NAME,
    ],
    { stdout: file }
  );
  const bytes = fs.statSync(file).size;
  const digest = sha(fs.readFileSync(file));
  fs.writeFileSync(`${file}.sha256`, `${digest}  ${path.basename(file)}\n`);
  console.log(JSON.stringify({ file, bytes, sha256: digest }, null, 2));
}

// ── restore into a rehearsal copy ───────────────────────────────────────────
async function restore() {
  const target = arg('target');
  const file = arg('file');
  assertRehearsal(target);
  if (!file || !fs.existsSync(file)) throw new Error(`Dump not found: ${file}`);

  const expected = fs.existsSync(`${file}.sha256`)
    ? fs.readFileSync(`${file}.sha256`, 'utf8').split(' ')[0]
    : null;
  if (expected && sha(fs.readFileSync(file)) !== expected) {
    throw new Error('Dump checksum does not match its .sha256 — refusing to restore.');
  }

  const admin = await mysql.createConnection(conn());
  // The copy must match the live database's default charset AND collation:
  // tables created later (by migrations) inherit them, and a different default
  // changes DDL text and makes joins across collations fail.
  const [[live]] = await admin.query(
    'SELECT default_character_set_name AS cs, default_collation_name AS col FROM information_schema.schemata WHERE schema_name = ?',
    [process.env.DB_NAME]
  );
  if (!live) throw new Error(`Live database ${process.env.DB_NAME} not found.`);
  await admin.query(`DROP DATABASE IF EXISTS \`${target}\``);
  await admin.query(
    `CREATE DATABASE \`${target}\` CHARACTER SET ${live.cs} COLLATE ${live.col}`
  );
  await admin.end();

  await run(
    exe('mysql'),
    [...clientArgs(), '--default-character-set=utf8mb4', target],
    { stdin: file }
  );
  console.log(JSON.stringify({ restored: file, into: target }));
}

async function dropRehearsal() {
  const target = arg('target');
  assertRehearsal(target);
  const admin = await mysql.createConnection(conn());
  await admin.query(`DROP DATABASE IF EXISTS \`${target}\``);
  await admin.end();
  console.log(JSON.stringify({ dropped: target }));
}

// ── snapshot ────────────────────────────────────────────────────────────────
// Per table: row count, CHECKSUM TABLE value, and a hash of SHOW CREATE TABLE
// with the volatile AUTO_INCREMENT counter removed.
async function snapshot() {
  const db = arg('db', process.env.DB_NAME);
  const out = arg('out');
  const c = await mysql.createConnection(conn(db));
  const [versionRow] = (await c.query('SELECT VERSION() v'))[0];
  const [tables] = await c.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name",
    [db]
  );
  // The schema signature is built from information_schema (structure), NOT from
  // SHOW CREATE TABLE text: MySQL prints column charsets differently for a table
  // restored from a dump than for the original, which is cosmetic noise.
  const q = async (sql) => (await c.query(sql, [db]))[0];
  const columns = await q(
    `SELECT table_name t, column_name n, ordinal_position o, column_type ty, is_nullable nu,
            column_default d, extra ex, character_set_name cs, collation_name co, column_key k
       FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position`
  );
  const indexes = await q(
    `SELECT table_name t, index_name i, seq_in_index s, column_name n, non_unique u, index_type ty, sub_part sp
       FROM information_schema.statistics WHERE table_schema = ? ORDER BY table_name, index_name, seq_in_index`
  );
  const fks = await q(
    `SELECT k.table_name t, k.constraint_name n, k.column_name c, k.referenced_table_name rt,
            k.referenced_column_name rc, r.delete_rule dr, r.update_rule ur
       FROM information_schema.key_column_usage k
       JOIN information_schema.referential_constraints r
         ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name
      WHERE k.table_schema = ? ORDER BY k.table_name, k.constraint_name, k.ordinal_position`
  );
  const checks = await q(
    `SELECT tc.table_name t, cc.constraint_name n, cc.check_clause cl
       FROM information_schema.check_constraints cc
       JOIN information_schema.table_constraints tc
         ON tc.constraint_schema = cc.constraint_schema AND tc.constraint_name = cc.constraint_name
      WHERE cc.constraint_schema = ? ORDER BY tc.table_name, cc.constraint_name`
  );
  const triggers = await q(
    `SELECT event_object_table t, trigger_name n, action_timing a, event_manipulation e, action_statement s
       FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY event_object_table, trigger_name`
  );
  const meta = await q(
    `SELECT table_name t, engine e, table_collation c, row_format r
       FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'`
  );
  const by = (rows) => rows.reduce((m, r) => { (m[r.t] ||= []).push(r); return m; }, {});
  const [cols, idx, fk, ck, trg, mt] = [columns, indexes, fks, checks, triggers, meta].map(by);

  const result = {};
  for (const { name } of tables) {
    const [[{ n }]] = await c.query(`SELECT COUNT(*) AS n FROM \`${name}\``);
    const [[chk]] = await c.query(`CHECKSUM TABLE \`${name}\``);
    const signature = JSON.stringify([cols[name], idx[name], fk[name], ck[name], trg[name], mt[name]]);
    result[name] = { rows: n, checksum: String(chk.Checksum), schema: sha(signature) };
  }
  await c.end();
  const doc = { db, takenAt: new Date().toISOString(), mysql: versionRow.v, tables: result };
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(doc, null, 2));
  }
  const dar = Object.keys(result).filter((t) => t.startsWith('dar_'));
  console.log(JSON.stringify({ db, tables: Object.keys(result).length, darTables: dar.length, out }, null, 2));
}

// ── compare ─────────────────────────────────────────────────────────────────
const matchesAllow = (table, allow) =>
  allow.some((a) => (a.endsWith('*') ? table.startsWith(a.slice(0, -1)) : table === a));

function compare() {
  const [aPath, bPath] = process.argv.slice(3).filter((a) => !a.startsWith('--'));
  const allow = (arg('allow', '') || '').split(',').filter(Boolean);
  const a = JSON.parse(fs.readFileSync(aPath, 'utf8')).tables;
  const b = JSON.parse(fs.readFileSync(bPath, 'utf8')).tables;
  const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();

  const report = { identical: 0, allowedChanges: [], violations: [] };
  for (const t of names) {
    const x = a[t];
    const y = b[t];
    const same = x && y && x.rows === y.rows && x.checksum === y.checksum && x.schema === y.schema;
    if (same) { report.identical += 1; continue; }
    const what = !x ? 'added' : !y ? 'removed' : [
      x.schema !== y.schema ? 'schema' : null,
      x.rows !== y.rows ? `rows ${x.rows}->${y.rows}` : null,
      x.checksum !== y.checksum ? 'content' : null,
    ].filter(Boolean).join(', ');
    // An EXISTING dar_* table (one present in the first snapshot) is never allowed to change or disappear, whatever
    // --allow says: those hold the DAR data. A NEW dar_* table (absent from the first snapshot) is allowed only
    // when it was ADDED and is named in --allow (exact name or prefix*), so a feature migration can add its own
    // tables without ever being able to modify an existing DAR table.
    const existingDar = t.startsWith('dar_') && Boolean(x);
    const unlistedNewDar = t.startsWith('dar_') && !x && !matchesAllow(t, allow);
    if (existingDar || unlistedNewDar || !matchesAllow(t, allow)) report.violations.push({ table: t, change: what });
    else report.allowedChanges.push({ table: t, change: what });
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.violations.length ? 1 : 0);
}

const commands = { backup, restore, snapshot, compare, 'drop-rehearsal': dropRehearsal };
const cmd = process.argv[2];
if (!commands[cmd]) {
  console.error(`Usage: db-tools.js <${Object.keys(commands).join('|')}> [...]`);
  process.exit(2);
}
Promise.resolve(commands[cmd]()).catch((e) => {
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
});
