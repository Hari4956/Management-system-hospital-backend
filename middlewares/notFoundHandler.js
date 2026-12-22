const HTTP_STATUS = require('../constants/httpStatus');

const notFoundHandler = (req, res, next) => {
  res.status(HTTP_STATUS.NOT_FOUND).json({
    success: false,
    message: `Resource not found: ${req.originalUrl}`,
  });
};

module.exports = notFoundHandler;
