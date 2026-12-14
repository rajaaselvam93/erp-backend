/**
 * Bulk lot upload (BRD 4.1.1 — preloaded lot area data).
 *
 * The file is validated in full BEFORE anything is written, and the import is
 * all-or-nothing: if any row fails, no lot is created and every problem is
 * reported with its row number so the file can be corrected and re-uploaded.
 * That keeps the lot master a single, clean source of truth (no partial loads,
 * no duplicates, no orphan lots).
 *
 * Formats: CSV and Excel (.xlsx). The format is detected from the file's
 * contents, never its name or declared type. Both are untrusted: .xlsx goes
 * through the guarded reader in ../xlsx.js (zip-bomb check, values only, first
 * sheet, row cap), and both feed the same validation pipeline.
 */
const multer = require('multer');
const Joi = require('joi');
const { sequelize, Block, District, Lot } = require('../models');
const { parseCsvWithLines, toCsv } = require('../csv');
const { isZip, isLegacyOffice, readXlsxRows, buildHeaderWorkbook } = require('../xlsx');
const { RULES } = require('../constants');
const { ok, fail, httpError, scope, audit } = require('../helpers');
const { validate } = require('../validation');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: RULES.bulkMaxBytes, files: 1 },
});

/** Accepts one `file` field (the name the app sends). */
const acceptFile = (req, res, next) =>
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return fail(res, 413, `File is too large (limit ${Math.round(RULES.bulkMaxBytes / 1024 / 1024)} MB)`);
    }
    return fail(res, 400, `Upload error: ${err.message}`);
  });

// ─── Template ────────────────────────────────────────────────────────────────

const TEMPLATE_COLUMNS = [
  { key: 'lot_id', label: 'lot_id' },
  { key: 'lot_name', label: 'lot_name' },
  { key: 'block_id', label: 'block_id' },
  { key: 'district_id', label: 'district_id' },
  { key: 'total_area_hectares', label: 'total_area_hectares' },
  { key: 'crop_variety', label: 'crop_variety' },
  { key: 'planting_date', label: 'planting_date' },
  { key: 'expected_harvest_date', label: 'expected_harvest_date' },
  { key: 'status', label: 'status' },
];

/**
 * Header-only template, as CSV (default) or `?format=xlsx`.
 * `block_id` / `district_id` are the unit CODES, not database ids.
 */
const template = async (req, res) => {
  const format = String(req.query.format || 'csv').toLowerCase();
  if (!['csv', 'xlsx'].includes(format)) throw httpError(422, 'format must be csv or xlsx');

  if (format === 'xlsx') {
    const bytes = await buildHeaderWorkbook('Lots', TEMPLATE_COLUMNS.map((c) => c.label));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="lot-upload-template.xlsx"');
    return res.status(200).send(bytes);
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lot-upload-template.csv"');
  return res.status(200).send(toCsv(TEMPLATE_COLUMNS, []));
};

// ─── Parsing & validation ────────────────────────────────────────────────────

const ALIASES = {
  lot_code: 'lot_id',
  block_code: 'block_id',
  district_code: 'district_id',
  total_area_ha: 'total_area_hectares',
  area_hectares: 'total_area_hectares',
};
const REQUIRED = ['lot_id', 'block_id', 'total_area_hectares'];

const normaliseHeader = (h) => {
  const key = h.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ALIASES[key] || key;
};

const rowSchema = Joi.object({
  lot_id: Joi.string().trim().max(50).required().messages({ '*': 'lot_id is required (max 50 characters)' }),
  lot_name: Joi.string().trim().max(255).empty(''),
  block_id: Joi.string().trim().max(50).required().messages({ '*': 'block_id (block code) is required' }),
  district_id: Joi.string().trim().max(50).empty(''),
  total_area_hectares: Joi.number().greater(0).max(99999999).required().messages({
    '*': 'total_area_hectares must be a number greater than 0',
  }),
  crop_variety: Joi.string().trim().max(100).empty(''),
  planting_date: Joi.date().iso().empty('').messages({ '*': 'planting_date must be YYYY-MM-DD' }),
  expected_harvest_date: Joi.date().iso().empty('').messages({ '*': 'expected_harvest_date must be YYYY-MM-DD' }),
  status: Joi.string().valid('active', 'inactive').empty('').messages({ '*': "status must be 'active' or 'inactive'" }),
}).unknown(true);

const toDateOnly = (value) => (value ? value.toISOString().slice(0, 10) : null);

/**
 * Splits the file into a header and data rows. Each data row keeps the line /
 * sheet-row number it came from, so error reports match what the user sees.
 */
const readRows = async (file) => {
  if (!file) throw httpError(422, 'A CSV or Excel (.xlsx) file is required (form field "file")');
  const bytes = file.buffer;

  let rows;
  if (isZip(bytes)) {
    rows = await readXlsxRows(bytes);
  } else if (isLegacyOffice(bytes)) {
    throw httpError(415, 'Legacy Excel (.xls) files are not supported — save the sheet as .xlsx or CSV and upload that');
  } else if (bytes.includes(0)) {
    throw httpError(415, 'The file is not a CSV or an Excel (.xlsx) workbook');
  } else {
    rows = parseCsvWithLines(bytes.toString('utf8'));
  }

  if (rows.length < 2) throw httpError(422, 'The file has no data rows');
  const header = rows[0].cells.map(normaliseHeader);
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length) throw httpError(422, `Missing required column(s): ${missing.join(', ')}`);
  if (rows.length - 1 > RULES.bulkMaxRows) {
    throw httpError(422, `The file has more than ${RULES.bulkMaxRows} rows — split it and upload in parts`);
  }
  return { header, data: rows.slice(1) };
};

