/**
 * Optional DEV-ONLY seed for the DAR API: a small plantation hierarchy plus one
 * demo user per DAR role, so the API (and the mobile app) can be exercised end
 * to end without hand-entering master data.
 *
 *   npm run seed:dar-demo         create (idempotent)
 *   npm run seed:dar-demo:undo    remove everything this script created
 *
 * Everything it creates is tagged `DEMO-` / `demo.` so the undo is exact and
 * never touches real data. It is NOT part of `npm run seed`, and must never be
 * run against production.
 *
 * Passwords are random and printed once on creation. Set DEMO_PASSWORD to choose
 * your own.
 */
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');

const { connectDB } = require('../src/config/database');
const { User, Role, Company, RefreshToken } = require('../src/models');
const dar = require('../src/dar/models');

const DEMO_USERS = [
  { email: 'demo.fieldworker@evvoerp.com', firstName: 'Demo', lastName: 'Field Worker', roleSlug: 'employee' },
  {
    email: 'demo.supervisor@evvoerp.com',
    firstName: 'Demo',
    lastName: 'Supervisor',
    roleSlug: 'employee',
    metadata: { darRole: 'supervisor' },
  },
  { email: 'demo.manager@evvoerp.com', firstName: 'Demo', lastName: 'Manager', roleSlug: 'manager' },
  // A second manager: a lot-area change must be decided by someone other than
  // the person who requested it.
  { email: 'demo.manager2@evvoerp.com', firstName: 'Demo', lastName: 'Manager Two', roleSlug: 'manager' },
  // The only DAR role allowed to create / bulk-upload lots. Like every real
  // super admin it belongs to no company, so what it creates is shared data.
  {
    email: 'demo.superadmin@evvoerp.com',
    firstName: 'Demo',
    lastName: 'Super Admin',
    roleSlug: 'super-admin',
    companyless: true,
  },
];

const randomPassword = () => `Dar-${crypto.randomBytes(6).toString('hex')}A1`;

const refuseProduction = () => {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the demo seed with NODE_ENV=production');
  }
};

const seed = async () => {
  const company = await Company.findOne({ order: [['createdAt', 'ASC']] });
  if (!company) throw new Error('No company found — run `npm run seed` first');

  const scope = { companyId: company.id };
  const find = async (Model, codeAttr, code, defaults) => {
    const [row, created] = await Model.findOrCreate({
      where: { [codeAttr]: code, ...scope },
      defaults: { ...defaults, [codeAttr]: code, ...scope },
    });
    return { row, created };
  };

  const { row: plantation } = await find(dar.Plantation, 'plantationCode', 'DEMO-PLT-1', {
    plantationName: 'Demo Plantation',
    region: 'Region XI',
    province: 'Davao',
  });
  const { row: district } = await find(dar.District, 'districtCode', 'DEMO-DST-1', {
    districtName: 'Demo District',
    plantationId: plantation.id,
  });
  const { row: block } = await find(dar.Block, 'blockCode', 'DEMO-BLK-1', {
    blockName: 'Demo Block',
    districtId: district.id,
  });
  await find(dar.Lot, 'lotCode', 'DEMO-LOT-1', {
    lotName: 'Demo Lot 1',
    blockId: block.id,
    totalAreaHectares: 12.5,
    cropVariety: 'Cavendish',
  });
  await find(dar.Lot, 'lotCode', 'DEMO-LOT-2', {
    lotName: 'Demo Lot 2',
    blockId: block.id,
    totalAreaHectares: 8,
    cropVariety: 'Cavendish',
  });
  await find(dar.Worker, 'workerCode', 'DEMO-WRK-1', {
    fullName: 'Demo Worker',
    role: 'field_worker',
    assignedBlockId: block.id,
  });
  await find(dar.Equipment, 'equipmentCode', 'DEMO-EQP-1', {
    name: 'Demo Sprayer',
    type: 'Sprayer',
    assignedBlockId: block.id,
  });

  const shared = process.env.DEMO_PASSWORD;
  const created = [];
  for (const demo of DEMO_USERS) {
    const exists = await User.findOne({ where: { email: demo.email }, paranoid: false });
    if (exists) continue;
    const role = await Role.findOne({ where: { slug: demo.roleSlug } });
    if (!role) throw new Error(`Role '${demo.roleSlug}' not found`);
    const password = shared || randomPassword();
    await User.create({
      companyId: demo.companyless ? null : company.id,
      roleId: role.id,
      firstName: demo.firstName,
      lastName: demo.lastName,
      email: demo.email,
      password,
      status: 'active',
      isEmailVerified: true,
      metadata: demo.metadata || {},
    });
    created.push({ email: demo.email, password });
  }

  console.log('DAR demo master data ready (DEMO-PLT-1 / DEMO-LOT-1 / DEMO-LOT-2).');
  if (created.length) {
    console.log('Demo users created (shown once):');
    created.forEach((u) => console.log(`  ${u.email}   ${u.password}`));
  } else {
    console.log('Demo users already exist — passwords unchanged.');
  }
};

const undo = async () => {
  const demoLots = await dar.Lot.findAll({
    where: { lotCode: { [Op.like]: 'DEMO-%' } },
    attributes: ['id'],
    paranoid: false,
  });
  const lotIds = demoLots.map((l) => l.id);

  if (lotIds.length) {
    const activities = await dar.Activity.findAll({
      where: { lotId: lotIds },
      attributes: ['id', 'photoPath'],
      paranoid: false,
    });
    const harvests = await dar.Harvest.findAll({ where: { lotId: lotIds }, attributes: ['id'], paranoid: false });

    activities.forEach((a) => {
      if (a.photoPath) fs.unlink(path.join(process.cwd(), a.photoPath), () => {});
    });

    // Children first: the approval ledger has no FK (it spans two tables) so it
    // must be cleared explicitly, and lot-area changes reference their lot.
    if (activities.length) {
      await dar.Approval.destroy({
        where: { resourceType: 'activity', resourceId: activities.map((a) => a.id) },
      });
    }
    if (harvests.length) {
      await dar.Approval.destroy({
        where: { resourceType: 'harvest', resourceId: harvests.map((h) => h.id) },
      });
    }
    await dar.LotAreaChange.destroy({ where: { lotId: lotIds } });
    await dar.Harvest.destroy({ where: { lotId: lotIds }, force: true });
    await dar.Activity.destroy({ where: { lotId: lotIds }, force: true });
  }
  const demoCode = (attr) => ({ where: { [attr]: { [Op.like]: 'DEMO-%' } }, force: true });
  await dar.Equipment.destroy(demoCode('equipmentCode'));
  await dar.Worker.destroy(demoCode('workerCode'));
  await dar.Lot.destroy(demoCode('lotCode'));
  await dar.Block.destroy(demoCode('blockCode'));
  await dar.District.destroy(demoCode('districtCode'));
  await dar.Plantation.destroy(demoCode('plantationCode'));

  const users = await User.findAll({ where: { email: { [Op.like]: 'demo.%@evvoerp.com' } }, paranoid: false });
  const userIds = users.map((u) => u.id);
  if (userIds.length) {
    await RefreshToken.destroy({ where: { userId: userIds }, force: true });
    await User.destroy({ where: { id: userIds }, force: true });
  }
  console.log('DAR demo data removed.');
};

(async () => {
  try {
    refuseProduction();
    await connectDB();
    await (process.argv.includes('--undo') ? undo() : seed());
    process.exit(0);
  } catch (err) {
    console.error('Demo seed failed:', err.message);
    process.exit(1);
  }
})();
