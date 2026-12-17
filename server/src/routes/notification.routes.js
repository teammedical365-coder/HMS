const express = require('express');
const router = express.Router();
const Notification = require('../models/notification.model');
const { verifyToken } = require('../middleware/auth.middleware');
const { requireTenant } = require('../middleware/tenantMiddleware');

// GET all notifications for a user/role within their hospital tenant
router.get('/', verifyToken, requireTenant, async (req, res) => {
    try {
        const userId = req.user.id || req.user._id;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const role = typeof req.user.role === 'string'
            ? req.user.role.toLowerCase()
            : req.user._roleData?.name?.toLowerCase();

        // Find notifications strictly scoped to the user's hospital
        const notifications = await Notification.find({
            hospitalId,
            $or: [
                { recipientId: userId },
                ...(role ? [{ recipientRole: role }] : [])
            ]
        })
            .populate('senderId', 'name')
            .sort({ createdAt: -1 })
            .limit(50);

        res.json({ success: true, data: notifications });
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Marking single notification as read (hospital + recipient scoped)
router.patch('/:id/read', verifyToken, requireTenant, async (req, res) => {
    try {
        const id = req.params.id;
        const userId = req.user.id || req.user._id;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const role = typeof req.user.role === 'string'
            ? req.user.role.toLowerCase()
            : req.user._roleData?.name?.toLowerCase();

        const notification = await Notification.findOneAndUpdate(
            {
                _id: id,
                hospitalId,
                $or: [
                    { recipientId: userId },
                    ...(role ? [{ recipientRole: role }] : [])
                ]
            },
            { status: 'Read' },
            { new: true }
        );
        if (!notification) {
            return res.status(404).json({ success: false, message: 'Notification not found' });
        }
        res.json({ success: true, data: notification });
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Mark all as read within user's hospital
router.patch('/read-all', verifyToken, requireTenant, async (req, res) => {
    try {
        const userId = req.user.id || req.user._id;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const role = typeof req.user.role === 'string'
            ? req.user.role.toLowerCase()
            : req.user._roleData?.name?.toLowerCase();

        await Notification.updateMany({
            hospitalId,
            $or: [
                { recipientId: userId },
                ...(role ? [{ recipientRole: role }] : [])
            ],
            status: 'Unread'
        }, { status: 'Read' });

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

module.exports = router;
