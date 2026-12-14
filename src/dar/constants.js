/**
 * DAR domain constants — the backend's single source of truth for the activity
 * taxonomy, roles, permissions and validation thresholds.
 *
 * The mobile app mirrors these values (lib/core/config/enums.dart), so changing
 * a value here is a contract change.
 */

const intFromEnv = (name, fallback) => {
  const parsed = parseInt(process.env[name], 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

// ─── Roles ────────────────────────────────────────────────────────────────────

const DAR_ROLES = Object.freeze({
  SUPER_ADMIN: 'super_admin',
  ADMIN: 'admin',
  MANAGER: 'manager',
  SUPERVISOR: 'supervisor',
  FIELD_WORKER: 'field_worker',
  VIEWER: 'viewer',
});

// ERP role slug → DAR role. A user can be given a DAR role the ERP has no slug
// for (e.g. supervisor) via `users.metadata.darRole`, which wins over this map.
const ERP_ROLE_MAP = Object.freeze({
  'super-admin': DAR_ROLES.SUPER_ADMIN,
  admin: DAR_ROLES.ADMIN,
  manager: DAR_ROLES.MANAGER,
  supervisor: DAR_ROLES.SUPERVISOR,
  employee: DAR_ROLES.FIELD_WORKER,
  'field-worker': DAR_ROLES.FIELD_WORKER,
  viewer: DAR_ROLES.VIEWER,
});

const ROLE_LABELS = Object.freeze({
  super_admin: 'Super Admin',
  admin: 'Admin',
  manager: 'Manager',
  supervisor: 'Supervisor',
  field_worker: 'Field Worker',
  viewer: 'Viewer',
});

// ─── Permissions (resource:action, as the app expects them) ──────────────────

const PERMISSIONS_BY_ROLE = Object.freeze({
  super_admin: [
    'activities:read', 'activities:create', 'activities:update', 'activities:delete', 'activities:approve',
    'harvests:read', 'harvests:create', 'harvests:approve',
    'plantations:read', 'plantations:create', 'plantations:update',
    'lots:read', 'lots:create', 'lots:update', 'lots:upload',
    'workers:read', 'workers:create', 'workers:update',
    'equipment:read', 'equipment:create', 'equipment:update',
    'reports:view', 'dashboard:executive', 'dashboard:operational',
    'users:read', 'users:create', 'users:update', 'audit:read',
    'inventory:read', 'inventory:post', 'inventory:transfer', 'inventory:adjust',
  ],
  admin: [
    'activities:read', 'harvests:read', 'plantations:read', 'lots:read',
    'workers:read', 'workers:create', 'workers:update',
    'equipment:read', 'equipment:create', 'equipment:update',
    'reports:view', 'dashboard:operational',
    'users:read', 'users:create', 'users:update', 'audit:read',
    'inventory:read',
    'attendance:team', 'org:read', 'org:manage',
  ],
  manager: [
    'activities:read', 'activities:approve', 'harvests:read', 'harvests:approve',
    'plantations:read', 'plantations:create', 'plantations:update',
    'lots:read', 'lots:update',
    'workers:read', 'workers:create', 'workers:update',
    'equipment:read',
    'reports:view', 'dashboard:executive', 'dashboard:operational',
    'users:read', 'audit:read',
    'inventory:read',
    'attendance:self', 'attendance:team', 'attendance:decide', 'org:read', 'org:manage',
  ],
  supervisor: [
    'activities:read', 'activities:approve', 'harvests:read', 'harvests:create',
    'lots:read', 'workers:read', 'equipment:read',
    'reports:view', 'dashboard:operational',
    'attendance:self', 'attendance:team', 'attendance:decide', 'org:read',
  ],
  field_worker: [
    'activities:read', 'activities:create', 'activities:update',
    'harvests:read', 'harvests:create', 'lots:read', 'equipment:read',
    'attendance:self',
  ],
  viewer: [
    'activities:read', 'harvests:read', 'lots:read',
    'reports:view', 'dashboard:executive', 'dashboard:operational',
  ],
});

// Approval permissions exist but are granted to NO role yet: which role is the level-2 approver is an
// open decision (INV-F4). Until it is made, no adjustment can be approved (fail closed).
const INVENTORY_APPROVER_PERMISSIONS = Object.freeze({ 1: 'inventory:approve_l1', 2: 'inventory:approve_l2' });

// ─── Activity taxonomy (BRD Annex B §5 — controlled values, no free text) ────

const ACTIVITY_TYPES = Object.freeze({
  // Plant care
  fertilization: 'plant_care',
  de_leafing: 'plant_care',
  pest_control: 'plant_care',
  weeding: 'plant_care',
  // Fruit care
  bagging: 'fruit_care',
  de_budding: 'fruit_care',
  propping: 'fruit_care',
  fruit_pruning: 'fruit_care',
  // Harvest
  cutting: 'harvest',
  hauling: 'harvest',
  packing: 'harvest',
  // Maintenance
  irrigation: 'maintenance',
  drainage_cleaning: 'maintenance',
  road_maintenance: 'maintenance',
  equipment_maintenance: 'maintenance',
});

const APPROVAL_STATUSES = Object.freeze([
  'draft',
  'submitted',
  'supervisor_approved',
  'manager_approved',
  'rejected',
]);

const EQUIPMENT_STATUSES = Object.freeze(['available', 'in_use', 'maintenance', 'retired']);
const WORKER_ROLES = Object.freeze(['field_worker', 'supervisor', 'manager']);

// ─── Validation thresholds ───────────────────────────────────────────────────

// Timestamps are stored in UTC, but "today" / "this month" must mean the
// plantation's calendar day. Default is UTC+8 (Philippines); override with
// DAR_UTC_OFFSET_MINUTES (may be negative).
const offsetFromEnv = () => {
  const parsed = parseInt(process.env.DAR_UTC_OFFSET_MINUTES, 10);
  return Number.isFinite(parsed) && Math.abs(parsed) <= 14 * 60 ? parsed : 480;
};

// Records counted by dashboards and reports: everything in the pipeline except
// drafts (not yet submitted) and rejections.
const COUNTED_STATUSES = Object.freeze(['submitted', 'supervisor_approved', 'manager_approved']);

const CATEGORY_LABELS = Object.freeze({
  plant_care: 'Plant Care',
  fruit_care: 'Fruit Care',
  harvest: 'Harvest',
  maintenance: 'Maintenance',
});

const RULES = Object.freeze({
  utcOffsetMinutes: offsetFromEnv(),
  bulkMaxRows: 5000,
  bulkMaxBytes: 5 * 1024 * 1024,
  bulkMaxReportedErrors: 500,
  reportMaxDays: 366,
  // No backdating beyond this many days (BRD Annex B §6.3).
  maxBackdateDays: intFromEnv('DAR_MAX_BACKDATE_DAYS', 3),
  // Same lot + same activity within this window is a duplicate (BRD §6.4).
  duplicateWindowMinutes: intFromEnv('DAR_DUPLICATE_WINDOW_MINUTES', 60),
  // Device clocks drift; allow a small amount of "future".
  futureToleranceMinutes: 5,
  maxPageSize: 500,
  defaultPageSize: 20,
});

module.exports = {
  INVENTORY_APPROVER_PERMISSIONS,
  DAR_ROLES,
  ERP_ROLE_MAP,
  ROLE_LABELS,
  PERMISSIONS_BY_ROLE,
  ACTIVITY_TYPES,
  APPROVAL_STATUSES,
  EQUIPMENT_STATUSES,
  WORKER_ROLES,
  COUNTED_STATUSES,
  CATEGORY_LABELS,
  RULES,
};
