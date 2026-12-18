const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { verifyToken, verifySuperAdmin } = require('../middleware/auth.middleware');
const { requireTenant } = require('../middleware/tenantMiddleware');
const aiWalletService = require('../services/ai/aiWallet.service');
const Notification = require('../models/notification.model');

/**
 * GET /api/ai-wallet
 * Returns the AI Token balance, usage stats, and warning level for the authenticated user's hospital.
 * Strictly omits platform owner contact info (only exposed to Hospital Admin & Super Admin).
 */
router.get('/', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user?.hospitalId;

        if (!hospitalId) {
            return res.status(400).json({
                success: false,
                message: 'No hospital is associated with the authenticated user.'
            });
        }

        const walletStats = await aiWalletService.getWalletStats(hospitalId);

        res.status(200).json({
            success: true,
            wallet: walletStats
        });
    } catch (error) {
        console.error('[AI Wallet Route] Error fetching AI token balance:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve AI token details.'
        });
    }
});

/**
 * GET /api/ai-wallet/status
 * Lightweight status-only check for the authenticated user's hospital AI token quota.
 */
router.get('/status', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user?.hospitalId;

        if (!hospitalId) {
            return res.status(400).json({
                success: false,
                message: 'No hospital is associated with the authenticated user.'
            });
        }

        const balanceCheck = await aiWalletService.checkBalance(hospitalId);

        res.status(200).json({
            success: true,
            allowed: balanceCheck.allowed,
            wallet: balanceCheck.wallet,
            warningLevel: balanceCheck.warningLevel,
            warningMessage: balanceCheck.warningMessage || null
        });
    } catch (error) {
        console.error('[AI Wallet Route] Error checking status:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to check AI token status.'
        });
    }
});

/**
 * GET /api/ai-wallet/usage
 * Returns recent AI token usage history logs for the authenticated user's hospital.
 */
router.get('/usage', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user?.hospitalId;
        const limit = parseInt(req.query.limit, 10) || 30;

        if (!hospitalId) {
            return res.status(400).json({
                success: false,
                message: 'No hospital is associated with the authenticated user.'
            });
        }

        const logs = await aiWalletService.getUsageHistory(hospitalId, limit);

        res.status(200).json({
            success: true,
            logs
        });
    } catch (error) {
        console.error('[AI Wallet Route] Error fetching usage history:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve AI token usage history.'
        });
    }
});

/**
 * GET /api/ai-wallet/transactions
 * Paginated transaction history with doctor-level breakdown.
 */
router.get('/transactions', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user?.hospitalId;
        const page = parseInt(req.query.page, 10) || 1;
        const limit = parseInt(req.query.limit, 10) || 30;

        if (!hospitalId) {
            return res.status(400).json({
                success: false,
                message: 'No hospital is associated with the authenticated user.'
            });
        }

        const result = await aiWalletService.getTransactions(hospitalId, { page, limit });

        res.status(200).json({
            success: true,
            ...result
        });
    } catch (error) {
        console.error('[AI Wallet Route] Error fetching transactions:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve AI token transactions.'
        });
    }
});

/**
 * POST /api/ai-wallet/request-tokens
 * Allows a Doctor to send an in-app notification to their Hospital Admin requesting more AI tokens.
 */
router.post('/request-tokens', verifyToken, requireTenant, async (req, res) => {
    try {
        const hospitalId = String(req.hospitalId || req.user?.hospitalId || '').trim();
        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Valid hospital context is required.' });
        }

        const doctorName = req.user?.name || req.user?.username || 'Doctor';
        const customNote = String(req.body?.note || '').trim();
        const wallet = await aiWalletService.getOrCreateWallet(hospitalId);
        const remaining = Number(wallet?.remainingTokens || 0).toLocaleString('en-IN');

        const message = `AI Token Request: ${doctorName} requested additional AI Tokens (Remaining: ${remaining} Tokens).${customNote ? ` Note: ${customNote}` : ''}`;

        const notification = await Notification.create({
            senderId: req.user._id,
            hospitalId: new mongoose.Types.ObjectId(hospitalId),
            recipientRole: 'hospitaladmin',
            message,
            referenceType: 'AITokens',
            referenceId: new mongoose.Types.ObjectId(hospitalId),
            patientId: 'AI_TOKENS'
        });

        res.status(201).json({
            success: true,
            message: 'Request sent to your Hospital Admin.',
            notificationId: notification._id
        });
    } catch (error) {
        console.error('[AI Wallet Route] Error sending token request notification:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to notify Hospital Admin.'
        });
    }
});

/**
 * GET /api/ai-wallet/admin/hospitals
 * Super Admin / Central Admin endpoint to view AI tokens across all hospitals.
 */
router.get('/admin/hospitals', verifySuperAdmin, async (req, res) => {
    try {
        const hospitalWallets = await aiWalletService.getAllHospitalWallets();

        res.status(200).json({
            success: true,
            hospitals: hospitalWallets
        });
    } catch (error) {
        console.error('[AI Wallet Admin Route] Error fetching all hospital AI tokens:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to retrieve hospital AI token allocations.'
        });
    }
});

/**
 * POST /api/ai-wallet/admin/recharge
 * Legacy Super Admin endpoint bridged to token top-up.
 */
router.post('/admin/recharge', verifySuperAdmin, async (req, res) => {
    try {
        const { hospitalId, amount } = req.body;

        if (!hospitalId || !amount || Number(amount) <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Valid hospitalId and positive token amount are required.'
            });
        }

        const updatedWallet = await aiWalletService.addBudget(hospitalId, Number(amount));

        res.status(200).json({
            success: true,
            message: `Successfully added ${Math.round(Number(amount)).toLocaleString('en-IN')} AI Tokens to hospital.`,
            wallet: updatedWallet
        });
    } catch (error) {
        console.error('[AI Wallet Admin Route] Error adding AI tokens:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Failed to add AI tokens.'
        });
    }
});

module.exports = router;
