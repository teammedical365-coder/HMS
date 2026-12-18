const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { verifyToken, requireRole } = require('../middleware/auth.middleware');
const { requireTenant } = require('../middleware/tenantMiddleware');
const aiWalletService = require('../services/ai/aiWallet.service');

const hospitalAdminOnly = [verifyToken, requireTenant, requireRole('hospitaladmin', 'admin')];

/**
 * GET /api/hospital/ai-tokens/summary
 * Returns the authenticated hospital's token balance, platform support contact, and doctor-wise usage breakdown.
 */
router.get('/summary', ...hospitalAdminOnly, async (req, res) => {
    try {
        const hospitalId = String(req.hospitalId || req.user?.hospitalId || '').trim();
        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Invalid hospital tenant context.' });
        }

        const summary = await aiWalletService.getHospitalSummary(hospitalId);

        res.status(200).json({
            success: true,
            ...summary
        });
    } catch (error) {
        console.error('[Hospital AI Tokens] Error fetching summary:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve hospital AI token summary.'
        });
    }
});

/**
 * GET /api/hospital/ai-tokens/doctors/:doctorId/logs
 * Detailed usage logs for a specific doctor strictly scoped to the caller's hospitalId.
 */
router.get('/doctors/:doctorId/logs', ...hospitalAdminOnly, async (req, res) => {
    try {
        const hospitalId = String(req.hospitalId || req.user?.hospitalId || '').trim();
        const { doctorId } = req.params;

        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Invalid hospital tenant context.' });
        }
        if (!mongoose.Types.ObjectId.isValid(doctorId)) {
            return res.status(400).json({ success: false, message: 'Invalid doctorId.' });
        }

        const page = parseInt(req.query.page, 10) || 1;
        const limit = parseInt(req.query.limit, 10) || 50;
        const result = await aiWalletService.getDoctorLogs(hospitalId, doctorId, { page, limit });

        res.status(200).json({
            success: true,
            doctorId,
            ...result
        });
    } catch (error) {
        console.error('[Hospital AI Tokens] Error fetching doctor logs:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve doctor AI token usage logs.'
        });
    }
});

module.exports = router;
