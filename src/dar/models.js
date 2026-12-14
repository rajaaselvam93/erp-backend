/**
 * Sequelize models for the DAR domain. Defined on the shared ERP connection but
 * kept out of src/models/index.js so the generic ERP stays untouched.
 */
const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const base = {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  uuid: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, allowNull: false },
  companyId: { type: DataTypes.UUID },
};
const stamps = { createdBy: { type: DataTypes.UUID } };
const options = (tableName) => ({ tableName, underscored: true, timestamps: true, paranoid: true });

const Plantation = sequelize.define(
  'DarPlantation',
  {
    ...base,
    plantationCode: { type: DataTypes.STRING(50), allowNull: false },
    plantationName: { type: DataTypes.STRING(255), allowNull: false },
    region: DataTypes.STRING(100),
    province: DataTypes.STRING(100),
    municipality: DataTypes.STRING(100),
    totalAreaHa: DataTypes.DECIMAL(12, 2),
    gpsLatitude: DataTypes.DECIMAL(10, 7),
    gpsLongitude: DataTypes.DECIMAL(10, 7),
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    ...stamps,
  },
  options('dar_plantations')
);

const District = sequelize.define(
  'DarDistrict',
  {
    ...base,
    districtCode: { type: DataTypes.STRING(50), allowNull: false },
    districtName: { type: DataTypes.STRING(255), allowNull: false },
    plantationId: { type: DataTypes.INTEGER, allowNull: false },
    totalAreaHa: DataTypes.DECIMAL(12, 2),
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    ...stamps,
  },
  options('dar_districts')
);

const Block = sequelize.define(
  'DarBlock',
  {
    ...base,
    blockCode: { type: DataTypes.STRING(50), allowNull: false },
    blockName: { type: DataTypes.STRING(255), allowNull: false },
    districtId: { type: DataTypes.INTEGER, allowNull: false },
    totalAreaHa: DataTypes.DECIMAL(12, 2),
    isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    ...stamps,
  },
  options('dar_blocks')
);

const Lot = sequelize.define(
  'DarLot',
  {
    ...base,
    lotCode: { type: DataTypes.STRING(50), allowNull: false },
    lotName: { type: DataTypes.STRING(255), allowNull: false },
    blockId: { type: DataTypes.INTEGER, allowNull: false },
    totalAreaHectares: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
    cropVariety: DataTypes.STRING(100),
    plantingDate: DataTypes.DATEONLY,
    expectedHarvestDate: DataTypes.DATEONLY,
    status: { type: DataTypes.ENUM('active', 'inactive'), allowNull: false, defaultValue: 'active' },
    gpsLatitude: DataTypes.DECIMAL(10, 7),
    gpsLongitude: DataTypes.DECIMAL(10, 7),
    version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    ...stamps,
  },
  options('dar_lots')
);

const Worker = sequelize.define(
  'DarWorker',
  {
    ...base,
    workerCode: { type: DataTypes.STRING(50), allowNull: false },
    fullName: { type: DataTypes.STRING(255), allowNull: false },
    role: {
      type: DataTypes.ENUM('field_worker', 'supervisor', 'manager'),
      allowNull: false,
      defaultValue: 'field_worker',
    },
    assignedBlockId: DataTypes.INTEGER,
    userId: DataTypes.UUID,
    phoneNumber: DataTypes.STRING(30),
    employmentDate: DataTypes.DATEONLY,
    status: { type: DataTypes.ENUM('active', 'inactive'), allowNull: false, defaultValue: 'active' },
    ...stamps,
  },
  options('dar_workers')
);

