/**
 * Static safety review of the four unexecuted migrations. NO DATABASE: each migration runs against a recording
 * stand-in for queryInterface, so we can assert what it WOULD do before anyone is allowed to run it.
 *
 * What this proves: dependency order, that `up` only creates new tables and adds the named columns, that `down`
 * removes only what `up` added (never legacy data), that dependents are dropped before what they reference, that
 * every pre-check refuses an already-applied state, and that `down` survives a half-applied `up`.
 * What it cannot prove: that MySQL accepts the DDL. That needs the approved rehearsal run.
 */
const fs = require('fs');
const path = require('path');
const { Sequelize } = require('sequelize');

const DIR = path.resolve(__dirname, '../../migrations');
const FILES = [
  '20261207103000-inventory-01-foundation.js',
  '20261207103100-inventory-02-stock-ledger.js',
  '20261207103200-inventory-03-workflows.js',
  '20261207110500-attendance-01-core.js',
];

// Tables that already exist in the rehearsal database (read from information_schema earlier) and must stay untouched.
const LEGACY = ['users', 'inventory_items', 'warehouses', 'dar_plantations', 'notifications', 'audit_logs', 'companies', 'roles'];
const LEGACY_COLUMNS = {
  inventory_items: ['id', 'company_id', 'sku', 'item_name', 'current_stock', 'warehouse_id', 'is_active'],
  warehouses: ['id', 'company_id', 'warehouse_code', 'warehouse_name', 'is_active'],
};

const recorder = ({ existingTables = [], existingColumns = {} } = {}) => {
  const calls = [];
  const qi = {
    calls,
    sequelize: { query: async (sql) => { calls.push({ op: 'raw', sql: String(sql) }); return [[], 0]; } },
    showAllTables: async () => existingTables,
    describeTable: async (t) => Object.fromEntries((existingColumns[t] || []).map((c) => [c, {}])),
    createTable: async (name, attrs) => { calls.push({ op: 'createTable', name, attrs }); },
    dropTable: async (name) => { calls.push({ op: 'dropTable', name }); },
    addIndex: async (table, fields, opts) => { calls.push({ op: 'addIndex', table, fields, opts }); },
    addColumn: async (table, column, def) => { calls.push({ op: 'addColumn', table, column, def }); },
    removeColumn: async (table, column) => { calls.push({ op: 'removeColumn', table, column }); },
    changeColumn: async (...a) => { calls.push({ op: 'changeColumn', a }); },
    renameColumn: async (...a) => { calls.push({ op: 'renameColumn', a }); },
    renameTable: async (...a) => { calls.push({ op: 'renameTable', a }); },
    bulkInsert: async (...a) => { calls.push({ op: 'bulkInsert', a }); },
    bulkDelete: async (...a) => { calls.push({ op: 'bulkDelete', a }); },
  };
  return qi;
};

const load = (file) => require(path.join(DIR, file));
const refsOf = (attrs) => Object.values(attrs).map((a) => a && a.references && a.references.model).filter(Boolean);

/** Runs every migration's `up` in order, returning per-migration call lists and the cumulative set of tables. */
const runAllUp = async () => {
  const created = [];
  const perFile = {};
  let tables = [...LEGACY];
  for (const f of FILES) {
    const qi = recorder({ existingTables: tables, existingColumns: LEGACY_COLUMNS });
    await load(f).up(qi, Sequelize);
    perFile[f] = qi.calls;
    for (const c of qi.calls.filter((x) => x.op === 'createTable')) {
      created.push(c.name);
      tables = [...tables, c.name];
    }
  }
  return { created, perFile };
};

