/**
 * Response envelope, paging, scoping and small value helpers shared by the DAR
 * controllers. The envelope matches what the mobile app's ApiResponseX parses:
 *   { success, message, data }  (+ `pagination` on lists)
 */
const fs = require('fs');
const { Op } = require('sequelize');
const { AuditLog } = require('../models');
const logger = require('../utils/logger.util');
const { RULES } = require('./constants');

// ─── Responses ───────────────────────────────────────────────────────────────

const ok = (res, data = null, message = 'Success', status = 200) => {
  const body = { success: true, message };
  if (data !== null) body.data = data;
  return res.status(status).json(body);
};

const okList = (res, rows, { page, limit, total }, message = 'Success') =>
  res.status(200).json({
    success: true,
    message,
    data: rows,
    pagination: { page, limit, total, totalPages: limit > 0 ? Math.ceil(total / limit) : 0 },
  });

/**
 * `code` is an optional machine-readable reason (e.g. `mfa_required`) that a
 * client can branch on without parsing the human message.
 */
const fail = (res, status, message, errors = null, code = null) => {
  const body = { success: false, message };
  if (code) body.code = code;
  if (errors && errors.length) body.errors = errors;
  return res.status(status).json(body);
};

/** Throwable error that the DAR error handler turns into a { success:false } body. */
const httpError = (statusCode, message, errors = null, code = null) =>
  Object.assign(new Error(message), { statusCode, errors, code, darError: true });

/** Wraps an async controller so rejections reach the error handler. */
const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ─── Paging ──────────────────────────────────────────────────────────────────

const paging = (query = {}) => {
  const limit = Math.min(
    Math.max(parseInt(query.limit, 10) || RULES.defaultPageSize, 1),
    RULES.maxPageSize
  );
  const explicitOffset = parseInt(query.offset, 10);
  const offset = Number.isFinite(explicitOffset) && explicitOffset >= 0
    ? explicitOffset
    : (Math.max(parseInt(query.page, 10) || 1, 1) - 1) * limit;
  return { limit, offset, page: Math.floor(offset / limit) + 1 };
};

// ─── Tenant scoping ──────────────────────────────────────────────────────────

/**
 * Tenant scope for reads and parent lookups.
 *
 * A company user sees their own company's rows PLUS company-less rows. A row has
 * no company only when a super admin (who belongs to no company) created it, so
 * it is platform-wide shared data — e.g. lots loaded by the one role allowed to
 * create them. Without this those rows would be invisible to every company user.
 * A super admin themself is unscoped and sees everything.
 */
const scope = (req) =>
  req.companyId ? { companyId: { [Op.or]: [req.companyId, null] } } : {};

/**
 * Strict match for data that is never shared across companies (users, audit
 * entries) — unlike {@link scope}, company-less rows are NOT included.
 */
const strictCompanyScope = (req) => (req.companyId ? { companyId: req.companyId } : {});

// ─── Value helpers ───────────────────────────────────────────────────────────

const num = (value) => (value === null || value === undefined ? null : Number(value));

/**
 * Serialises a timestamp as an unambiguous UTC instant. The connection runs
 * with `dateStrings: true` and timezone +00:00, so a DATETIME can arrive as a
 * naive 'YYYY-MM-DD HH:mm:ss' string that is already UTC — `new Date()` would
 * misread that as local time.
 */
const iso = (value) => {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(text);
  const date = new Date(hasZone ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** A calendar date as 'YYYY-MM-DD' with no timezone shifting. */
const dateOnly = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
};

const pad = (id, width = 6) => String(id).padStart(width, '0');

const removeFile = (filePath) => {
  if (!filePath) return;
  fs.unlink(filePath, (err) => {
    if (err && err.code !== 'ENOENT') logger.warn(`Could not remove file ${filePath}: ${err.message}`);
  });
};

// ─── Audit ───────────────────────────────────────────────────────────────────

/** Best-effort audit entry; an audit failure never fails the request. */
const audit = async (req, { action, resourceType, resourceId, description, oldValues, newValues }) => {
  try {
    await AuditLog.create({
      userId: req.userId,
      companyId: req.companyId || null,
      action,
      module: 'dar',
      resourceType,
      resourceId: resourceId === undefined || resourceId === null ? null : String(resourceId),
      description,
      oldValues: oldValues || null,
      newValues: newValues || null,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      status: 'success',
    });
  } catch (err) {
    logger.error('DAR audit log failed:', err);
  }
};

module.exports = {
  ok,
  okList,
  fail,
  httpError,
  handle,
  paging,
  scope,
  strictCompanyScope,
  num,
  iso,
  dateOnly,
  pad,
  removeFile,
  audit,
};
