const HTTP_STATUS = require('../constants/httpStatus');
const env = require('../config/env');

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  let statusCode = Number(err.statusCode || err.status) || HTTP_STATUS.INTERNAL_SERVER_ERROR;
  let message = err.message || 'Internal server error';
  let errors = Array.isArray(err.errors) ? err.errors : null;

  if (err.name === 'ValidationError' && err.errors && typeof err.errors === 'object') {
    statusCode = HTTP_STATUS.BAD_REQUEST;
    message = 'Validation failure';
    errors = Object.values(err.errors).map((e) => ({ field: e.path, message: e.message }));
  } else if (err.name === 'CastError') {
    statusCode = HTTP_STATUS.BAD_REQUEST;
    message = 'Invalid id';
    errors = null;
  } else if (err.code === 11000 || err.code === 11001) {
    statusCode = HTTP_STATUS.CONFLICT;
    const field = Object.keys(err.keyValue || err.keyPattern || {})[0] || 'field';
    message = `Duplicate value for ${field}`;
    errors = null;
  } else if (err.type === 'entity.parse.failed') {
    statusCode = HTTP_STATUS.BAD_REQUEST;
    message = 'Malformed JSON body';
    errors = null;
  } else if (err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'Request body too large';
    errors = null;
  }

  if (statusCode < 400 || statusCode > 599) statusCode = HTTP_STATUS.INTERNAL_SERVER_ERROR;

  const isServerError = statusCode >= 500;
  if (isServerError) {
    console.error(`[Error Handler] ${err.name}: ${err.message}`);
    if (err.stack && env.nodeEnv === 'development') console.error(err.stack);
    message = 'Internal server error';
    errors = null;
  }

  const payload = { success: false, message };
  if (errors && errors.length) payload.errors = errors;
  if (env.nodeEnv === 'development' && err.stack) payload.stack = err.stack;

  return res.status(statusCode).json(payload);
};

module.exports = errorHandler;
