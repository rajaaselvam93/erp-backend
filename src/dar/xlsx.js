/**
 * Safe .xlsx reading for the bulk lot upload.
 *
 * An uploaded workbook is untrusted input, so before it is handed to the parser:
 *   - the zip's central directory is read and its DECLARED sizes are checked, so a
 *     "zip bomb" (a few KB that expand to gigabytes) is refused without ever being
 *     inflated. (jszip also verifies the real size against the declared one, so a
 *     file that lies about its size fails to load rather than slipping through.)
 *   - only the first worksheet is read, and only the cells' VALUES: a formula cell
 *     yields its cached result and is never evaluated, macros are never executed.
 *   - the row and column counts are capped.
 *
 * The output has the same shape as the CSV reader's, so one validation pipeline
 * serves both formats.
 */
const { RULES } = require('./constants');
const { httpError } = require('./helpers');

const MAX_ENTRIES = 200;
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_COLUMNS = 100;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;

const unreadable = () =>
  httpError(422, 'The Excel file could not be read — make sure it is a valid .xlsx workbook, or upload a CSV');

/** True for the OLE2 container used by legacy .xls (and old .doc/.ppt). */
const isLegacyOffice = (bytes) =>
  bytes.length >= 8 && bytes.readUInt32BE(0) === 0xd0cf11e0 && bytes.readUInt32BE(4) === 0xa1b11ae1;

/** True for the zip signature that every .xlsx starts with. */
const isZip = (bytes) => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;

/**
 * Walks the zip central directory and enforces the size limits using the
 * declared sizes. Throws an httpError if the archive is unreasonable.
 */
const inspectZip = (bytes) => {
  // The end-of-central-directory record sits in the last 64 KB + 22 bytes.
  let eocd = -1;
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= lowest; i -= 1) {
    if (bytes.readUInt32LE(i) === EOCD_SIGNATURE) { eocd = i; break; }
  }
  if (eocd < 0) throw unreadable();

  const entryCount = bytes.readUInt16LE(eocd + 10);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
    throw httpError(422, 'ZIP64 workbooks are not supported — please upload a smaller file or a CSV');
  }
  if (entryCount === 0 || entryCount > MAX_ENTRIES) throw unreadable();

  let position = directoryOffset;
  let total = 0;
  for (let n = 0; n < entryCount; n += 1) {
    if (position + 46 > bytes.length || bytes.readUInt32LE(position) !== CENTRAL_SIGNATURE) throw unreadable();
    total += bytes.readUInt32LE(position + 24); // declared uncompressed size
    if (total > MAX_UNCOMPRESSED_BYTES) {
      throw httpError(413, 'The workbook expands to more than 50 MB — upload a smaller file or a CSV');
    }
    const nameLength = bytes.readUInt16LE(position + 28);
    const extraLength = bytes.readUInt16LE(position + 30);
    const commentLength = bytes.readUInt16LE(position + 32);
    position += 46 + nameLength + extraLength + commentLength;
  }
};

/** A cell value as plain text. Formulas give their cached result, never their text. */
const cellText = (value) => {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if ('result' in value) return cellText(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join('');
    if (value.text !== undefined) return cellText(value.text); // hyperlink
  }
  return ''; // error cells (#N/A …) and anything unrecognised read as empty
};

/**
 * Reads the first worksheet.
 * @returns {Promise<{cells: string[], line: number}[]>} non-blank rows with their real sheet row number
 */
const readXlsxRows = async (bytes) => {
  inspectZip(bytes);

  const ExcelJS = require('exceljs'); // loaded lazily: only uploads that need it pay for it
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(bytes);
  } catch {
    throw unreadable();
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) throw httpError(422, 'The workbook has no worksheets');

  const rows = [];
  let tooMany = false;
  sheet.eachRow({ includeEmpty: false }, (row) => {
    if (tooMany) return;
    const width = Math.min(row.cellCount, MAX_COLUMNS);
    const cells = [];
    for (let column = 1; column <= width; column += 1) cells.push(cellText(row.getCell(column).value));
    if (!cells.some((c) => c.trim() !== '')) return;
    rows.push({ cells, line: row.number });
    if (rows.length > RULES.bulkMaxRows + 1) tooMany = true; // header + limit
  });
  return rows;
};

/** A one-sheet workbook containing just the header row (for the template download). */
const buildHeaderWorkbook = async (sheetName, headers) => {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  sheet.addRow(headers);
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach((column) => { column.width = 24; });
  return Buffer.from(await workbook.xlsx.writeBuffer());
};

module.exports = { isZip, isLegacyOffice, readXlsxRows, buildHeaderWorkbook, inspectZip, cellText };
