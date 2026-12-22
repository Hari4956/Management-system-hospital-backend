const jwt = require('jsonwebtoken');
const env = require('../config/env');

const buildPayload = (user) => ({
  id: String(user._id || user.id),
  tv: Number(user.tokenVersion) || 0,
});

/** Short-lived access token (type: 'access'). */
const generateToken = (user, expiresIn = env.jwtExpiresIn) =>
  jwt.sign({ ...buildPayload(user), type: 'access' }, env.jwtSecret, { expiresIn });

/** Long-lived refresh token (type: 'refresh'), signed with a separate secret. */
const generateRefreshToken = (user, expiresIn = env.jwtRefreshExpiresIn) =>
  jwt.sign({ ...buildPayload(user), type: 'refresh' }, env.jwtRefreshSecret, { expiresIn });

/** Verify an access token. Throws if invalid, expired, or not an access token. */
const verifyToken = (token) => {
  const decoded = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] });
  if (!decoded || decoded.type !== 'access') {
    throw new Error('Invalid token type');
  }
  return decoded;
};

/** Verify a refresh token. Throws if invalid, expired, or not a refresh token. */
const verifyRefreshToken = (token) => {
  const decoded = jwt.verify(token, env.jwtRefreshSecret, { algorithms: ['HS256'] });
  if (!decoded || decoded.type !== 'refresh') {
    throw new Error('Invalid token type');
  }
  return decoded;
};

module.exports = {
  generateToken,
  generateRefreshToken,
  verifyToken,
  verifyRefreshToken,
};