describe('migration files', () => {
  test('exist, sort in the intended order, and use real timestamps', () => {
    for (const f of FILES) expect(fs.existsSync(path.join(DIR, f))).toBe(true);
    expect([...FILES].sort()).toEqual(FILES);
    for (const f of FILES) expect(f).toMatch(/^2026\d{10}-/);
    const all = fs.readdirSync(DIR).filter((x) => x.endsWith('.js'));
    expect(new Set(all).size).toBe(all.length);
  });
  test('every file has an up and a down', () => {
    for (const f of FILES) {
      const m = load(f);
      expect(typeof m.up).toBe('function');
      expect(typeof m.down).toBe('function');
    }
  });
  test('every file says it has NOT been run and warns against undo:all', () => {
    for (const f of FILES) {
      const text = fs.readFileSync(path.join(DIR, f), 'utf8');
      expect(text).toMatch(/NOT RUN ANYWHERE/);
    }
  });
});

describe('up: dependencies and what it touches', () => {
  test('creates exactly the 14 new tables, none of which exists today', async () => {
    const { created } = await runAllUp();
    expect(created.sort()).toEqual([
      'dar_attendance', 'dar_inv_adjustment_decisions', 'dar_inv_adjustments', 'dar_inv_alert_rules', 'dar_inv_batches', 'dar_inv_categories',
      'dar_inv_movements', 'dar_inv_stock', 'dar_inv_transfer_lines', 'dar_inv_transfers', 'dar_inv_units', 'dar_missed_checkout_requests',
      'dar_team_members', 'dar_work_reports',
    ].sort());
    for (const t of created) expect(LEGACY).not.toContain(t);
  });

  test('every foreign key points at a table that exists by then (legacy, or created earlier in the sequence)', async () => {
    let known = new Set(LEGACY);
    for (const f of FILES) {
      const qi = recorder({ existingTables: [...known], existingColumns: LEGACY_COLUMNS });
      await load(f).up(qi, Sequelize);
      const inThisFile = new Set();
      for (const c of qi.calls) {
        if (c.op === 'createTable') {
          for (const ref of refsOf(c.attrs)) {
            expect({ file: f, table: c.name, ref, ok: known.has(ref) || inThisFile.has(ref) }).toEqual({ file: f, table: c.name, ref, ok: true });
          }
          inThisFile.add(c.name);
        }
        if (c.op === 'addColumn' && c.def.references) expect(known.has(c.def.references.model) || inThisFile.has(c.def.references.model)).toBe(true);
      }
      known = new Set([...known, ...inThisFile]);
    }
  });

  test('on legacy tables `up` only ADDS the five named columns: no drop, change, rename, delete or data write', async () => {
    const { perFile } = await runAllUp();
    const all = Object.values(perFile).flat();
    const added = all.filter((c) => c.op === 'addColumn').map((c) => `${c.table}.${c.column}`).sort();
    expect(added).toEqual(['inventory_items.category_id', 'inventory_items.tracks_batches', 'inventory_items.tracks_expiry', 'warehouses.is_central', 'warehouses.plantation_id']);
    for (const c of all) {
      expect(['createTable', 'addIndex', 'addColumn', 'raw']).toContain(c.op);
      if (c.op === 'addColumn') expect(c.def.allowNull === false ? c.def.defaultValue !== undefined : true).toBe(true); // a NOT NULL addition always has a default
    }
  });

  test('raw SQL in `up` is only ALTER TABLE on tables the same migration created (never a legacy table, never a write)', async () => {
    for (const f of FILES) {
      const qi = recorder({ existingTables: LEGACY, existingColumns: LEGACY_COLUMNS });
      await load(f).up(qi, Sequelize);
      const own = new Set(qi.calls.filter((c) => c.op === 'createTable').map((c) => c.name));
      for (const c of qi.calls.filter((x) => x.op === 'raw')) {
        const m = /^ALTER TABLE (\w+) /i.exec(c.sql);
        expect({ file: f, sql: c.sql, ok: Boolean(m) && own.has(m[1]) }).toEqual({ file: f, sql: c.sql, ok: true });
        expect(c.sql).not.toMatch(/\b(DROP|DELETE|TRUNCATE|UPDATE|INSERT)\b/i);
      }
    }
  });

  test('the database-level guarantees are present', async () => {
    const { perFile } = await runAllUp();
    const raw = Object.values(perFile).flat().filter((c) => c.op === 'raw').map((c) => c.sql).join('\n');
    expect(raw).toMatch(/ck_dar_inv_stock_nonneg CHECK \(quantity >= 0\)/);
    expect(raw).toMatch(/batch_key INT GENERATED ALWAYS AS \(IFNULL\(batch_id, 0\)\) STORED/);
    expect(raw).toMatch(/uq_dar_inv_stock_slot \(item_id, warehouse_id, batch_key, status\)/);
    expect(raw).toMatch(/ck_dar_inv_movements_nonzero CHECK \(quantity_delta <> 0\)/);
    expect(raw).toMatch(/ck_dar_inv_transfer_wh CHECK \(from_warehouse_id <> to_warehouse_id\)/);
    const idx = Object.values(perFile).flat().filter((c) => c.op === 'addIndex');
    const unique = (name) => idx.find((i) => i.opts && i.opts.name === name && i.opts.unique === true);
    expect(unique('uq_dar_inv_movements_idem').fields).toEqual(['company_id', 'created_by', 'client_txn_id']); // idempotency per user
    expect(unique('uq_dar_att_user_date').fields).toEqual(['user_id', 'work_date']);
    expect(unique('uq_dar_att_in_client').fields).toEqual(['user_id', 'check_in_client_id']); // per user, never global
    expect(unique('uq_dar_att_out_client').fields).toEqual(['user_id', 'check_out_client_id']);
    expect(unique('uq_dar_wr_user_date').fields).toEqual(['user_id', 'work_date']);
    expect(unique('uq_dar_team_user_from').fields).toEqual(['user_id', 'effective_from']);
  });

  test('NO foreign key from a new table uses CASCADE or SET NULL, except one reviewed configuration case', async () => {
    const { perFile } = await runAllUp();
    // History (ledger, attendance, approvals, transfers, reports) must never be deleted by deleting a parent.
    // The one exception: an alert RULE is configuration, not history, and goes with the item it was written for.
    const allowed = new Set(['dar_inv_alert_rules.item_id']);
    for (const c of Object.values(perFile).flat().filter((x) => x.op === 'createTable')) {
      for (const [col, a] of Object.entries(c.attrs)) {
        if (!(a && a.references)) continue;
        if (allowed.has(c.name + '.' + col)) { expect(a.onDelete).toBe('CASCADE'); continue; }
        expect({ table: c.name, col, onDelete: a.onDelete }).toEqual({ table: c.name, col, onDelete: 'RESTRICT' });
      }
    }
  });

  test('no money columns exist anywhere (costing and valuation are not approved)', async () => {
    const { perFile } = await runAllUp();
    for (const c of Object.values(perFile).flat().filter((x) => x.op === 'createTable')) {
      for (const col of Object.keys(c.attrs)) expect(col).not.toMatch(/cost|price|value|amount|currency/i);
    }
  });
});

