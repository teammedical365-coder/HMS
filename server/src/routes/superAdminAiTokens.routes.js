const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { verifyToken, requireRole } = require('../middleware/auth.middleware');
const aiWalletService = require('../services/ai/aiWallet.service');
const PlatformSettings = require('../models/platformSettings.model');
const Hospital = require('../models/hospital.model');

const superAdminOnly = [verifyToken, requireRole('superadmin', 'centraladmin')];

/**
 * GET /api/super-admin/ai-tokens/hospitals
 * List all hospitals with total, used, remaining tokens, isActive, and doctor count.
 */
router.get('/hospitals', ...superAdminOnly, async (req, res) => {
    try {
        const [hospitals, supportContact] = await Promise.all([
            aiWalletService.getAllHospitalWallets(),
            PlatformSettings.getSupportContact()
        ]);

        res.status(200).json({
            success: true,
            hospitals,
            supportContact
        });
    } catch (error) {
        console.error('[Super Admin AI Tokens] Error listing hospitals:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve hospital AI token allocations.'
        });
    }
});

/**
 * POST /api/super-admin/ai-tokens/hospitals/:hospitalId/add
 * Add-on tokens and/or toggle isActive, recording top-up audit log.
 */
router.post('/hospitals/:hospitalId/add', ...superAdminOnly, async (req, res) => {
    try {
        const { hospitalId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Invalid hospitalId.' });
        }

        const hospital = await Hospital.findById(hospitalId).select('_id name').lean();
        if (!hospital) {
            return res.status(404).json({ success: false, message: 'Hospital not found.' });
        }

        const { amount = 0, isActive, note = '' } = req.body || {};
        const parsedAmount = Number(amount);
        if (Number.isNaN(parsedAmount) || parsedAmount < 0) {
            return res.status(400).json({ success: false, message: 'Token amount must be a valid non-negative number.' });
        }
        if (parsedAmount === 0 && typeof isActive !== 'boolean') {
            return res.status(400).json({ success: false, message: 'Specify a positive token amount or an isActive status toggle.' });
        }

        const result = await aiWalletService.addTokensAndUpdateStatus({
            hospitalId,
            amount: parsedAmount,
            isActive,
            note: String(note || '').trim(),
            addedBy: req.user?._id || null,
            addedByName: req.user?.name || req.user?.username || 'Super Admin'
        });

        res.status(200).json({
            success: true,
            message: parsedAmount > 0
                ? `Added ${Math.round(parsedAmount).toLocaleString('en-IN')} AI Tokens to ${hospital.name}.`
                : `Updated AI Token status for ${hospital.name}.`,
            hospitalId,
            hospitalName: hospital.name,
            wallet: result.wallet,
            transactions: result.transactions
        });
    } catch (error) {
        console.error('[Super Admin AI Tokens] Error adding tokens:', error);
        res.status(400).json({
            success: false,
            message: error.message || 'Failed to update hospital AI tokens.'
        });
    }
});

/**
 * GET /api/super-admin/ai-tokens/hospitals/:hospitalId/usage
 * Doctor-wise usage breakdown and recent logs for any hospital.
 */
router.get('/hospitals/:hospitalId/usage', ...superAdminOnly, async (req, res) => {
    try {
        const { hospitalId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Invalid hospitalId.' });
        }

        const [hospital, summary] = await Promise.all([
            Hospital.findById(hospitalId).select('name hospitalCode city').lean(),
            aiWalletService.getHospitalSummary(hospitalId)
        ]);

        if (!hospital) {
            return res.status(404).json({ success: false, message: 'Hospital not found.' });
        }

        res.status(200).json({
            success: true,
            hospital: {
                hospitalId: hospital._id,
                hospitalName: hospital.name,
                hospitalCode: hospital.hospitalCode || '',
                city: hospital.city || ''
            },
            tokens: summary.tokens,
            doctors: summary.doctors,
            recentLogs: summary.recentLogs
        });
    } catch (error) {
        console.error('[Super Admin AI Tokens] Error fetching hospital usage:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve hospital AI token usage.'
        });
    }
});

/**
 * GET /api/super-admin/ai-tokens/support-contact
 * Read current platform support phone & email.
 */
router.get('/support-contact', ...superAdminOnly, async (req, res) => {
    try {
        const supportContact = await PlatformSettings.getSupportContact();
        res.status(200).json({ success: true, supportContact });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Failed to load support contact.' });
    }
});

/**
 * PUT /api/super-admin/ai-tokens/support-contact
 * Update platform support phone & email shown to Hospital Admins.
 */
router.put('/support-contact', ...superAdminOnly, async (req, res) => {
    try {
        const phone = String(req.body?.phone || '').trim();
        const email = String(req.body?.email || '').trim();

        if (!phone || phone.replace(/\D/g, '').length < 7) {
            return res.status(400).json({ success: false, message: 'Valid support phone number is required.' });
        }
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Valid support email address is required.' });
        }

        const supportContact = await PlatformSettings.updateSupportContact({
            phone,
            email,
            userId: req.user?._id || null,
            userName: req.user?.name || req.user?.username || 'Super Admin'
        });

        res.status(200).json({
            success: true,
            message: 'Platform support contact updated successfully.',
            supportContact
        });
    } catch (error) {
        console.error('[Super Admin AI Tokens] Error updating support contact:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to update platform support contact.'
        });
    }
});

module.exports = router;