const Equipment = sequelize.define(
  'DarEquipment',
  {
    ...base,
    equipmentCode: { type: DataTypes.STRING(50), allowNull: false },
    name: { type: DataTypes.STRING(255), allowNull: false },
    type: { type: DataTypes.STRING(100), allowNull: false },
    brand: DataTypes.STRING(100),
    model: DataTypes.STRING(100),
    serialNumber: DataTypes.STRING(100),
    assignedBlockId: DataTypes.INTEGER,
    status: {
      type: DataTypes.ENUM('available', 'in_use', 'maintenance', 'retired'),
      allowNull: false,
      defaultValue: 'available',
    },
    purchaseDate: DataTypes.DATEONLY,
    lastServiceDate: DataTypes.DATEONLY,
    notes: DataTypes.TEXT,
    ...stamps,
  },
  options('dar_equipment')
);

const approvalStatus = {
  type: DataTypes.ENUM('draft', 'submitted', 'supervisor_approved', 'manager_approved', 'rejected'),
  allowNull: false,
};

const Activity = sequelize.define(
  'DarActivity',
  {
    ...base,
    activityCode: DataTypes.STRING(30),
    lotId: { type: DataTypes.INTEGER, allowNull: false },
    activityType: { type: DataTypes.STRING(50), allowNull: false },
    activityCategory: { type: DataTypes.STRING(30), allowNull: false },
    dateTime: { type: DataTypes.DATE, allowNull: false },
    areaCovered: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
    quantity: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
    laborCount: { type: DataTypes.INTEGER, allowNull: false },
    durationHours: { type: DataTypes.DECIMAL(5, 2), allowNull: false },
    gpsLatitude: { type: DataTypes.DECIMAL(10, 7), allowNull: false },
    gpsLongitude: { type: DataTypes.DECIMAL(10, 7), allowNull: false },
    photoPath: { type: DataTypes.STRING(500), allowNull: false },
    remarks: DataTypes.TEXT,
    equipmentUsed: DataTypes.STRING(255),
    approvalStatus: { ...approvalStatus, defaultValue: 'draft' },
    rejectionReason: DataTypes.TEXT,
    submittedAt: DataTypes.DATE,
    ...stamps,
  },
  options('dar_activities')
);

const Harvest = sequelize.define(
  'DarHarvest',
  {
    ...base,
    harvestCode: DataTypes.STRING(30),
    lotId: { type: DataTypes.INTEGER, allowNull: false },
    harvestDate: { type: DataTypes.DATEONLY, allowNull: false },
    numberOfBunches: { type: DataTypes.INTEGER, allowNull: false },
    totalWeight: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
    avgWeight: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
    rejectionRate: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 0 },
    rejectedWeight: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
    harvestTeamSize: DataTypes.INTEGER,
    supervisorId: DataTypes.UUID,
    photoPath: DataTypes.STRING(500),
    remarks: DataTypes.TEXT,
    approvalStatus: { ...approvalStatus, defaultValue: 'submitted' },
    rejectionReason: DataTypes.TEXT,
    ...stamps,
  },
  options('dar_harvests')
);

// ─── Governance (append-only) ────────────────────────────────────────────────

const Approval = sequelize.define(
  'DarApproval',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    companyId: DataTypes.UUID,
    resourceType: { type: DataTypes.ENUM('activity', 'harvest'), allowNull: false },
    resourceId: { type: DataTypes.INTEGER, allowNull: false },
    approverId: { type: DataTypes.UUID, allowNull: false },
    level: { type: DataTypes.INTEGER, allowNull: false },
    levelName: { type: DataTypes.STRING(30), allowNull: false },
    status: { type: DataTypes.ENUM('approved', 'rejected'), allowNull: false },
    remarks: DataTypes.TEXT,
    actionedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  },
  { tableName: 'dar_approvals', underscored: true, timestamps: true, updatedAt: false, paranoid: false }
);

