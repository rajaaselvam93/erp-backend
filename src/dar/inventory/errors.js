/** Business-rule failure. `code` is machine-readable so the app can branch on it; `status` is the HTTP code. */
class InventoryError extends Error {
  constructor(code, message, { status = 422, details = null } = {}) {
    super(message);
    this.name = 'InventoryError';
    this.code = code;
    this.statusCode = status;
    this.details = details;
    this.errors = Array.isArray(details) ? details : null;
    this.darError = true; // picked up by darErrorHandler
  }
}

module.exports = { InventoryError };
