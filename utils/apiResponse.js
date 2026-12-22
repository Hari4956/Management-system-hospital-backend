const HTTP_STATUS = require('../constants/httpStatus');

/**
 * Send standard success response
 */
const sendSuccess = (res, message = 'Success', data = null, statusCode = HTTP_STATUS.OK, meta = null) => {
  const responsePayload = {
    success: true,
    message,
    data,
  };
  if (meta) {
    responsePayload.meta = meta;
  }
  return res.status(statusCode).json(responsePayload);
};

/**
 * Send standard error response
 */
const sendError = (res, message = 'An error occurred', errors = null, statusCode = HTTP_STATUS.BAD_REQUEST) => {
  const responsePayload = {
    success: false,
    message,
  };
  if (errors) {
    responsePayload.errors = errors;
  }
  return res.status(statusCode).json(responsePayload);
};

module.exports = {
  sendSuccess,
  sendError,
};
