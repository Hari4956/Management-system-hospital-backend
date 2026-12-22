const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32);

/**
 * Staff usually share one internet connection (one IP for the whole clinic), so limits are
 * counted per signed-in session (hash of the bearer token) and only fall back to the IP for
 * anonymous traffic. Invalid tokens are rejected with 401 by authentication anyway.
 */
const perSessionOrIp = (req) => {
  const auth = req.headers && req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.length > 20) return `tok:${sha(auth.slice(7))}`;
  return `ip:${req.ip}`;
};

const globalRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: (req) => (perSessionOrIp(req).startsWith('tok:') ? 1500 : 300),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: perSessionOrIp,
  message: {
    success: false,
    message: 'Too many requests, please wait a few minutes and try again',
  },
});

// Strict limiter for credential endpoints: 10 attempts / 15 min per IP + email.
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const email = req.body && typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `${req.ip}|${email}`;
  },
  message: {
    success: false,
    message: 'Too many login attempts, please try again after 15 minutes',
  },
});

// Session refresh: counted per refresh token, so a whole clinic behind one IP is not
// logged out together when their 8-hour tokens expire at the same time in the morning.
const refreshRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const t = req.body && typeof req.body.refreshToken === 'string' ? req.body.refreshToken : '';
    return t ? `rt:${sha(t)}` : `ip:${req.ip}`;
  },
  message: {
    success: false,
    message: 'Too many session refresh attempts, please sign in again',
  },
});

module.exports = globalRateLimiter;
module.exports.globalRateLimiter = globalRateLimiter;
module.exports.loginRateLimiter = loginRateLimiter;
module.exports.refreshRateLimiter = refreshRateLimiter;
