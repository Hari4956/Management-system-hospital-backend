const { body, validationResult } = require('express-validator');
const HTTP_STATUS = require('../constants/httpStatus');

const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(HTTP_STATUS.BAD_REQUEST).json({
      success: false,
      message: 'Validation failure',
      errors: errors.array().map((err) => ({ field: err.path, message: err.msg })),
    });
  }
  next();
};

const loginRules = [
  body('email').isString().withMessage('Please provide a valid email address').bail().trim().isEmail().withMessage('Please provide a valid email address'),
  body('password').isString().withMessage('Password is required').bail().notEmpty().withMessage('Password is required'),
  validate,
];

const createUserRules = [
  body('name').notEmpty().withMessage('User name is required'),
  body('email').isString().bail().trim().isEmail().withMessage('Valid email is required'),
  body('phone').isString().withMessage('Phone number is required').bail().trim().notEmpty().withMessage('Phone number is required'),
  body('password').isString().withMessage('Password must be at least 6 characters').bail().isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
  body('roleId').isMongoId().withMessage('Role selection is required'),
  validate,
];

const createRoleRules = [
  body('roleName').isString().bail().trim().notEmpty().withMessage('Role name is required'),
  body('description').isString().bail().trim().notEmpty().withMessage('Role description is required'),
  body('permissions').isArray({ min: 1 }).withMessage('Permissions must be a non-empty array'),
  validate,
];

// ---------------------------------------------------------------------------
// Self-service profile (PUT /auth/profile)
// ---------------------------------------------------------------------------

const PHONE_RE = /^\+?\d{10,15}$/;
const NAME_RE = /^[\p{L}][\p{L}\p{M} .'-]*$/u;
const REG_NO_RE = /^[A-Za-z0-9/.\- ]*$/;
const GENDERS = ['', 'Male', 'Female', 'Other', 'Prefer not to say'];
const MAX_PHOTO_BYTES = 300 * 1024;
const DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Strip spaces, dashes, dots and parentheses so "+91 98765-43210" validates. */
const normalizePhone = (v) => (typeof v === 'string' ? v.replace(/[\s\-().]/g, '') : v);

const mustBeString = (field) =>
  body(field).optional({ values: 'undefined' }).isString().withMessage(`${field} must be text`).bail();

/** '' clears the photo; otherwise an https URL or a small base64 image data URL. */
const isValidPhoto = (value) => {
  if (value === '') return true;
  if (value.startsWith('data:')) {
    const m = DATA_URL_RE.exec(value);
    if (!m) throw new Error('Photo must be a PNG, JPEG, WebP or GIF image');
    const b64 = m[2];
    const bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
    if (bytes > MAX_PHOTO_BYTES) throw new Error('Photo must be 300 KB or smaller');
    return true;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Photo must be an https URL or an uploaded image');
  }
  if (url.protocol !== 'https:' || value.length > 2048) {
    throw new Error('Photo must be an https URL or an uploaded image');
  }
  return true;
};

const isSaneBirthDate = (value) => {
  if (value === '' || value === null) return true;
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) throw new Error('Date of birth must be a valid date (YYYY-MM-DD)');
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error('Date of birth must be a valid date (YYYY-MM-DD)');
  const now = new Date();
  if (d > now) throw new Error('Date of birth cannot be in the future');
  if (d.getUTCFullYear() < 1900) throw new Error('Date of birth looks incorrect');
  const minAdult = new Date(Date.UTC(now.getUTCFullYear() - 16, now.getUTCMonth(), now.getUTCDate()));
  if (d > minAdult) throw new Error('You must be at least 16 years old');
  return true;
};

const updateProfileRules = [
  mustBeString('name')
    .trim()
    .isLength({ min: 2, max: 80 })
    .withMessage('Name must be 2-80 characters')
    .bail()
    .matches(NAME_RE)
    .withMessage('Name can contain letters, spaces, dots, apostrophes and hyphens only'),
  mustBeString('phone')
    .customSanitizer(normalizePhone)
    .matches(PHONE_RE)
    .withMessage('Phone must be 10-15 digits (optionally starting with +)'),
  mustBeString('gender').trim().isIn(GENDERS).withMessage(`Gender must be one of: ${GENDERS.filter(Boolean).join(', ')}`),
  body('dateOfBirth')
    .optional({ values: 'undefined' })
    .custom((v) => v === null || typeof v === 'string')
    .withMessage('Date of birth must be a valid date (YYYY-MM-DD)')
    .bail()
    .custom(isSaneBirthDate),
  mustBeString('address').trim().isLength({ max: 300 }).withMessage('Address must be at most 300 characters'),
  mustBeString('qualification').trim().isLength({ max: 120 }).withMessage('Qualification must be at most 120 characters'),
  mustBeString('bio').trim().isLength({ max: 500 }).withMessage('Bio must be at most 500 characters'),
  mustBeString('emergencyContactName')
    .trim()
    .custom((v) => v === '' || (v.length >= 2 && v.length <= 80))
    .withMessage('Emergency contact name must be 2-80 characters'),
  mustBeString('emergencyContactPhone')
    .customSanitizer(normalizePhone)
    .custom((v) => v === '' || PHONE_RE.test(v))
    .withMessage('Emergency contact phone must be 10-15 digits (optionally starting with +)'),
  mustBeString('profilePhoto').trim().custom(isValidPhoto),
  mustBeString('specialization').trim().isLength({ max: 80 }).withMessage('Specialization must be at most 80 characters'),
  mustBeString('registrationNumber')
    .trim()
    .isLength({ max: 40 })
    .withMessage('Registration number must be at most 40 characters')
    .bail()
    .matches(REG_NO_RE)
    .withMessage('Registration number can contain letters, digits, spaces, / . and - only'),
  validate,
];

const changePasswordRules = [
  body('currentPassword').isString().withMessage('Current password is required').bail().notEmpty().withMessage('Current password is required'),
  body('newPassword')
    .isString()
    .withMessage('New password is required')
    .bail()
    .isLength({ min: 8, max: 128 })
    .withMessage('New password must be 8-128 characters'),
  validate,
];

module.exports = {
  loginRules,
  createUserRules,
  createRoleRules,
  updateProfileRules,
  changePasswordRules,
};
