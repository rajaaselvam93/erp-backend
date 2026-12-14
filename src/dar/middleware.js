/**
 * DAR middleware: authentication + DAR role/permission resolution, photo upload
 * handling, the DAR rate limiter and the namespace error handler.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const rateLimit = require('express-rate-limit');

const config = require('../config');
const { authenticate } = require('../middleware/auth.middleware');
const userRepo = require('../repositories/user.repository');
const { verifyToken } = require('../utils/jwt.util');
const { PERMISSIONS_BY_ROLE } = require('./constants');
const { UserMfa } = require('./models');
const mfaService = require('./mfa/service');
const { darRoleOf } = require('./serializers');
const { fail } = require('./helpers');

// ─── Auth + permissions ──────────────────────────────────────────────────────

const attachDarRole = (req, res, next) => {
  req.darRole = darRoleOf(req.user);
  req.darPermissions = PERMISSIONS_BY_ROLE[req.darRole] || [];
  next();
};

const bearerToken = (req) => {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
};

/**
 * Multi-factor gate (see ./mfa/service.js).
 *
 *  - MFA enabled → the session must carry the `mfa` claim, which only a
 *    verified second factor can produce. A token from a password-only login
 *    (e.g. the generic ERP /auth/login) is refused, so MFA cannot be sidestepped.
 *  - MFA required for this role but not set up → refused until the user enrols.
 */
const enforceMfa = async (req, res, next) => {
  try {
    const record = await UserMfa.findOne({ where: { userId: req.userId }, attributes: ['confirmedAt'] });
    if (record && record.confirmedAt) {
      let verified = false;
      try {
        verified = verifyToken(bearerToken(req)).mfa === true;
      } catch {
        // an invalid token never reaches here (authenticate ran first)
      }
      if (!verified) {
        return fail(res, 401, 'Multi-factor verification required — please sign in again', null, 'mfa_required');
      }
    } else if (mfaService.isRequiredFor(req.darRole)) {
      return fail(res, 403, 'Multi-factor enrolment is required for your role', null, 'mfa_enrollment_required');
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

/** Valid ERP session + resolved DAR role + the multi-factor gate. */
const darAuth = [authenticate, attachDarRole, enforceMfa];

/**
 * For the MFA setup endpoints. Accepts the short-lived enrolment token that
 * login hands to a user who MUST enrol before getting a session, or an ordinary
 * session. It deliberately skips the multi-factor gate — a user who has to
 * enrol cannot yet satisfy it — which is safe because setup/confirm only act on
 * an account that does not have MFA enabled.
 */
const enrollAuth = async (req, res, next) => {
  const token = bearerToken(req);
  if (token) {
    try {
      const { id } = mfaService.readMfaToken(token, 'enroll');
      const user = await userRepo.findByIdWithRelations(id);
      if (user && user.status === 'active') {
        req.user = user;
        req.userId = user.id;
        req.companyId = user.companyId;
        req.roleId = user.roleId;
        return attachDarRole(req, res, next);
      }
    } catch {
      // not an enrolment token — treat it as an ordinary access token below
    }
  }
  return authenticate(req, res, (err) => (err ? next(err) : attachDarRole(req, res, next)));
};

/** An ordinary session with no multi-factor gate (e.g. to read MFA status). */
const sessionAuth = [authenticate, attachDarRole];

/** Allows the request if the caller holds ANY of the given permissions. */
const requirePermission = (...permissions) => (req, res, next) => {
  if (permissions.some((p) => req.darPermissions.includes(p))) return next();
  return fail(res, 403, `Permission required: ${permissions.join(' or ')}`);
};

// ─── Rate limiting ───────────────────────────────────────────────────────────
// The ERP-wide limiter (100 req / 15 min per IP) is far too low for a device
// that syncs a queue of records, so the DAR namespace has its own, higher one.
// The generic limiter skips /api/v1/dar (see rateLimiter.middleware.js).

const darLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.DAR_RATE_LIMIT_MAX, 10) || 1500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' },
});

