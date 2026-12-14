/**
 * Explicit snake_case serializers — the wire format the mobile app parses.
 * Nothing here relies on a model's toJSON(), so a new column can never leak
 * into a response by accident.
 */
const { ERP_ROLE_MAP, DAR_ROLES, PERMISSIONS_BY_ROLE, ROLE_LABELS } = require('./constants');
const { num, iso, dateOnly } = require('./helpers');

// ─── Users ───────────────────────────────────────────────────────────────────

const metadataOf = (user) => {
  const raw = user.metadata;
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw;
};

const darRoleOf = (user) => {
  const override = metadataOf(user).darRole;
  if (override && PERMISSIONS_BY_ROLE[override]) return override;
  return ERP_ROLE_MAP[user.role?.slug] || DAR_ROLES.VIEWER;
};

const user = (u) => {
  const role = darRoleOf(u);
  const meta = metadataOf(u);
  const fullName = `${u.firstName || ''} ${u.lastName || ''}`.trim();
  return {
    id: u.id,
    uuid: u.id,
    username: u.email,
    email: u.email,
    full_name: fullName || u.email,
    role,
    // The ERP role id is a UUID; the app types role_id as an int, so it is
    // deliberately omitted rather than sent in a shape that would fail to parse.
    role_id: null,
    assigned_block_id: meta.assignedBlockId ?? null,
    assigned_district_id: meta.assignedDistrictId ?? null,
    assigned_plantation_id: meta.assignedPlantationId ?? null,
    is_active: u.status === 'active',
    mfa_enabled: Boolean(u.isTwoFactorEnabled),
    permissions: PERMISSIONS_BY_ROLE[role] || [],
    last_login: iso(u.lastLoginAt),
  };
};

const role = (value) => ({ id: value, value, name: ROLE_LABELS[value], label: ROLE_LABELS[value] });

// ─── Master data ─────────────────────────────────────────────────────────────

const plantation = (p) => ({
  id: p.id,
  uuid: p.uuid,
  plantation_id: p.plantationCode,
  plantation_name: p.plantationName,
  region: p.region,
  province: p.province,
  municipality: p.municipality,
  total_area_ha: num(p.totalAreaHa),
  gps_latitude: num(p.gpsLatitude),
  gps_longitude: num(p.gpsLongitude),
  is_active: p.isActive,
  districts: [],
});

const district = (d) => ({
  id: d.id,
  uuid: d.uuid,
  district_id: d.districtCode,
  district_name: d.districtName,
  plantation_id: d.plantationId,
  total_area_ha: num(d.totalAreaHa),
  is_active: d.isActive,
  blocks: [],
});

const block = (b) => ({
  id: b.id,
  uuid: b.uuid,
  block_id: b.blockCode,
  block_name: b.blockName,
  district_id: b.districtId,
  total_area_ha: num(b.totalAreaHa),
  is_active: b.isActive,
});

const lot = (l) => ({
  id: l.id,
  uuid: l.uuid,
  lot_id: l.lotCode,
  lot_name: l.lotName,
  block_id: l.blockId,
  total_area_hectares: num(l.totalAreaHectares),
  crop_variety: l.cropVariety,
  planting_date: dateOnly(l.plantingDate),
  expected_harvest_date: dateOnly(l.expectedHarvestDate),
  status: l.status,
  gps_latitude: num(l.gpsLatitude),
  gps_longitude: num(l.gpsLongitude),
  version: l.version,
  created_by: l.createdBy,
  created_at: iso(l.createdAt),
});

const worker = (w) => ({
  id: w.id,
  uuid: w.uuid,
  worker_id: w.workerCode,
  full_name: w.fullName,
  role: w.role,
  assigned_block_id: w.assignedBlockId,
  user_id: w.userId,
  phone_number: w.phoneNumber,
  employment_date: dateOnly(w.employmentDate),
  status: w.status,
});

const equipment = (e) => ({
  id: e.id,
  uuid: e.uuid,
  equipment_id: e.equipmentCode,
  name: e.name,
  type: e.type,
  brand: e.brand,
  model: e.model,
  serial_number: e.serialNumber,
  assigned_block_id: e.assignedBlockId,
  status: e.status,
  purchase_date: dateOnly(e.purchaseDate),
  last_service_date: dateOnly(e.lastServiceDate),
  notes: e.notes,
});