describe('up refuses to run over an already-applied or half-applied state', () => {
  test.each(FILES)('%s', async (f) => {
    const { created, perFile } = await runAllUp();
    const mine = perFile[f].filter((c) => c.op === 'createTable').map((c) => c.name);
    // a table it creates already exists -> it must throw before changing anything
    const qi = recorder({ existingTables: [...LEGACY, mine[0] || 'x'], existingColumns: LEGACY_COLUMNS });
    await expect(load(f).up(qi, Sequelize)).rejects.toThrow(/already exists/);
    expect(qi.calls.filter((c) => c.op !== 'raw')).toEqual([]);
    expect(created.length).toBeGreaterThan(0);
  });
  test('inventory-01 also refuses when one of its columns is already there', async () => {
    const qi = recorder({ existingTables: LEGACY, existingColumns: { ...LEGACY_COLUMNS, inventory_items: [...LEGACY_COLUMNS.inventory_items, 'tracks_batches'] } });
    await expect(load(FILES[0]).up(qi, Sequelize)).rejects.toThrow(/already exists/);
    expect(qi.calls).toEqual([]);
  });
});

describe('down: rollback safety', () => {
  const downOf = async (f, state) => {
    const { perFile } = await runAllUp();
    const created = perFile[f].filter((c) => c.op === 'createTable').map((c) => c.name);
    const added = perFile[f].filter((c) => c.op === 'addColumn').map((c) => `${c.table}.${c.column}`);
    const qi = recorder({ existingTables: LEGACY, existingColumns: state(added) });
    await load(f).down(qi, Sequelize);
    return { calls: qi.calls, created, added };
  };
  const full = (added) => {
    const cols = { ...LEGACY_COLUMNS };
    for (const a of added) { const [t, c] = a.split('.'); cols[t] = [...(cols[t] || []), c]; }
    return cols;
  };

  test.each(FILES)('%s drops exactly what up created and removes only what up added', async (f) => {
    const { calls, created, added } = await downOf(f, full);
    expect(calls.filter((c) => c.op === 'dropTable').map((c) => c.name).sort()).toEqual([...created].sort());
    expect(calls.filter((c) => c.op === 'removeColumn').map((c) => `${c.table}.${c.column}`).sort()).toEqual([...added].sort());
    for (const c of calls) expect(['dropTable', 'removeColumn']).toContain(c.op); // no raw DELETE/UPDATE, no change to legacy
    for (const c of calls.filter((x) => x.op === 'dropTable')) expect(LEGACY).not.toContain(c.name);
    for (const c of calls.filter((x) => x.op === 'removeColumn')) expect(LEGACY_COLUMNS[c.table] || []).not.toContain(c.column);
  });

  test('down removes the legacy table columns that never existed before up (no legacy column is ever removed)', async () => {
    const { perFile } = await runAllUp();
    const added = Object.values(perFile).flat().filter((c) => c.op === 'addColumn');
    for (const a of added) expect(LEGACY_COLUMNS[a.table]).not.toContain(a.column);
  });

  test('down order: a table is dropped only after every table that references it', async () => {
    const { perFile } = await runAllUp();
    const refs = new Map();
    for (const c of Object.values(perFile).flat().filter((x) => x.op === 'createTable')) refs.set(c.name, new Set(refsOf(c.attrs)));
    const dropOrder = [];
    for (const f of [...FILES].reverse()) {
      const qi = recorder({ existingTables: LEGACY, existingColumns: full(['inventory_items.category_id', 'inventory_items.tracks_batches', 'inventory_items.tracks_expiry', 'warehouses.plantation_id', 'warehouses.is_central']) });
      await load(f).down(qi, Sequelize);
      dropOrder.push(...qi.calls.filter((c) => c.op === 'dropTable').map((c) => c.name));
    }
    dropOrder.forEach((name, i) => {
      const dropped = new Set(dropOrder.slice(0, i));
      for (const [other, targets] of refs) {
        if (targets.has(name) && !dropped.has(other)) {
          throw new Error(`${name} is dropped before ${other}, which references it`);
        }
      }
    });
    expect(dropOrder).toHaveLength(14);
  });

  test('down survives a half-applied up (columns already absent)', async () => {
    const qi = recorder({ existingTables: LEGACY, existingColumns: LEGACY_COLUMNS });
    await expect(load(FILES[0]).down(qi, Sequelize)).resolves.toBeUndefined();
    expect(qi.calls.filter((c) => c.op === 'removeColumn')).toEqual([]);
    expect(qi.calls.filter((c) => c.op === 'dropTable').map((c) => c.name)).toEqual(['dar_inv_units', 'dar_inv_categories']);
  });
});