const LotAreaChange = sequelize.define(
  'DarLotAreaChange',
  {
    ...{ id: base.id, uuid: base.uuid, companyId: base.companyId },
    lotId: { type: DataTypes.INTEGER, allowNull: false },
    oldAreaHectares: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
    newAreaHectares: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
    changeReason: { type: DataTypes.TEXT, allowNull: false },
    status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), allowNull: false, defaultValue: 'pending' },
    versionBefore: { type: DataTypes.INTEGER, allowNull: false },
    versionAfter: DataTypes.INTEGER,
    requestedBy: { type: DataTypes.UUID, allowNull: false },
    decidedBy: DataTypes.UUID,
    decidedAt: DataTypes.DATE,
    decisionRemarks: DataTypes.TEXT,
  },
  { tableName: 'dar_lot_area_changes', underscored: true, timestamps: true, paranoid: false }
);

// MFA state, one row per user who has started enrolment. The secret is stored
// encrypted; only src/dar/mfa/ reads or writes this table.
const UserMfa = sequelize.define(
  'DarUserMfa',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    userId: { type: DataTypes.UUID, allowNull: false },
    secretEncrypted: { type: DataTypes.TEXT, allowNull: false },
    confirmedAt: DataTypes.DATE,
    lastUsedStep: DataTypes.BIGINT,
    failedAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    lockedUntil: DataTypes.DATE,
    recoveryCodes: DataTypes.JSON,
  },
  { tableName: 'dar_user_mfa', underscored: true, timestamps: true, paranoid: false }
);

// ─── Associations ────────────────────────────────────────────────────────────

Plantation.hasMany(District, { foreignKey: 'plantationId', as: 'districts' });
District.belongsTo(Plantation, { foreignKey: 'plantationId', as: 'plantation' });
District.hasMany(Block, { foreignKey: 'districtId', as: 'blocks' });
Block.belongsTo(District, { foreignKey: 'districtId', as: 'district' });
Block.hasMany(Lot, { foreignKey: 'blockId', as: 'lots' });
Lot.belongsTo(Block, { foreignKey: 'blockId', as: 'block' });

Worker.belongsTo(Block, { foreignKey: 'assignedBlockId', as: 'block' });
Equipment.belongsTo(Block, { foreignKey: 'assignedBlockId', as: 'block' });

Activity.belongsTo(Lot, { foreignKey: 'lotId', as: 'lot' });
Lot.hasMany(Activity, { foreignKey: 'lotId', as: 'activities' });
Harvest.belongsTo(Lot, { foreignKey: 'lotId', as: 'lot' });
Lot.hasMany(Harvest, { foreignKey: 'lotId', as: 'harvests' });

// Approval ledger rows point at either table, so there is no FK constraint;
// the association scope keeps each side to its own rows.
Activity.hasMany(Approval, {
  foreignKey: 'resourceId',
  constraints: false,
  scope: { resourceType: 'activity' },
  as: 'approvals',
});
Harvest.hasMany(Approval, {
  foreignKey: 'resourceId',
  constraints: false,
  scope: { resourceType: 'harvest' },
  as: 'approvals',
});

Lot.hasMany(LotAreaChange, { foreignKey: 'lotId', as: 'areaChanges' });
LotAreaChange.belongsTo(Lot, { foreignKey: 'lotId', as: 'lot' });

// Lot → Block → District → Plantation, for joining a record up to its location.
const LOT_HIERARCHY_INCLUDE = [
  {
    model: Lot,
    as: 'lot',
    include: [
      {
        model: Block,
        as: 'block',
        include: [{ model: District, as: 'district', include: [{ model: Plantation, as: 'plantation' }] }],
      },
    ],
  },
];

module.exports = {
  sequelize,
  Plantation,
  District,
  Block,
  Lot,
  Worker,
  Equipment,
  Activity,
  Harvest,
  Approval,
  LotAreaChange,
  UserMfa,
  LOT_HIERARCHY_INCLUDE,
  // Activities also carry their approval history. `separate` runs it as its own
  // query so paging and counts are not distorted by a one-to-many join.
  ACTIVITY_INCLUDE: [
    ...LOT_HIERARCHY_INCLUDE,
    { model: Approval, as: 'approvals', separate: true, order: [['id', 'ASC']] },
  ],
};
