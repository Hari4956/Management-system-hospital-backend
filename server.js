const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const env = require('./config/env');
const connectDB = require('./config/db');
const seedDatabase = require('./config/seed');
const runMigrations = require('./config/migrations');
const errorHandler = require('./middlewares/errorHandler');
const notFoundHandler = require('./middlewares/notFoundHandler');
const { globalRateLimiter } = require('./middlewares/rateLimiter');

const healthRoutes = require('./routes/healthRoutes');
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const roleRoutes = require('./routes/roleRoutes');
const permissionRoutes = require('./routes/permissionRoutes');
const patientRoutes = require('./routes/patientRoutes');
const appointmentRoutes = require('./routes/appointmentRoutes');
const tokenRoutes = require('./routes/tokenRoutes');
const consultationRoutes = require('./routes/consultationRoutes');
const medicineRoutes = require('./routes/medicineRoutes');
const inventoryRoutes = require('./routes/inventoryRoutes');
const supplierRoutes = require('./routes/supplierRoutes');
const purchaseRoutes = require('./routes/purchaseRoutes');
const billingRoutes = require('./routes/billingRoutes');
const reportRoutes = require('./routes/reportRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const scheduleRoutes = require('./routes/scheduleRoutes');
const prescriptionRoutes = require('./routes/prescriptionRoutes');
const departmentRoutes = require('./routes/departmentRoutes');
const procedureRoutes = require('./routes/procedureRoutes');
const { startNotificationAlertJob } = require('./jobs/notificationAlerts');

const app = express();

// Plain key=value query parsing only: blocks `?status[$ne]=x` operator injection.
app.set('query parser', 'simple');
// Production runs behind a reverse proxy (needed for correct req.ip / rate limiting).
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Middlewares
app.use(helmet());
app.use(compression());

// CORS first, so error responses (e.g. malformed JSON → 400) still carry CORS headers
// and the browser shows the real error instead of a CORS failure.
const allowedOrigins = [env.clientUrl];
if (!env.isProduction) {
  allowedOrigins.push('http://localhost:5173', 'http://127.0.0.1:5173');
}
app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  })
);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(morgan(env.nodeEnv === 'development' ? 'dev' : 'combined'));

// Rate Limiting
app.use('/api', globalRateLimiter);

// Routes
app.use('/api/v1/health', healthRoutes);
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/roles', roleRoutes);
app.use('/api/v1/permissions', permissionRoutes);
app.use('/api/v1/patients', patientRoutes);
app.use('/api/v1/appointments', appointmentRoutes);
app.use('/api/v1/tokens', tokenRoutes);
app.use('/api/v1/consultations', consultationRoutes);
app.use('/api/v1/medicines', medicineRoutes);
app.use('/api/v1/inventory', inventoryRoutes);
app.use('/api/v1/suppliers', supplierRoutes);
app.use('/api/v1/purchases', purchaseRoutes);
app.use('/api/v1/bills', billingRoutes);
app.use('/api/v1/reports', reportRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/doctor-schedules', scheduleRoutes);
app.use('/api/v1/prescriptions', prescriptionRoutes);
app.use('/api/v1/departments', departmentRoutes);
app.use('/api/v1/procedures', procedureRoutes);
// Settings/audit/backups live at the /api/v1 root; auth is applied per-route
// inside settingsRoutes so unknown /api/v1/* paths still fall through to the 404 handler.
app.use('/api/v1', settingsRoutes);

// Base route greeting
app.get('/', (req, res) => {
  res.json({
    message: 'Welcome to the Cosmoplanet Aesthetics Hospital Management API',
    healthCheck: '/api/v1/health',
    authEndpoints: '/api/v1/auth',
  });
});

// Error & 404 Handlers
app.use(notFoundHandler);
app.use(errorHandler);

const PORT = env.port;
let server = null;

const startServer = async () => {
  try {
    await connectDB();
  } catch (error) {
    console.error('[Server] Database connection failed. Exiting.');
    process.exit(1);
  }

  await seedDatabase();
  await runMigrations();
  startNotificationAlertJob();

  server = app.listen(PORT, () => {
    console.log(`[Server] Server running in ${env.nodeEnv} mode on port ${PORT}`);
  });
};

process.on('unhandledRejection', (err) => {
  console.error(`[Server Error] Unhandled Rejection: ${err && err.message ? err.message : err}`);
  if (server) {
    server.close(() => process.exit(1));
  } else {
    process.exit(1);
  }
});

if (require.main === module) {
  startServer();
}

module.exports = app;
