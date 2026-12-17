const express = require('express');
const router = express.Router();
const searchController = require('../controllers/search.controller');
const { verifyToken } = require('../middleware/auth.middleware');
const { resolveTenant } = require('../middleware/tenantMiddleware');

router.get('/', verifyToken, resolveTenant, searchController.globalSearch);

module.exports = router;
