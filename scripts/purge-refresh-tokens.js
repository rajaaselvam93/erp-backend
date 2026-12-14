#!/usr/bin/env node
/**
 * Purges expired rows from refresh_tokens (Stage 1, decision on retention).
 *
 *   node scripts/purge-refresh-tokens.js                         dry run: counts only
 *   node scripts/purge-refresh-tokens.js --days=7                dry run with another margin
 *   node scripts/purge-refresh-tokens.js --execute --confirm-db=<database name>
 *
 * Why expiry is a safe cutoff: a presented refresh token must pass JWT verification before the table is
 * consulted, and a token past its expiry fails that check. Reuse detection can therefore no longer depend
 * on its row once the token has expired. Chains are revoked FORWARD (descendants outlive their ancestors),
 * so deleting expired ancestors never removes a row that detection still needs. The margin (default 7 days
 * beyond expiry) leaves room for clock differences and investigation.
 *
 * Security evidence (reuse, replay and key events) is kept in the application log and in audit_logs, not in
 * these rows, so purging does not erase it.
 *
 * Safety: it only ever DELETEs rows whose expires_at is more than --days in the past, in batches, outside
 * any refresh transaction. `--execute` also requires --confirm-db to match the database in use, so it can
 * never run against the wrong database by accident. Schedule it off-peak (cron, a container job, or the
 * platform scheduler: the backend has none).
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mysql = require('mysql2/promise');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);

(async () => {
  const days = parseInt(arg('days', '7'), 10);
  const batch = parseInt(arg('batch', '1000'), 10);
  const pauseMs = parseInt(arg('pause-ms', '50'), 10);
  if (!Number.isFinite(days) || days < 1) throw new Error('--days must be 1 or more');
  const database = process.env.DB_NAME;
  const c = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT, 10) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database,
  });
  try {
    const where = 'expires_at < DATE_SUB(NOW(), INTERVAL ? DAY)';
    const [[total]] = await c.query('SELECT COUNT(*) AS n FROM refresh_tokens');
    const [[expired]] = await c.query(`SELECT COUNT(*) AS n FROM refresh_tokens WHERE ${where}`, [days]);
    console.log(JSON.stringify({ database, rows: total.n, expiredBeyondMargin: expired.n, days }));
    if (!flag('execute')) {
      console.log('Dry run: nothing deleted. Add --execute --confirm-db=<database> to delete.');
      return;
    }
    if (arg('confirm-db') !== database) throw new Error(`--confirm-db must equal the database in use ("${database}")`);
    let deleted = 0;
    for (;;) {
      const [r] = await c.query(`DELETE FROM refresh_tokens WHERE ${where} ORDER BY id LIMIT ?`, [days, batch]);
      deleted += r.affectedRows;
      if (r.affectedRows < batch) break;
      await new Promise((res) => setTimeout(res, pauseMs));
    }
    console.log(JSON.stringify({ deleted }));
  } finally {
    await c.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
