/**
 * DAR API, mounted at /api/v1/dar.
 *
 * It lives in its own namespace because the mobile contract (snake_case JSON,
 * numeric ids, resource:action permissions, username login) differs from the
 * generic ERP API that the web frontend depends on. Point the app at it with
 *   --dart-define=BASE_URL=http://<host>:5000/api/v1/dar
 */
const express = require('express');

const { authLimiter } = require('../middleware/rateLimiter.middleware');
const { handle, ok } = require('./helpers');
const {
  darAuth,
  sessionAuth,
  enrollAuth,
  requirePermission: can,
  darLimiter,
  refreshLimiter,
  acceptPhoto,
  darErrorHandler,
} = require('./middleware');
const mfa = require('./mfa/controller');
const auth = require('./controllers/auth.controller');
const master = require('./controllers/master.controller');
const activities = require('./controllers/activity.controller');
const harvests = require('./controllers/harvest.controller');
const lotArea = require('./controllers/lotArea.controller');
const bulk = require('./controllers/bulk.controller');
const dashboard = require('./controllers/dashboard.controller');
const reports = require('./controllers/report.controller');
const inventory = require('./inventory/controller');
const attendance = require('./attendance/controller');
const lotStock = require('./inventory/lotController');
const notifications = require('./notifications');

const router = express.Router();
router.use(darLimiter);

router.get('/health', (req, res) =>
  ok(res, { service: 'dar-api', timestamp: new Date().toISOString() }, 'DAR API is running')
);

// ─── Auth ────────────────────────────────────────────────────────────────────
router.post('/auth/login', authLimiter, handle(auth.login));
router.post('/auth/refresh', refreshLimiter, handle(auth.refresh));
router.post('/auth/logout', darAuth, handle(auth.logout));
router.get('/auth/profile', darAuth, handle(auth.profile));
router.put('/auth/change-password', darAuth, handle(auth.changePassword));

// ─── Multi-factor authentication (TOTP) ──────────────────────────────────────
// Sign-in step two: the mfa_token from /auth/login plus a code or recovery code.
router.post('/auth/mfa/verify', authLimiter, handle(mfa.verify));
// Enrolment. setup/confirm accept an ordinary session or the enrolment token
// that login gives a user whose role must enrol before getting a session.
router.post('/auth/mfa/setup', authLimiter, enrollAuth, handle(mfa.setup));
router.post('/auth/mfa/confirm', authLimiter, enrollAuth, handle(mfa.confirm));
router.get('/auth/mfa/status', sessionAuth, handle(mfa.status));
// Changing or removing MFA needs a fully MFA-verified session AND a current code.
router.post('/auth/mfa/disable', authLimiter, darAuth, handle(mfa.disable));
router.post('/auth/mfa/recovery-codes', authLimiter, darAuth, handle(mfa.regenerateRecoveryCodes));

// Everything below needs a valid session.
router.use(darAuth);

// ─── Users (read-only) ───────────────────────────────────────────────────────
// Static segments first so they are never mistaken for an :id.
router.get('/users/roles', can('users:read'), handle(auth.listRoles));
router.get('/users/audit-logs', can('audit:read'), handle(auth.listAuditLogs));
router.get('/users', can('users:read'), handle(auth.listUsers));
// An administrator clears another user's MFA (e.g. a lost phone).
router.delete('/users/:id/mfa', can('users:update'), handle(mfa.adminReset));

// ─── Master data ─────────────────────────────────────────────────────────────
const mountMaster = (path, entity, perms) => {
  router.get(`/master/${path}`, can(perms.read), handle(entity.list));
  router.post(`/master/${path}`, can(perms.create), handle(entity.create));
  router.get(`/master/${path}/:id`, can(perms.read), handle(entity.get));
  router.put(`/master/${path}/:id`, can(perms.update), handle(entity.update));
};

mountMaster('plantations', master.plantations, {
  read: 'plantations:read', create: 'plantations:create', update: 'plantations:update',
});
mountMaster('districts', master.districts, {
  read: 'plantations:read', create: 'plantations:create', update: 'plantations:update',
});
mountMaster('blocks', master.blocks, {
  read: 'plantations:read', create: 'plantations:create', update: 'plantations:update',
});
mountMaster('lots', master.lots, { read: 'lots:read', create: 'lots:create', update: 'lots:update' });
mountMaster('workers', master.workers, {
  read: 'workers:read', create: 'workers:create', update: 'workers:update',
});
mountMaster('equipment', master.equipment, {
  read: 'equipment:read', create: 'equipment:create', update: 'equipment:update',
});
router.patch('/master/equipment/:id/status', can('equipment:update'), handle(master.setEquipmentStatus));

// Lot area is governed: a change is requested, then decided by a second person.
router.get('/master/lots/:id/area', can('lots:read'), handle(lotArea.history));
router.put('/master/lots/:id/area', can('lots:update'), handle(lotArea.request));
router.post('/master/lots/:id/area/:changeId/decision', can('lots:update'), handle(lotArea.decide));

// Bulk lot upload (CSV or .xlsx): validated in full, imported all-or-nothing.
router.get('/master/lots/bulk-upload/template', can('lots:upload'), handle(bulk.template));
router.post('/master/lots/bulk-upload', can('lots:upload'), bulk.acceptFile, handle(bulk.upload));