// ─── Transactions ────────────────────────────────────────────────────────────

/** Location columns resolved by walking lot → block → district → plantation. */
const locationOf = (record) => {
  const l = record.lot;
  const b = l?.block;
  const d = b?.district;
  const p = d?.plantation;
  return { l, b, d, p };
};

// One approve/reject decision (the app's ApprovalRecord).
const approval = (row) => ({
  id: String(row.id),
  activity_id: String(row.resourceId),
  approver_id: row.approverId,
  level: row.level,
  level_name: row.levelName,
  status: row.status,
  remarks: row.remarks,
  actioned_at: iso(row.actionedAt),
  created_at: iso(row.createdAt),
});

// One lot-area change request (mirrors the app's lot_area_history columns).
const lotAreaChange = (c) => ({
  id: c.id,
  uuid: c.uuid,
  lot_id: c.lotId,
  old_area_hectares: num(c.oldAreaHectares),
  new_area_hectares: num(c.newAreaHectares),
  change_reason: c.changeReason,
  changed_by: c.requestedBy,
  approved_by: c.status === 'approved' ? c.decidedBy : null,
  decided_by: c.decidedBy,
  approval_status: c.status,
  changed_at: iso(c.createdAt),
  decided_at: iso(c.decidedAt),
  decision_remarks: c.decisionRemarks,
  version_before: c.versionBefore,
  version_after: c.versionAfter,
});

const activity = (a) => {
  const { l, b, d, p } = locationOf(a);
  return {
    id: a.id,
    uuid: a.uuid,
    activity_id: a.activityCode,
    date_time: iso(a.dateTime),
    lot_id: a.lotId,
    lot_ref: l?.lotCode ?? null,
    total_area_hectares: num(l?.totalAreaHectares),
    block_ref: b?.blockCode ?? null,
    block_name: b?.blockName ?? null,
    district_ref: d?.districtCode ?? null,
    district_name: d?.districtName ?? null,
    plantation_ref: p?.plantationCode ?? null,
    plantation_name: p?.plantationName ?? null,
    activity_type: a.activityType,
    activity_category: a.activityCategory,
    area_covered: num(a.areaCovered),
    quantity: num(a.quantity),
    labor_count: a.laborCount,
    duration_hours: num(a.durationHours),
    gps_latitude: num(a.gpsLatitude),
    gps_longitude: num(a.gpsLongitude),
    photo_attachment: a.photoPath,
    remarks: a.remarks,
    equipment_used: a.equipmentUsed,
    approval_status: a.approvalStatus,
    rejection_reason: a.rejectionReason,
    submitted_at: iso(a.submittedAt),
    created_by: a.createdBy,
    created_at: iso(a.createdAt),
    updated_at: iso(a.updatedAt),
    approvals: (a.approvals || []).map(approval),
  };
};

const harvest = (h) => {
  const { l, b, d, p } = locationOf(h);
  const area = num(l?.totalAreaHectares);
  const weight = num(h.totalWeight);
  return {
    id: h.id,
    uuid: h.uuid,
    harvest_id: h.harvestCode,
    lot_id: h.lotId,
    lot_ref: l?.lotCode ?? null,
    total_area_hectares: area,
    // Yield per hectare = total_weight / lot area (BRD Annex B §4.3).
    yield_per_hectare: area > 0 ? Number((weight / area).toFixed(2)) : null,
    block_name: b?.blockName ?? null,
    district_name: d?.districtName ?? null,
    plantation_name: p?.plantationName ?? null,
    harvest_date: dateOnly(h.harvestDate),
    number_of_bunches: h.numberOfBunches,
    total_weight: weight,
    avg_weight: num(h.avgWeight),
    rejection_rate: num(h.rejectionRate),
    rejected_weight: num(h.rejectedWeight),
    harvest_team_size: h.harvestTeamSize,
    supervisor_id: h.supervisorId,
    photo_attachment: h.photoPath,
    remarks: h.remarks,
    approval_status: h.approvalStatus,
    rejection_reason: h.rejectionReason,
    created_by: h.createdBy,
    created_at: iso(h.createdAt),
    updated_at: iso(h.updatedAt),
  };
};

module.exports = {
  darRoleOf,
  user,
  role,
  plantation,
  district,
  block,
  lot,
  worker,
  equipment,
  approval,
  lotAreaChange,
  activity,
  harvest,
};
