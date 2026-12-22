const express = require('express');
const rateLimit = require('express-rate-limit');
const {
  login,
  logout,
  refreshToken,
  getProfile,
  updateProfile,
  changePassword,
  logoutAll,
  getMyActivity,
} = require('../controllers/authController');
const { authenticateJWT } = require('../middlewares/authMiddleware');
const { loginRateLimiter, refreshRateLimiter } = require('../middlewares/rateLimiter');
const { loginRules, updateProfileRules, changePasswordRules } = require('../validators/authValidator');

const router = express.Router();

// Same strictness as the login limiter (10 attempts / 15 min), keyed by the
// authenticated account so users behind one hospital NAT don't share a bucket.
const changePasswordRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `change-password|${req.user ? req.user.id : 'anonymous'}`,
  message: {
    success: false,
    message: 'Too many password change attempts, please try again after 15 minutes',
  },
});

router.post('/login', loginRateLimiter, loginRules, login);
router.post('/logout', authenticateJWT, logout);
router.post('/logout-all', authenticateJWT, logoutAll);
router.post('/refresh-token', refreshRateLimiter, refreshToken);

router.get('/profile', authenticateJWT, getProfile);
router.put('/profile', authenticateJWT, updateProfileRules, updateProfile);
router.get('/profile/activity', authenticateJWT, getMyActivity);
router.post('/change-password', authenticateJWT, changePasswordRateLimiter, changePasswordRules, changePassword);

module.exports = router;
