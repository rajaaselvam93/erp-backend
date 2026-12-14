const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../config');

const generateToken = (payload) => {
  return jwt.sign(payload, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn,
    issuer: 'evvo-erp',
    audience: 'evvo-erp-client',
  });
};

const generateRefreshToken = (payload) => {
  return jwt.sign(payload, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshExpiresIn,
    issuer: 'evvo-erp',
    audience: 'evvo-erp-client',
  });
};

const verifyToken = (token) => {
  return jwt.verify(token, config.jwt.secret, {
    issuer: 'evvo-erp',
    audience: 'evvo-erp-client',
  });
};

const verifyRefreshToken = (token) => {
  return jwt.verify(token, config.jwt.refreshSecret, {
    issuer: 'evvo-erp',
    audience: 'evvo-erp-client',
  });
};

const decodeToken = (token) => {
  return jwt.decode(token);
};

const generateTokenPair = (payload) => {
  const accessToken = generateToken(payload);
  // jti keeps two refresh tokens minted for one user in the same second distinct.
  // Without it the token is byte-identical, which a unique index on the token hash
  // (refresh-token rotation, Stage 1) would reject.
  const refreshToken = generateRefreshToken({ id: payload.id, jti: crypto.randomUUID() });
  return { accessToken, refreshToken };
};

module.exports = {
  generateToken,
  generateRefreshToken,
  verifyToken,
  verifyRefreshToken,
  decodeToken,
  generateTokenPair,
};
