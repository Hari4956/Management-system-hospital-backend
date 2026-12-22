const Permission = require('../models/Permission');
const { sendSuccess } = require('../utils/apiResponse');

// GET /api/v1/permissions
const getPermissions = async (req, res, next) => {
  try {
    const permissions = await Permission.find().sort({ module: 1, permissionKey: 1 });
    return sendSuccess(res, 'Permissions retrieved successfully', permissions);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getPermissions,
};
