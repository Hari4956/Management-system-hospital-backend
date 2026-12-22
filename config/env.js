const dotenv = require('dotenv');
const path = require('path');
const crypto = require('crypto');

dotenv.config({ path: path.join(__dirname, '../.env') });

// "Today", queues, day-wise reports and token numbers all use local day boundaries, so the
// process must run in the hospital's time zone even when hosted on a UTC server.
// Override with HOSPITAL_TIMEZONE (IANA name, e.g. Asia/Kolkata).
const hospitalTimeZone = (process.env.HOSPITAL_TIMEZONE || 'Asia/Kolkata').trim();
try {
  new Intl.DateTimeFormat('en-US', { timeZone: hospitalTimeZone });
  process.env.TZ = hospitalTimeZone;
} catch (e) {
  console.warn(`[Config] Invalid HOSPITAL_TIMEZONE "${hospitalTimeZone}"; using the server default time zone.`);
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

let jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  if (isProduction) {
    throw new Error('[Config] JWT_SECRET is not set. Refusing to start in production without it.');
  }
  jwtSecret = crypto.randomBytes(48).toString('hex');
  console.warn('==================================================================');
  console.warn('[Config WARNING] JWT_SECRET is not set. Using a random per-process');
  console.warn('[Config WARNING] secret: all tokens become invalid on restart.');
  console.warn('[Config WARNING] Set JWT_SECRET in server/.env.');
  console.warn('==================================================================');
}

const jwtRefreshSecret =
  process.env.JWT_REFRESH_SECRET ||
  crypto.createHash('sha256').update(`${jwtSecret}_refresh`).digest('hex');

// Strip trailing slashes: the browser Origin header never has one.
const clientUrl = (process.env.CLIENT_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');

module.exports = {
  port: process.env.PORT || 5000,
  nodeEnv,
  isProduction,
  mongoUri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/hospital_db',
  jwtSecret,
  jwtRefreshSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  clientUrl,
  hospitalTimeZone: process.env.TZ,
};
