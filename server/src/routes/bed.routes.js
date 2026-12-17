const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/auth.middleware');
const BedMaster = require('../models/bed.model');
const { getTenantModels } = require('../db/tenantModels');
const { requireTenant } = require('../middleware/tenantMiddleware');

const getBedModel = (req) => {
    if (req.tenantDb) return getTenantModels(req.tenantDb).Bed;
    return BedMaster;
};

// Middleware for Admin access
const verifyAdminAccess = async (req, res, next) => {
    try {
        await verifyToken(req, res, () => {
            const roleName = (req.user._roleData?.name || String(req.user.role || '')).toLowerCase().replace(/\s+/g, '');
            const allowed = ['hospitaladmin', 'centraladmin', 'superadmin', 'admin', 'otmanager', 'otstaff', 'receptionist', 'reception'];
            if (allowed.includes(roleName)) {
                next();
            } else {
                res.status(403).json({ success: false, message: 'Admin access required' });
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal error' });
    }
};

// GET /api/beds - List beds
router.get('/', verifyToken, requireTenant, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const query = { hospitalId };
        
        if (req.query.ward) query.ward = req.query.ward;
        if (req.query.status) query.status = req.query.status;
        
        const Bed = getBedModel(req);
        const beds = await Bed.find(query)
            .populate('currentPatient', 'name patientId mrn')
            .populate('currentAdmission', 'admissionDate')
            .sort({ ward: 1, bedNumber: 1 })
            .lean();
        
        console.log(`GET /api/beds query:`, query, `found: ${beds.length} beds using model ${Bed.modelName}`);
            
        res.json({ success: true, beds });
    } catch (err) {
        console.error('[GET /api/beds] Error:', err);
        res.status(500).json({ success: false, message: 'Error fetching beds' });
    }
});

// POST /api/beds - Create a bed (Admin only)
router.post('/', verifyAdminAccess, requireTenant, async (req, res) => {
    try {
        const bedNumber = String(req.body.bedNumber || '').trim();
        const ward = String(req.body.ward || '').trim();
        const bedType = req.body.bedType || 'General';
        const hospitalId = req.hospitalId || req.user.hospitalId;

        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required to create a bed' });
        }
        if (!bedNumber || !ward) {
            return res.status(400).json({ success: false, message: 'Bed number and ward are required' });
        }
        
        const Bed = getBedModel(req);
        const existing = await Bed.findOne({ hospitalId, bedNumber, ward });
        if (existing) {
            return res.status(400).json({ success: false, message: 'Bed already exists in this ward' });
        }
        
        const bed = new Bed({
            hospitalId,
            bedNumber,
            ward,
            bedType
        });
        
        await bed.save();

        const io = req.app.get('io');
        if (io) {
            io.to(`hospital_${hospitalId}`).emit('bed_status_changed', {
                bedId: bed._id,
                status: bed.status,
                ward: bed.ward,
                bedNumber: bed.bedNumber,
                timestamp: new Date()
            });
        }

        res.status(201).json({ success: true, message: 'Bed created', bed });
    } catch (err) {
        console.error('[POST /api/beds] Error creating bed:', err);
        if (err.name === 'ValidationError') {
            const firstMsg = Object.values(err.errors || {})[0]?.message || err.message;
            return res.status(400).json({ success: false, message: firstMsg });
        }
        if (err.code === 11000) {
            return res.status(400).json({ success: false, message: 'Bed already exists in this ward' });
        }
        res.status(500).json({ success: false, message: err.message || 'Error creating bed' });
    }
});

// PUT /api/beds/:id - Update bed (Admin only)
router.put('/:id', verifyAdminAccess, requireTenant, async (req, res) => {
    try {
        const { bedNumber, ward, bedType, status } = req.body;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const Bed = getBedModel(req);
        
        const bed = await Bed.findOne({ _id: req.params.id, hospitalId });
        if (!bed) return res.status(404).json({ success: false, message: 'Bed not found' });
        
        if (bedNumber || ward) {
            const check = await Bed.findOne({ 
                hospitalId: bed.hospitalId, 
                bedNumber: bedNumber || bed.bedNumber, 
                ward: ward || bed.ward,
                _id: { $ne: bed._id }
            });
            if (check) return res.status(400).json({ success: false, message: 'Another bed with this number and ward exists' });
        }
        
        if (bedNumber) bed.bedNumber = bedNumber;
        if (ward) bed.ward = ward;
        if (bedType) bed.bedType = bedType;
        if (status && bed.status !== status) {
            // Cannot manually change status if occupied via admission flow
            if (bed.status === 'OCCUPIED' && status === 'AVAILABLE') {
                return res.status(400).json({ success: false, message: 'Cannot mark occupied bed as available directly. Please discharge patient.' });
            }
            if (bed.status === 'AVAILABLE' && status === 'OCCUPIED') {
                 return res.status(400).json({ success: false, message: 'Cannot mark available bed as occupied directly. Please admit patient.' });
            }
            bed.status = status; // e.g. for MAINTENANCE
        }
        
        await bed.save();

        const io = req.app.get('io');
        if (io) {
            io.to(`hospital_${bed.hospitalId}`).emit('bed_status_changed', {
                bedId: bed._id,
                status: bed.status,
                ward: bed.ward,
                bedNumber: bed.bedNumber,
                timestamp: new Date()
            });
        }

        res.json({ success: true, message: 'Bed updated', bed });
    } catch (err) {
        console.error('[PUT /api/beds/:id] Error updating bed:', err);
        if (err.name === 'ValidationError') {
            const firstMsg = Object.values(err.errors || {})[0]?.message || err.message;
            return res.status(400).json({ success: false, message: firstMsg });
        }
        res.status(500).json({ success: false, message: err.message || 'Error updating bed' });
    }
});

// DELETE /api/beds/:id - Delete bed (Admin only)
router.delete('/:id', verifyAdminAccess, requireTenant, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const Bed = getBedModel(req);
        const bed = await Bed.findOne({ _id: req.params.id, hospitalId });
        if (!bed) return res.status(404).json({ success: false, message: 'Bed not found' });
        
        if (bed.status === 'OCCUPIED') {
            return res.status(400).json({ success: false, message: 'Cannot delete an occupied bed' });
        }
        
        await Bed.findOneAndDelete({ _id: req.params.id, hospitalId });

        const io = req.app.get('io');
        if (io) {
            io.to(`hospital_${bed.hospitalId}`).emit('bed_status_changed', {
                bedId: bed._id,
                status: 'DELETED',
                ward: bed.ward,
                bedNumber: bed.bedNumber,
                timestamp: new Date()
            });
        }

        res.json({ success: true, message: 'Bed deleted' });
    } catch (err) {
        console.error('[DELETE /api/beds/:id] Error deleting bed:', err);
        res.status(500).json({ success: false, message: 'Error deleting bed' });
    }
});

module.exports = router;
