/**
 * Joi schemas for the DAR API. Request keys are snake_case (the mobile wire
 * format). Multipart bodies arrive as strings, so numeric fields rely on Joi's
 * conversion and treat '' as "not sent".
 */
const Joi = require('joi');
const {
  ACTIVITY_TYPES,
  EQUIPMENT_STATUSES,
  WORKER_ROLES,
} = require('./constants');

const validate = (schema, data) => {
  const { error, value } = schema.validate(data || {}, {
    abortEarly: false,
    stripUnknown: true,
    convert: true,
  });
  if (!error) return { value, errors: [] };
  return {
    value: null,
    errors: error.details.map((d) => ({
      field: d.path.join('.'),
      message: d.message.replace(/["']/g, ''),
    })),
  };
};

// A required positive integer id, reported with one stable message.
const id = (label) =>
  Joi.number()
    .integer()
    .positive()
    .required()
    .messages({ '*': `Valid ${label} required` });

const optionalId = (label) =>
  Joi.number()
    .integer()
    .positive()
    .empty('', null)
    .messages({ '*': `Valid ${label} required` });

const optionalText = (max) => Joi.string().trim().max(max).allow('', null).empty('');
const optionalDecimal = (min, max) => Joi.number().min(min).max(max).empty('', null);
const optionalDate = () => Joi.date().iso().empty('', null);

const latitude = Joi.number().min(-90).max(90);
const longitude = Joi.number().min(-180).max(180);

// ─── Auth ────────────────────────────────────────────────────────────────────

const login = Joi.object({
  username: Joi.string().trim().max(255),
  email: Joi.string().trim().max(255),
  password: Joi.string().max(255).required(),
})
  .or('username', 'email')
  .messages({ 'object.missing': 'username and password are required' });

const refresh = Joi.object({ refreshToken: Joi.string().required() });

const changePassword = Joi.object({
  currentPassword: Joi.string().required(),
  // Optional: the session's refresh token, so the session can continue after the password change.
  refreshToken: Joi.string(),
  newPassword: Joi.string()
    .min(8)
    .max(128)
    .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .required()
    .messages({
      'string.pattern.base': 'Password must contain uppercase, lowercase, and number',
      'string.min': 'Password must be at least 8 characters',
    }),
});

// ─── Multi-factor authentication ─────────────────────────────────────────────

const oneTimeCode = Joi.string()
  .trim()
  .pattern(/^\d{3}\s?\d{3}$/)
  .messages({ '*': 'The verification code is 6 digits' });
const recoveryCode = Joi.string().trim().max(40);

const mfaVerify = Joi.object({
  mfa_token: Joi.string().required().messages({ '*': 'mfa_token is required' }),
  code: oneTimeCode,
  recovery_code: recoveryCode,
})
  .xor('code', 'recovery_code')
  .messages({ 'object.missing': 'Enter your 6-digit code or a recovery code', 'object.xor': 'Send either a code or a recovery code, not both' });

const mfaConfirm = Joi.object({ code: oneTimeCode.required() });

const mfaDisable = Joi.object({
  password: Joi.string().required().messages({ '*': 'Your current password is required' }),
  code: oneTimeCode,
  recovery_code: recoveryCode,
})
  .xor('code', 'recovery_code')
  .messages({ 'object.missing': 'Enter your 6-digit code or a recovery code', 'object.xor': 'Send either a code or a recovery code, not both' });

// ─── Activities & harvests ───────────────────────────────────────────────────

const activityCreate = Joi.object({
  date_time: Joi.date().iso().required().messages({ '*': 'Valid date_time required' }),
  lot_id: id('lot_id'),
  activity_type: Joi.string()
    .valid(...Object.keys(ACTIVITY_TYPES))
    .required()
    .messages({ '*': 'Valid activity_type required' }),
  area_covered: Joi.number().greater(0).max(99999999).required().messages({
    '*': 'area_covered must be greater than 0',
  }),
  quantity: Joi.number().min(0).max(99999999).empty('', null).default(0),
  labor_count: Joi.number().integer().min(1).max(100000).required().messages({
    '*': 'labor_count must be a whole number of at least 1',
  }),
  duration_hours: Joi.number().greater(0).max(24).required().messages({
    '*': 'duration_hours must be greater than 0 and at most 24',
  }),
  gps_latitude: latitude.required().messages({ '*': 'Valid gps_latitude required' }),
  gps_longitude: longitude.required().messages({ '*': 'Valid gps_longitude required' }),
  remarks: optionalText(2000),
  equipment_used: optionalText(255),
});

const harvestCreate = Joi.object({
  lot_id: id('lot_id'),
  harvest_date: Joi.string()
    .pattern(/^\d{4}-\d{2}-\d{2}$/)
    .required()
    .custom((value, helpers) => (Number.isNaN(Date.parse(value)) ? helpers.error('any.invalid') : value))
    .messages({ '*': 'Valid harvest date required' }),
  number_of_bunches: Joi.number().integer().min(1).max(10000000).required().messages({
    '*': 'number_of_bunches must be a whole number of at least 1',
  }),
  total_weight: Joi.number().greater(0).max(99999999).required().messages({
    '*': 'total_weight must be greater than 0',
  }),
  rejection_rate: Joi.number().min(0).max(100).empty('', null).default(0).messages({
    '*': 'rejection_rate must be between 0 and 100',
  }),
  harvest_team_size: Joi.number().integer().min(0).empty('', null),
  remarks: optionalText(2000),
});

const approvalAction = Joi.object({
  action: Joi.string().valid('approve', 'reject').required().messages({
    '*': "action must be 'approve' or 'reject'",
  }),
  remarks: Joi.string().trim().max(2000).allow('', null).default(''),
});

// ─── Lot area governance ─────────────────────────────────────────────────────

const lotAreaRequest = Joi.object({
  total_area_hectares: Joi.number().greater(0).max(99999999).required().messages({
    '*': 'total_area_hectares must be greater than 0',
  }),
  reason: Joi.string().trim().min(5).max(2000).required().messages({
    '*': 'A reason of at least 5 characters is required for a lot area change',
  }),
});

// ─── Master data ─────────────────────────────────────────────────────────────

const code = Joi.string().trim().max(50).empty('', null);
const active = Joi.boolean().empty('', null);

const plantation = {
  create: Joi.object({
    plantation_id: code,
    plantation_name: Joi.string().trim().max(255).required(),
    region: optionalText(100),
    province: optionalText(100),
    municipality: optionalText(100),
    total_area_ha: optionalDecimal(0, 9999999999),
    gps_latitude: latitude.empty('', null),
    gps_longitude: longitude.empty('', null),
    is_active: active,
  }),
};
plantation.update = plantation.create.fork(['plantation_name'], (s) => s.optional());

const district = {
  create: Joi.object({
    district_id: code,
    district_name: Joi.string().trim().max(255).required(),
    plantation_id: id('plantation_id'),
    total_area_ha: optionalDecimal(0, 9999999999),
    is_active: active,
  }),
};
district.update = district.create.fork(['district_name', 'plantation_id'], (s) => s.optional());

const block = {
  create: Joi.object({
    block_id: code,
    block_name: Joi.string().trim().max(255).required(),
    district_id: id('district_id'),
    total_area_ha: optionalDecimal(0, 9999999999),
    is_active: active,
  }),
};
block.update = block.create.fork(['block_name', 'district_id'], (s) => s.optional());

const lot = {
  create: Joi.object({
    lot_id: code,
    lot_name: Joi.string().trim().max(255).required(),
    block_id: id('block_id'),
    total_area_hectares: Joi.number().greater(0).max(99999999).required().messages({
      '*': 'total_area_hectares must be greater than 0',
    }),
    crop_variety: optionalText(100),
    planting_date: optionalDate(),
    expected_harvest_date: optionalDate(),
    status: Joi.string().valid('active', 'inactive').empty('', null),
    gps_latitude: latitude.empty('', null),
    gps_longitude: longitude.empty('', null),
  }),
};
lot.update = lot.create.fork(['lot_name', 'block_id', 'total_area_hectares'], (s) => s.optional());

const worker = {
  create: Joi.object({
    worker_id: code,
    full_name: Joi.string().trim().max(255).required(),
    role: Joi.string().valid(...WORKER_ROLES).empty('', null),
    assigned_block_id: optionalId('assigned_block_id'),
    user_id: Joi.string().uuid().empty('', null),
    phone_number: optionalText(30),
    employment_date: optionalDate(),
    status: Joi.string().valid('active', 'inactive').empty('', null),
  }),
};
worker.update = worker.create.fork(['full_name'], (s) => s.optional());

const equipment = {
  create: Joi.object({
    equipment_id: code,
    name: Joi.string().trim().max(255).required(),
    type: Joi.string().trim().max(100).required(),
    brand: optionalText(100),
    model: optionalText(100),
    serial_number: optionalText(100),
    assigned_block_id: optionalId('assigned_block_id'),
    status: Joi.string().valid(...EQUIPMENT_STATUSES).empty('', null),
    purchase_date: optionalDate(),
    last_service_date: optionalDate(),
    notes: optionalText(2000),
  }),
};
equipment.update = equipment.create.fork(['name', 'type'], (s) => s.optional());

const equipmentStatus = Joi.object({
  status: Joi.string()
    .valid(...EQUIPMENT_STATUSES)
    .required()
    .messages({ '*': `status must be one of: ${EQUIPMENT_STATUSES.join(', ')}` }),
});

module.exports = {
  validate,
  login,
  refresh,
  changePassword,
  mfaVerify,
  mfaConfirm,
  mfaDisable,
  activityCreate,
  harvestCreate,
  approvalAction,
  lotAreaRequest,
  plantation,
  district,
  block,
  lot,
  worker,
  equipment,
  equipmentStatus,
};
