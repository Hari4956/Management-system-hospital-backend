const mongoose = require('mongoose');
const { sendSuccess } = require('../utils/apiResponse');

const getHealthStatus = (req, res) => {
  const dbStateMap = {
    0: 'Disconnected',
    1: 'Connected',
    2: 'Connecting',
    3: 'Disconnecting',
  };

  const dbState = dbStateMap[mongoose.connection.readyState] || 'Unknown';

  const healthData = {
    status: 'UP',
    system: 'Small Hospital Inventory & Billing System API',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    database: {
      status: dbState,
      isConnected: mongoose.connection.readyState === 1,
    },
    environment: process.env.NODE_ENV || 'development',
  };

  return sendSuccess(res, 'API Health Check Passed', healthData);
};

module.exports = {
  getHealthStatus,
};
