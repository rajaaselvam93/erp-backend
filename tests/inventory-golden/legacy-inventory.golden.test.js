/**
 * GOLDEN (characterization) tests for the LEGACY inventory API and the legacy
 * dashboard queries that read inventory_items.
 *
 * Purpose: freeze what the code does TODAY, before any inventory change, so every
 * later difference is a visible, deliberate decision rather than an accident.
 *
 *   [as-is]        behaviour that works and must stay compatible.
 *   [KNOWN BROKEN] behaviour that is already broken today (pinned so the fix is a
 *                  deliberate golden update, not a silent change).
 *   [KNOWN DEFECT] behaviour that works but is unsafe (pinned for the same reason).
 *   [pre-enforcement] depends on there being NO permission checks yet; superseded
 *                  by the role-by-route matrix test once enforcement is on.
 *
 * Runs ONLY against a *_rehearsal database (see env.js):
 *   GOLDEN_DB=evvo_erp_rehearsal npx jest tests/inventory-golden --runInBand --coverage=false
 * Record/refresh the shape snapshots deliberately with UPDATE_GOLDEN=1.
 */
const h = require('./helpers');

const suite = h.env.enabled ? describe : describe.skip;

suite('legacy inventory API — golden behaviour', () => {
  let run;
  let companyA;
  let companyB;
  let whId;

  const sku = (s) => `GLD-${run}-${s}`;
  const mkItem = async (as, s, extra = {}) => {
    const r = await h.as(as, 'post', '/inventory/items', {
      sku: sku(s), itemName: `Golden ${s}`, ...extra,
    });
    expect(r.status).toBe(201);
    return r.body.data;
  };
  const stockOf = async (id) =>
    Number((await h.q('SELECT current_stock FROM inventory_items WHERE id = ?', [id]))[0].current_stock);
  const txn = (as, id, body) => h.as(as, 'post', `/inventory/items/${id}/transactions`, body);

  beforeAll(async () => {
    const ctx = await h.setup();
    run = ctx.run;
    companyA = ctx.companyA;
    companyB = ctx.companyB;
    const wh = await h.as('admin', 'post', '/inventory/warehouses', {
      warehouseCode: `GLD-WH-${run}`, warehouseName: `GLD Warehouse ${run}`, city: 'Testville',
    });
    whId = wh.body.data.id;
  }, 60000);

  afterAll(async () => {
    h.flushGolden();
    await h.cleanup();
    await h.close();
  });

  // ── authentication and (absent) authorization ─────────────────────────────
  describe('authentication & authorization', () => {
    it('[as-is] rejects a request with no token', async () => {
      const res = await require('supertest')(h.getApp()).get('/api/v1/inventory/items');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ success: false, message: 'Access token required' });
    });

    it.each(['superAdmin', 'admin', 'manager', 'employee', 'supervisor', 'viewer'])(
      '[as-is] %s can read the item list',
      async (role) => {
        const res = await h.as(role, 'get', '/inventory/items');
        expect(res.status).toBe(200);
      }
    );

    it.each(['manager', 'employee', 'supervisor', 'viewer'])(
      '[pre-enforcement][KNOWN DEFECT] %s can CREATE an item (no permission check exists)',
      async (role) => {
        const res = await h.as(role, 'post', '/inventory/items', {
          sku: sku(`PERM-${role}`), itemName: `by ${role}`,
        });
        expect(res.status).toBe(201);
      }
    );

    it('[pre-enforcement][KNOWN DEFECT] an employee can DELETE an item', async () => {
      const item = await mkItem('admin', 'DEL-EMP');
      const res = await h.as('employee', 'delete', `/inventory/items/${item.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, message: 'Item deleted' });
    });

    it('[pre-enforcement][KNOWN DEFECT] a viewer can post a stock transaction', async () => {
      const item = await mkItem('admin', 'TXN-VIEWER');
      const res = await txn('viewer', item.id, { transactionType: 'receipt', quantity: 1 });
      expect(res.status).toBe(201);
    });
  });

  // ── items ─────────────────────────────────────────────────────────────────
  describe('items', () => {
    it('[as-is] create returns 201 with the created row and starts at zero stock', async () => {
      const r = await h.as('admin', 'post', '/inventory/items', {
        sku: sku('A'), itemName: 'Golden A', category: 'Fertilizer', unitOfMeasure: 'kg',
        unitPrice: 10, costPrice: 6, reorderLevel: 50, reorderQuantity: 100,
        warehouseId: whId, barcode: `BAR-${run}`,
      });
      expect(r.status).toBe(201);
      expect(r.body.success).toBe(true);
      expect(r.body.message).toBe('Item created');
      expect(r.body.data.companyId).toBe(companyA);
      expect(r.body.data.sku).toBe(sku('A'));
      expect(Number(r.body.data.currentStock)).toBe(0);
      expect(r.body.data.isTracked).toBe(true);
      h.expectShape('item.create.response', r.body);
    });

    it('[as-is] defaults: unit pcs, tracked, active, zero prices', async () => {
      const item = await mkItem('admin', 'DEFAULTS');
      expect(item.unitOfMeasure).toBe('pcs');
      expect(item.isActive).toBe(true);
      expect(item.isTracked).toBe(true);
      expect(Number(item.unitPrice)).toBe(0);
      expect(Number(item.reorderLevel)).toBe(0);
    });

    it('[as-is] a duplicate SKU in the same company is a 409', async () => {
      await mkItem('admin', 'DUP');
      const r = await h.as('admin', 'post', '/inventory/items', { sku: sku('DUP'), itemName: 'again' });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ success: false, message: 'SKU already exists' });
    });

    it('[as-is] the same SKU may exist in another company', async () => {
      await mkItem('admin', 'XCOMP');
      const r = await h.as('otherAdmin', 'post', '/inventory/items', { sku: sku('XCOMP'), itemName: 'other co' });
      expect(r.status).toBe(201);
      expect(r.body.data.companyId).toBe(companyB);
    });

    it('[KNOWN BROKEN] a missing SKU is a 500, not a validation error', async () => {
      const r = await h.as('admin', 'post', '/inventory/items', { itemName: 'no sku' });
      expect(r.status).toBe(500);
      expect(r.body.success).toBe(false);
      expect(r.body.message).toBe('WHERE parameter "sku" has invalid "undefined" value');
    });

    it('[as-is] get returns the item with its warehouse', async () => {
      const item = await mkItem('admin', 'GET', { warehouseId: whId });
      const r = await h.as('admin', 'get', `/inventory/items/${item.id}`);
      expect(r.status).toBe(200);
      expect(r.body.data.warehouse.id).toBe(whId);
      expect(r.body.data.warehouse.warehouseName).toBe(`GLD Warehouse ${run}`);
      h.expectShape('item.get.response', r.body);
    });

    it('[as-is] get of an unknown id is a 404', async () => {
      const r = await h.as('admin', 'get', '/inventory/items/00000000-0000-4000-8000-000000000000');
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ success: false, message: 'Item not found' });
      h.expectShape('error.notfound', r.body);
    });

    it('[as-is] another company cannot read, update, delete or transact on the item', async () => {
      const item = await mkItem('admin', 'ISO');
      expect((await h.as('otherAdmin', 'get', `/inventory/items/${item.id}`)).status).toBe(404);
      expect((await h.as('otherAdmin', 'put', `/inventory/items/${item.id}`, { itemName: 'x' })).status).toBe(404);
      expect((await h.as('otherAdmin', 'delete', `/inventory/items/${item.id}`)).status).toBe(404);
      expect((await txn('otherAdmin', item.id, { transactionType: 'receipt', quantity: 1 })).status).toBe(404);
      const list = await h.as('otherAdmin', 'get', `/inventory/items?search=GLD-${run}-ISO`);
      expect(list.body.data).toHaveLength(0);
    });

    it('[as-is] update changes the fields it is given', async () => {
      const item = await mkItem('admin', 'UPD', { category: 'Old' });
      const r = await h.as('admin', 'put', `/inventory/items/${item.id}`, { itemName: 'Renamed', category: 'New' });
      expect(r.status).toBe(200);
      expect(r.body.message).toBe('Item updated');
      expect(r.body.data.itemName).toBe('Renamed');
      expect(r.body.data.category).toBe('New');
      expect(r.body.data.sku).toBe(sku('UPD'));
    });

    it('[KNOWN DEFECT] update can overwrite current_stock directly, bypassing any transaction', async () => {
      const item = await mkItem('admin', 'MASSSTOCK');
      await txn('admin', item.id, { transactionType: 'receipt', quantity: 5 });
      const r = await h.as('admin', 'put', `/inventory/items/${item.id}`, { currentStock: 9999 });
      expect(r.status).toBe(200);
      expect(await stockOf(item.id)).toBe(9999);
      // ...and no ledger row explains the change
      const rows = await h.q('SELECT COUNT(*) n FROM inventory_transactions WHERE item_id = ?', [item.id]);
      expect(rows[0].n).toBe(1);
    });

    it('[KNOWN DEFECT][security] update accepts companyId and moves the item to another company', async () => {
      const item = await mkItem('admin', 'MOVE');
      const r = await h.as('admin', 'put', `/inventory/items/${item.id}`, { companyId: companyB });
      expect(r.status).toBe(200);
      const [row] = await h.q('SELECT company_id FROM inventory_items WHERE id = ?', [item.id]);
      expect(row.company_id).toBe(companyB);
      // the original company can no longer see it
      expect((await h.as('admin', 'get', `/inventory/items/${item.id}`)).status).toBe(404);
    });

    it('[as-is] delete is a soft delete: row kept, item hidden from get and list', async () => {
      const item = await mkItem('admin', 'SOFTDEL');
      const r = await h.as('admin', 'delete', `/inventory/items/${item.id}`);
      expect(r.status).toBe(200);
      const [row] = await h.q('SELECT deleted_at FROM inventory_items WHERE id = ?', [item.id]);
      expect(row.deleted_at).not.toBeNull();
      expect((await h.as('admin', 'get', `/inventory/items/${item.id}`)).status).toBe(404);
      const list = await h.as('admin', 'get', `/inventory/items?search=${sku('SOFTDEL')}`);
      expect(list.body.data).toHaveLength(0);
    });

    describe('list', () => {
      beforeAll(async () => {
        for (const n of [1, 2, 3]) {
          // created_at has one-second precision, so items created back to back tie
          // and their list order is not deterministic: keep every sample row alike.
          await mkItem('admin', `LIST${n}`, {
            category: `GLDCAT-${run}`, warehouseId: whId, barcode: `LISTBAR-${run}-${n}`,
          });
        }
      });

      it('[as-is] pagination meta and page slicing', async () => {
        const r = await h.as('admin', 'get', `/inventory/items?search=GLD-${run}-LIST&limit=2&page=2`);
        expect(r.status).toBe(200);
        expect(r.body.success).toBe(true);
        expect(r.body.data).toHaveLength(1);
        expect(r.body.meta).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
        h.expectShape('item.list.response', r.body);
      });

      it('[as-is] default page size is 20', async () => {
        const r = await h.as('admin', 'get', '/inventory/items');
        expect(r.body.meta.limit).toBe(20);
        expect(r.body.meta.page).toBe(1);
      });

      it('[as-is] search matches name, sku and barcode', async () => {
        const byName = await h.as('admin', 'get', `/inventory/items?search=Golden LIST1`);
        expect(byName.body.data.map((i) => i.sku)).toContain(sku('LIST1'));
        const bySku = await h.as('admin', 'get', `/inventory/items?search=${sku('LIST2')}`);
        expect(bySku.body.meta.total).toBe(1);
        const byBarcode = await h.as('admin', 'get', `/inventory/items?search=LISTBAR-${run}-3`);
        expect(byBarcode.body.data.map((i) => i.sku)).toEqual([sku('LIST3')]);
      });

      it('[as-is] category and warehouse filters', async () => {
        const cat = await h.as('admin', 'get', `/inventory/items?category=GLDCAT-${run}`);
        expect(cat.body.meta.total).toBe(3);
        await h.q('UPDATE inventory_items SET warehouse_id = NULL WHERE sku = ?', [sku('LIST3')]);
        const wh = await h.as('admin', 'get', `/inventory/items?category=GLDCAT-${run}&warehouseId=${whId}`);
        expect(wh.body.meta.total).toBe(2);
      });
    });
  });

  // ── transactions ──────────────────────────────────────────────────────────
  describe('transactions (stock arithmetic exactly as implemented today)', () => {
    it('[as-is] receipt +, issue −, return +, adjustment +, transfer −', async () => {
      const item = await mkItem('admin', 'ARITH');
      const steps = [
        ['receipt', 10, 10],
        ['issue', 4, 6],
        ['return', 2, 8],
        ['adjustment', 3, 11],
        ['transfer', 1, 10],
      ];
      for (const [transactionType, quantity, expected] of steps) {
        const r = await txn('admin', item.id, { transactionType, quantity });
        expect(r.status).toBe(201);
        expect(await stockOf(item.id)).toBe(expected);
      }
    });

    it('[as-is] the transaction row records who, what, when and unit cost', async () => {
      const item = await mkItem('admin', 'TXNROW');
      const r = await txn('admin', item.id, { transactionType: 'receipt', quantity: 10, unitCost: 5, notes: 'first' });
      expect(r.status).toBe(201);
      expect(r.body.message).toBe('Transaction recorded');
      expect(r.body.data.itemId).toBe(item.id);
      expect(r.body.data.companyId).toBe(companyA);
      expect(Number(r.body.data.unitCost)).toBe(5);
      expect(r.body.data.notes).toBe('first');
      expect(r.body.data.createdBy).toBeTruthy();
      expect(r.body.data.transactionDate).toBeTruthy();
      h.expectShape('transaction.create.response', r.body);
    });

    it('[as-is] warehouseId, referenceType and a non-UUID referenceId are stored as given', async () => {
      const item = await mkItem('admin', 'REFS');
      const r = await txn('admin', item.id, {
        transactionType: 'receipt', quantity: 1, warehouseId: whId, referenceType: 'dar_activity', referenceId: '18',
      });
      expect(r.status).toBe(201);
      expect(r.body.data.warehouseId).toBe(whId);
      expect(r.body.data.referenceType).toBe('dar_activity');
      expect(r.body.data.referenceId).toBe('18');
    });

    it('[KNOWN DEFECT] an issue larger than stock drives stock negative', async () => {
      const item = await mkItem('admin', 'NEG');
      await txn('admin', item.id, { transactionType: 'receipt', quantity: 8 });
      const r = await txn('admin', item.id, { transactionType: 'issue', quantity: 100 });
      expect(r.status).toBe(201);
      expect(await stockOf(item.id)).toBe(-92);
    });

    it('[KNOWN DEFECT] a negative quantity is accepted and inverts the effect', async () => {
      const item = await mkItem('admin', 'NEGQ');
      await txn('admin', item.id, { transactionType: 'receipt', quantity: 10 });
      expect((await txn('admin', item.id, { transactionType: 'receipt', quantity: -5 })).status).toBe(201);
      expect(await stockOf(item.id)).toBe(5);
      expect((await txn('admin', item.id, { transactionType: 'adjustment', quantity: -2 })).status).toBe(201);
      expect(await stockOf(item.id)).toBe(3);
    });

    it('[KNOWN DEFECT] a zero-quantity transaction is accepted and recorded', async () => {
      const item = await mkItem('admin', 'ZEROQ');
      expect((await txn('admin', item.id, { transactionType: 'receipt', quantity: 0 })).status).toBe(201);
      const rows = await h.q('SELECT COUNT(*) n FROM inventory_transactions WHERE item_id = ?', [item.id]);
      expect(rows[0].n).toBe(1);
    });

    it('[KNOWN DEFECT] a transfer only subtracts: there is no destination and nothing is credited', async () => {
      const item = await mkItem('admin', 'XFER', { warehouseId: whId });
      await txn('admin', item.id, { transactionType: 'receipt', quantity: 20 });
      const r = await txn('admin', item.id, { transactionType: 'transfer', quantity: 7, warehouseId: whId });
      expect(r.status).toBe(201);
      expect(await stockOf(item.id)).toBe(13);
      const totals = await h.q(
        "SELECT SUM(CASE WHEN transaction_type = 'transfer' THEN -quantity ELSE quantity END) s FROM inventory_transactions WHERE item_id = ?",
        [item.id]
      );
      expect(Number(totals[0].s)).toBe(13); // no matching credit row exists anywhere
    });

    it('[KNOWN BROKEN] an unknown transaction type is a 500 with the raw database message', async () => {
      const item = await mkItem('admin', 'BADTYPE');
      const r = await txn('admin', item.id, { transactionType: 'bogus', quantity: 1 });
      expect(r.status).toBe(500);
      expect(r.body.message).toBe("Data truncated for column 'transaction_type' at row 1");
      expect(await stockOf(item.id)).toBe(0);
    });

    it('[as-is] a missing quantity is a 422', async () => {
      const item = await mkItem('admin', 'NOQTY');
      const r = await txn('admin', item.id, { transactionType: 'receipt' });
      expect(r.status).toBe(422);
      expect(r.body).toEqual({
        success: false,
        message: 'Validation failed',
        errors: [{ field: 'quantity', message: 'InventoryTransaction.quantity cannot be null' }],
      });
      h.expectShape('error.validation', r.body);
    });

    it('[KNOWN BROKEN] a non-numeric quantity is a 500', async () => {
      const item = await mkItem('admin', 'STRQTY');
      const r = await txn('admin', item.id, { transactionType: 'receipt', quantity: 'abc' });
      expect(r.status).toBe(500);
      expect(r.body.message).toBe("Incorrect decimal value: 'abc' for column 'quantity' at row 1");
    });

    it('[KNOWN BROKEN] listing an item\'s transactions is a 500 (paranoid model, table has no deleted_at)', async () => {
      const item = await mkItem('admin', 'TXNLIST');
      await txn('admin', item.id, { transactionType: 'receipt', quantity: 1 });
      const r = await h.as('admin', 'get', `/inventory/items/${item.id}/transactions`);
      expect(r.status).toBe(500);
      expect(r.body.success).toBe(false);
      expect(r.body.message).toBe("Unknown column 'InventoryTransaction.deleted_at' in 'where clause'");
    });
  });

  // ── warehouses ────────────────────────────────────────────────────────────
  describe('warehouses', () => {
    it('[as-is] create returns 201 and the row', async () => {
      const r = await h.as('admin', 'post', '/inventory/warehouses', {
        warehouseCode: `GLD-WH-NEW-${run}`, warehouseName: 'GLD New', city: 'X',
      });
      expect(r.status).toBe(201);
      expect(r.body.message).toBe('Warehouse created');
      expect(r.body.data.companyId).toBe(companyA);
      expect(r.body.data.isActive).toBe(true);
      h.expectShape('warehouse.create.response', r.body);
    });

    it('[as-is] list is the company\'s active warehouses ordered by name', async () => {
      await h.q("UPDATE warehouses SET is_active = 0 WHERE warehouse_code = ?", [`GLD-WH-NEW-${run}`]);
      const r = await h.as('admin', 'get', '/inventory/warehouses');
      expect(r.status).toBe(200);
      const names = r.body.data.map((w) => w.warehouseName);
      expect(names).toContain(`GLD Warehouse ${run}`);
      expect(names).not.toContain('GLD New'); // inactive hidden
      expect([...names].sort((a, b) => a.localeCompare(b))).toEqual(names);
      expect(r.body.data.every((w) => w.companyId === companyA)).toBe(true);
      h.expectShape('warehouse.list.response', r.body);
    });

    it('[as-is] another company does not see the warehouses', async () => {
      const r = await h.as('otherAdmin', 'get', '/inventory/warehouses');
      expect(r.body.data.map((w) => w.warehouseName)).not.toContain(`GLD Warehouse ${run}`);
    });
  });

  // ── stats ─────────────────────────────────────────────────────────────────
  describe('stats', () => {
    it('[KNOWN BROKEN] GET /inventory/stats is a 500 (Op.col is not a function) — it has never worked', async () => {
      const r = await h.as('admin', 'get', '/inventory/stats');
      expect(r.status).toBe(500);
      expect(r.body.success).toBe(false);
      expect(r.body.message).toBe('Op.col is not a function');
    });
  });

  // ── legacy dashboard queries over inventory_items ─────────────────────────
  describe('dashboard', () => {
    const setItem = (id, fields) => {
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      return h.q(`UPDATE inventory_items SET ${sets} WHERE id = ?`, [...Object.values(fields), id]);
    };

    it('[as-is] /dashboard/stats counts active, non-deleted items of the company', async () => {
      const [{ n }] = await h.q(
        'SELECT COUNT(*) n FROM inventory_items WHERE company_id = ? AND deleted_at IS NULL AND is_active = 1',
        [companyA]
      );
      const r = await h.as('admin', 'get', '/dashboard/stats');
      expect(r.status).toBe(200);
      expect(r.body.data.erp.inventoryItems).toBe(n);
      expect(typeof r.body.data.erp.inventoryItems).toBe('number');
      h.expectShape('dashboard.stats.erp', r.body.data.erp);
    });

    it('[as-is] /dashboard/stats excludes inactive and soft-deleted items', async () => {
      const before = (await h.as('admin', 'get', '/dashboard/stats')).body.data.erp.inventoryItems;
      const a = await mkItem('admin', 'DASH-ACTIVE');
      const b = await mkItem('admin', 'DASH-INACTIVE');
      await setItem(b.id, { is_active: 0 });
      const c = await mkItem('admin', 'DASH-DELETED');
      await h.as('admin', 'delete', `/inventory/items/${c.id}`);
      const after = (await h.as('admin', 'get', '/dashboard/stats')).body.data.erp.inventoryItems;
      expect(after - before).toBe(1);
      expect(a.id).toBeTruthy();
    });

    describe('inventoryAlerts (current_stock <= reorder_level, tracked, not deleted)', () => {
      const ids = {};
      let alerts;

      beforeAll(async () => {
        const mk = async (key, fields) => {
          const item = await mkItem('admin', `ALERT-${key}`);
          ids[key] = item.id;
          await setItem(item.id, fields);
        };
        await mk('LOW', { current_stock: 5, reorder_level: 10 });
        await mk('AT', { current_stock: 10, reorder_level: 10 });
        await mk('ABOVE', { current_stock: 11, reorder_level: 10 });
        await mk('UNTRACKED', { current_stock: 1, reorder_level: 10, is_tracked: 0 });
        await mk('INACTIVE', { current_stock: 1, reorder_level: 10, is_active: 0 });
        await mk('DELETED', { current_stock: 1, reorder_level: 10 });
        await h.as('admin', 'delete', `/inventory/items/${ids.DELETED}`);
        await mk('NEGATIVE', { current_stock: -3, reorder_level: 0 });
        const res = await h.as('admin', 'get', '/dashboard/erp');
        expect(res.status).toBe(200);
        alerts = res.body.data.inventoryAlerts;
      });

      const namesOf = (rows) => rows.map((r) => r.item_name);

      it('[as-is] includes items below and exactly at the reorder level', () => {
        expect(namesOf(alerts)).toEqual(expect.arrayContaining(['Golden ALERT-LOW', 'Golden ALERT-AT']));
      });

      it('[as-is] excludes items above the level, untracked and soft-deleted items', () => {
        const n = namesOf(alerts);
        expect(n).not.toContain('Golden ALERT-ABOVE');
        expect(n).not.toContain('Golden ALERT-UNTRACKED');
        expect(n).not.toContain('Golden ALERT-DELETED');
      });

      it('[as-is] an INACTIVE item still alerts (the query does not look at is_active)', () => {
        expect(namesOf(alerts)).toContain('Golden ALERT-INACTIVE');
      });

      it('[as-is] negative stock alerts', () => {
        expect(namesOf(alerts)).toContain('Golden ALERT-NEGATIVE');
      });

      it('[as-is] each alert row has exactly item_name, current_stock, reorder_level', () => {
        expect(alerts.length).toBeGreaterThan(0); // the query swallows errors → guard against a silently empty list
        for (const row of alerts) {
          expect(Object.keys(row).sort()).toEqual(['current_stock', 'item_name', 'reorder_level']);
        }
        h.expectShape('dashboard.erp.inventoryAlerts.row', alerts[0]);
      });

      it('[as-is] the list is capped at 10 rows', async () => {
        for (let n = 0; n < 12; n += 1) {
          const item = await mkItem('admin', `ALERT-CAP${n}`);
          await setItem(item.id, { current_stock: 0, reorder_level: 5 });
        }
        const res = await h.as('admin', 'get', '/dashboard/erp');
        expect(res.body.data.inventoryAlerts).toHaveLength(10);
      });

      it('[as-is] another company sees none of these alerts', async () => {
        const res = await h.as('otherAdmin', 'get', '/dashboard/erp');
        const n = namesOf(res.body.data.inventoryAlerts);
        expect(n.filter((x) => x.startsWith('Golden ALERT'))).toHaveLength(0);
      });
    });
  });
});
