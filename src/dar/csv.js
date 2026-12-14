/**
 * Minimal, dependency-free CSV reader/writer.
 *
 * The reader handles quoted fields, escaped quotes, embedded newlines, CRLF/LF,
 * a UTF-8 BOM and a `;` delimiter (spreadsheets in many locales export with it).
 * The writer neutralises spreadsheet formula injection: a cell that a
 * spreadsheet would execute (starts with = + - @) is prefixed with an
 * apostrophe so it is displayed as text.
 */

/** Picks ',' or ';' from the header line, whichever it contains more of. */
const detectDelimiter = (text) => {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const commas = (firstLine.match(/,/g) || []).length;
  const semicolons = (firstLine.match(/;/g) || []).length;
  return semicolons > commas ? ';' : ',';
};

/**
 * Parses CSV text into rows, each remembering the 1-based line it STARTED on.
 * Blank lines are skipped but still counted, so `line` always matches what a
 * spreadsheet shows as the row number (this is what error reports quote).
 *
 * @returns {{cells: string[], line: number}[]}
 */
const parseCsvWithLines = (input) => {
  const text = input.replace(/^﻿/, '');
  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  let line = 1; // line the parser is currently on
  let rowStart = 1; // line the current row began on

  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c.trim() !== '')) rows.push({ cells: row, line: rowStart });
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; } else inQuotes = false;
      } else {
        if (ch === '\n') line += 1;
        cell += ch;
      }
    } else if (ch === '"' && cell === '') inQuotes = true;
    else if (ch === delimiter) endCell();
    else if (ch === '\n') { endRow(); line += 1; rowStart = line; }
    else if (ch === '\r') {
      if (text[i + 1] !== '\n') { endRow(); line += 1; rowStart = line; }
    } else cell += ch;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
};

/** @returns {string[][]} rows of cells (blank lines skipped). */
const parseCsv = (input) => parseCsvWithLines(input).map((r) => r.cells);

const guard = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(value)) return `'${value}`;
  return value;
};

const escapeCell = (value) => {
  const text = String(guard(value));
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** columns: [{ key, label }], rows: objects keyed by column key. */
const toCsv = (columns, rows) =>
  [columns.map((c) => escapeCell(c.label)).join(',')]
    .concat(rows.map((r) => columns.map((c) => escapeCell(r[c.key])).join(',')))
    .join('\r\n') + '\r\n';

module.exports = { parseCsv, parseCsvWithLines, toCsv, guard };