// Per-address limit for POST /auth/refresh. Phones on one carrier share an address, so it is generous;
// the per-user limit in refreshRotation.js is the real control. Counts are per instance (memory store).
const refreshLimiter = rateLimit({
  windowMs: config.refresh.rateLimitWindowMs,
  max: config.refresh.rateLimitIpMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many refresh requests. Please wait a moment and try again.', code: 'rate_limited' },
});

// ─── Photo upload ────────────────────────────────────────────────────────────

const uploadDir = path.join(process.cwd(), config.upload.dir, 'dar');
fs.mkdirSync(uploadDir, { recursive: true });

// The declared Content-Type is client-controlled and not reliable: the mobile
// app's HTTP client sends a photo as `application/octet-stream` when no type is
// set. So the declared type only screens out obviously wrong uploads here; the
// authoritative check is the file's real bytes (see acceptImage below).
const DECLARED_OK = new Set(['image/jpeg', 'image/png', 'application/octet-stream', 'binary/octet-stream']);

const storage = multer.diskStorage({
  destination: uploadDir,
  // Never trust the client's file name: use a random name, and give the file
  // its real extension once the bytes have been inspected.
  filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}.upload`),
});

const photoUpload = multer({
  storage,
  limits: { fileSize: config.upload.maxSize, files: 1 },
  fileFilter: (req, file, cb) => {
    if (DECLARED_OK.has(file.mimetype)) return cb(null, true);
    return cb(Object.assign(new Error('Only JPEG and PNG images are allowed'), { code: 'INVALID_FILE_TYPE' }));
  },
});

/** Accepts one optional `photo` file; multer failures become 4xx bodies. */
const acceptPhoto = (req, res, next) =>
  photoUpload.single('photo')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return fail(res, 413, 'Photo is too large');
    // Matches the wording the app already knows how to surface.
    return fail(res, 400, `Upload error: ${err.message}`);
  });

/** '.jpg' / '.png' from the file's leading bytes, or null if it is neither. */
const detectImageExtension = async (filePath) => {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buffer = Buffer.alloc(8);
    await handle.read(buffer, 0, 8, 0);
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
    if (buffer.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
    return null;
  } catch {
    return null;
  } finally {
    if (handle) await handle.close();
  }
};

/**
 * Confirms the uploaded bytes really are a JPEG or PNG (BRD §7: uploads must be
 * validated) and renames the file to its true extension so it is served with
 * the right Content-Type. Updates `file.path` / `file.filename` in place.
 * Returns false (leaving the file for the caller to delete) if it is not an image.
 */
const acceptImage = async (file) => {
  const extension = await detectImageExtension(file.path);
  if (!extension) return false;
  const filename = file.filename.replace(/\.[^.]+$/, '') + extension;
  const target = path.join(path.dirname(file.path), filename);
  await fs.promises.rename(file.path, target);
  file.filename = filename;
  file.path = target;
  return true;
};

/** Public path (served by the static /uploads mount) for a stored photo. */
const publicPhotoPath = (file) => `/${config.upload.dir}/dar/${file.filename}`.replace(/\\/g, '/');

// ─── Error handler ───────────────────────────────────────────────────────────

/** Turns DAR errors into { success:false } bodies; anything else goes to the ERP handler. */
// eslint-disable-next-line no-unused-vars
const darErrorHandler = (err, req, res, next) => {
  if (err && err.darError) {
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    return fail(res, err.statusCode || 400, err.message, err.errors, err.code);
  }
  return next(err);
};

module.exports = {
  darAuth,
  sessionAuth,
  enrollAuth,
  requirePermission,
  darLimiter,
  refreshLimiter,
  acceptPhoto,
  acceptImage,
  publicPhotoPath,
  darErrorHandler,
};