// ─── Activities ──────────────────────────────────────────────────────────────
router.get('/activities', can('activities:read'), handle(activities.list));
router.post('/activities', can('activities:create'), acceptPhoto, activities.create);
router.get('/activities/:id', can('activities:read'), handle(activities.get));
router.post('/activities/:id/submit', can('activities:create', 'activities:approve'), handle(activities.submit));
router.post('/activities/:id/approve', can('activities:approve'), handle(activities.approve));

// ─── Harvests ────────────────────────────────────────────────────────────────
router.get('/harvests', can('harvests:read'), handle(harvests.list));
router.post('/harvests', can('harvests:create'), acceptPhoto, harvests.create);
router.get('/harvests/:id', can('harvests:read'), handle(harvests.get));
router.post('/harvests/:id/approve', can('harvests:approve'), handle(harvests.approve));

// ─── Dashboards ──────────────────────────────────────────────────────────────
router.get('/dashboard/executive', can('dashboard:executive'), handle(dashboard.executive));
router.get('/dashboard/operational', can('dashboard:operational'), handle(dashboard.operational));

// ─── Reports (JSON, or ?format=csv|xlsx) ─────────────────────────────────────
router.get('/reports/daily-dar', can('reports:view'), handle(reports.dailyDar));
router.get('/reports/productivity', can('reports:view'), handle(reports.productivity));
router.get('/reports/harvest', can('reports:view'), handle(reports.harvest));
router.get('/reports/labor', can('reports:view'), handle(reports.labor));

// ─── Inventory ───────────────────────────────────────────────────────────────
// Ledger-backed stock. Writes are idempotent on client_txn_id and ownership is enforced server-side.
// Approvals (level 1/2) are granted to no role until the approver decision (INV-F4) is made.
router.get('/inventory/warehouses', can('inventory:read'), inventory.listWarehouses);
router.get('/inventory/items', can('inventory:read'), inventory.listItems);
router.get('/inventory/items/:id', can('inventory:read'), inventory.getItem);
router.get('/inventory/stock', can('inventory:read'), inventory.listStock);
router.get('/inventory/movements', can('inventory:read'), inventory.listMovements);
router.post('/inventory/movements', can('inventory:post'), inventory.postMovement);
router.get('/inventory/alerts', can('inventory:read'), inventory.alerts);
router.get('/inventory/reconcile', can('inventory:read'), inventory.reconcile);
router.get('/inventory/adjustments', can('inventory:read'), inventory.listAdjustments);
router.post('/inventory/adjustments', can('inventory:adjust'), inventory.requestAdjustment);
router.post('/inventory/adjustments/:id/decision', can('inventory:approve_l1', 'inventory:approve_l2'), inventory.decideAdjustment);
router.get('/inventory/transfers', can('inventory:read'), inventory.listTransfers);
router.post('/inventory/transfers', can('inventory:transfer'), inventory.dispatchTransfer);
router.get('/inventory/transfers/:id', can('inventory:read'), inventory.getTransfer);
router.post('/inventory/transfers/:id/receive', can('inventory:transfer'), inventory.receiveTransfer);
router.post('/inventory/transfers/:id/cancel', can('inventory:transfer'), inventory.cancelTransfer);
// Permission is checked inside: stock-used discards (field workers) need none, the other kinds need an inventory write permission.
router.post('/inventory/outbox/discards', inventory.recordDiscard);

// Lot stock and stock requests. Who may do what is decided from the DAR role inside the service (the permission
// matrix is intentionally unchanged); every signed-in DAR user may reach these routes.
router.get('/inventory/lot-stock', lotStock.listBalances);
router.get('/inventory/lot-items', lotStock.listItems);
router.get('/inventory/lots', lotStock.listLots);
router.post('/inventory/lot-stock/use', lotStock.useStock);
router.post('/inventory/lot-stock/receive', lotStock.receiveStock);
router.post('/inventory/lot-stock/return', lotStock.returnStock);
router.get('/inventory/requests', lotStock.listRequests);
router.post('/inventory/requests', lotStock.createRequest);
router.post('/inventory/requests/:id/decision', lotStock.decideRequest);

// ─── My notifications ────────────────────────────────────────────────────────
router.get('/notifications', handle(notifications.list));
router.post('/notifications/read-all', handle(notifications.markAllRead));
router.post('/notifications/:id/read', handle(notifications.markRead));

// ─── Attendance ──────────────────────────────────────────────────────────────
// Check-in is refused (never guessed) until a plantation has an approved geofence centre and the GPS accuracy
// tolerance is set. Hierarchy is enforced here; a reader with no hierarchy rows sees nobody.
router.get('/attendance/config', can('attendance:self'), attendance.config);
router.post('/attendance/check-in', can('attendance:self'), attendance.checkIn);
router.post('/attendance/check-out', can('attendance:self'), attendance.checkOut);
router.get('/attendance/me', can('attendance:self'), attendance.listMine);
router.get('/attendance', can('attendance:team'), attendance.listScoped);
router.get('/attendance/:id', can('attendance:team', 'attendance:self'), attendance.getOne);
router.post('/attendance/:id/missed-checkout', can('attendance:self'), attendance.submitMissedCheckout);
router.post('/work-reports', can('attendance:self'), attendance.submitWorkReport);
router.get('/missed-checkout-requests', can('attendance:team', 'attendance:self'), attendance.listMissed);
router.post('/missed-checkout-requests/:id/decision', can('attendance:decide'), attendance.decideMissedCheckout);
router.get('/org/hierarchy', can('org:read'), attendance.orgHierarchy);
router.put('/org/members/:userId', can('org:manage'), attendance.reassign);

router.use(darErrorHandler);

module.exports = router;