const upload_ = async (req, res) => {
  const { header, data } = await readRows(req.file);
  const dryRun = ['1', 'true', 'yes'].includes(String(req.query.validate_only || '').toLowerCase());
  const errors = [];
  const addError = (rowNumber, field, message, value) => errors.push({ rowNumber, field, message, value: value ?? null });

  // 1) Shape-validate every row. `rowNumber` is the row's real position in the
  //    file (blank rows included), exactly what a spreadsheet shows.
  const candidates = [];
  data.forEach(({ cells, line }) => {
    const rowNumber = line;
    const raw = {};
    header.forEach((name, i) => { raw[name] = (cells[i] ?? '').trim(); });
    const { value, errors: problems } = validate(rowSchema, raw);
    if (problems.length) {
      problems.forEach((p) => addError(rowNumber, p.field, p.message, raw[p.field]));
      return;
    }
    candidates.push({ rowNumber, value });
  });

  // 2) Resolve the hierarchy and detect duplicates, in bulk (2 queries, not N).
  const blockCodes = [...new Set(candidates.map((c) => c.value.block_id))];
  const lotCodes = [...new Set(candidates.map((c) => c.value.lot_id))];
  const [blocks, existing] = await Promise.all([
    blockCodes.length
      ? Block.findAll({
          where: { blockCode: blockCodes, ...scope(req) },
          include: [{ model: District, as: 'district' }],
        })
      : [],
    lotCodes.length ? Lot.findAll({ where: { lotCode: lotCodes, ...scope(req) }, paranoid: false, attributes: ['lotCode'] }) : [],
  ]);
  const blockByCode = new Map(blocks.map((b) => [b.blockCode, b]));
  const existingCodes = new Set(existing.map((l) => l.lotCode));
  const firstSeen = new Map();
  const accepted = [];

  candidates.forEach(({ rowNumber, value }) => {
    let valid = true;
    const block = blockByCode.get(value.block_id);
    if (!block) {
      addError(rowNumber, 'block_id', `Block '${value.block_id}' does not exist — lots must belong to a defined block`, value.block_id);
      valid = false;
    } else if (value.district_id && block.district && block.district.districtCode !== value.district_id) {
      addError(rowNumber, 'district_id', `Block '${value.block_id}' belongs to district '${block.district.districtCode}', not '${value.district_id}'`, value.district_id);
      valid = false;
    }
    if (existingCodes.has(value.lot_id)) {
      addError(rowNumber, 'lot_id', `Lot '${value.lot_id}' already exists — duplicate lots are not allowed`, value.lot_id);
      valid = false;
    }
    if (firstSeen.has(value.lot_id)) {
      addError(rowNumber, 'lot_id', `Duplicate lot_id in the file (first seen on row ${firstSeen.get(value.lot_id)})`, value.lot_id);
      valid = false;
    } else firstSeen.set(value.lot_id, rowNumber);
    if (valid) accepted.push({ value, block });
  });

  errors.sort((a, b) => a.rowNumber - b.rowNumber);
  const totalRows = data.length;
  const validRows = totalRows - new Set(errors.map((e) => e.rowNumber)).size;

  // 3) All-or-nothing commit.
  let committed = false;
  if (!errors.length && !dryRun) {
    await sequelize.transaction(async (transaction) => {
      await Lot.bulkCreate(
        accepted.map(({ value, block }) => ({
          companyId: req.companyId || null,
          lotCode: value.lot_id,
          lotName: value.lot_name || value.lot_id,
          blockId: block.id,
          totalAreaHectares: value.total_area_hectares,
          cropVariety: value.crop_variety || null,
          plantingDate: toDateOnly(value.planting_date),
          expectedHarvestDate: toDateOnly(value.expected_harvest_date),
          status: value.status || 'active',
          createdBy: req.userId,
        })),
        { transaction }
      );
    });
    committed = true;
    await audit(req, {
      action: 'import',
      resourceType: 'dar_lot',
      description: `Bulk imported ${accepted.length} lot(s) from CSV`,
      newValues: { lots: accepted.length },
    });
  }

  const reported = errors.slice(0, RULES.bulkMaxReportedErrors);
  const message = committed
    ? `${accepted.length} lot(s) imported`
    : errors.length
      ? `Validation failed for ${new Set(errors.map((e) => e.rowNumber)).size} row(s) — nothing was imported`
      : 'File is valid (validation only — nothing was imported)';

  // Plain camelCase keys: that is what the app's result parser reads.
  return ok(
    res,
    {
      totalRows,
      validRows,
      errorRows: totalRows - validRows,
      errors: reported,
      totalErrors: errors.length,
      committed,
    },
    message
  );
};

module.exports = { acceptFile, template, upload: upload_ };
