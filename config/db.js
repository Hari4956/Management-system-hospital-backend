const mongoose = require('mongoose');
const env = require('./env');

/**
 * Connect to MongoDB. Throws on failure (the caller decides whether to exit).
 * Never logs the connection string: it contains credentials.
 */
const connectDB = async () => {
  try {
    const conn = await mongoose.connect(env.mongoUri, {
      serverSelectionTimeoutMS: 5000,
    });
    console.log(`[Database] MongoDB connected (db: ${conn.connection.name})`);
    return conn;
  } catch (error) {
    console.error(`[Database Error] Could not connect to MongoDB: ${error.message}`);
    throw error;
  }
};

module.exports = connectDB;
