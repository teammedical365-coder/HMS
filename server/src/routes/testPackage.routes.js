const express = require('express');
const router = express.Router();
const TestPackage = require('../models/testPackage.model');
const { verifyToken, verifyAdminOrSuperAdmin } = require('../middleware/auth.middleware');
const { resolveTenant, isPlatformAdminUser } = require('../middleware/tenantMiddleware');

// 1. GET ALL TEST PACKAGES (Hospital-scoped + global templates)
router.get('/', verifyToken, resolveTenant, async (req, res) => {
    try {
        const isPlatformAdmin = isPlatformAdminUser(req.user);
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const query = isPlatformAdmin
            ? {}
            : { $or: [{ hospitalId }, { hospitalId: null }] };

        if (!isPlatformAdmin && req.user.role !== 'hospitaladmin' && req.user.role !== 'admin') {
            query.isActive = true;
        }

        const packages = await TestPackage.find(query)
            .populate('tests', 'name code price category isActive')
            .sort({ name: 1 });

        res.json({ success: true, count: packages.length, data: packages });
    } catch (error) {
        console.error('Fetch Test Packages Error:', error);
        res.status(500).json({ success: false, message: 'Server Error' });
    }
});

// 2. GET SINGLE PACKAGE (Hospital-scoped + global templates)
router.get('/:id', verifyToken, resolveTenant, async (req, res) => {
    try {
        const isPlatformAdmin = isPlatformAdminUser(req.user);
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const filter = isPlatformAdmin
            ? { _id: req.params.id }
            : { _id: req.params.id, $or: [{ hospitalId }, { hospitalId: null }] };

        const pkg = await TestPackage.findOne(filter)
            .populate('tests', 'name code price category isActive');

        if (!pkg) return res.status(404).json({ success: false, message: 'Package not found' });

        res.json({ success: true, data: pkg });
    } catch (error) {
        console.error('Fetch Package Error:', error);
        res.status(500).json({ success: false, message: 'Server Error' });
    }
});

// 3. CREATE A NEW TEST PACKAGE
router.post('/', verifyAdminOrSuperAdmin, resolveTenant, async (req, res) => {
    try {
        const { name, code, description, tests, price, discountedPrice, category, isActive } = req.body;
        const isPlatformAdmin = isPlatformAdminUser(req.user);
        const hospitalId = isPlatformAdmin ? (req.body.hospitalId || null) : (req.hospitalId || req.user.hospitalId);

        if (!name) {
            return res.status(400).json({ success: false, message: 'Package name is required' });
        }

        const exists = await TestPackage.findOne({ name, hospitalId });
        if (exists) {
            return res.status(400).json({ success: false, message: 'A package with this name already exists' });
        }

        const newPackage = await TestPackage.create({
            name, code, description, hospitalId, tests: tests || [], price, discountedPrice, category, isActive
        });

        // Populate the tests before sending response
        const populated = await TestPackage.findById(newPackage._id)
            .populate('tests', 'name code price category isActive');

        res.status(201).json({ success: true, message: 'Test package created', data: populated });
    } catch (error) {
        console.error('Create Test Package Error:', error);
        res.status(500).json({ success: false, message: 'Error creating test package' });
    }
});

// 4. UPDATE A TEST PACKAGE (strictly hospital-owned for hospital admins)
router.put('/:id', verifyAdminOrSuperAdmin, resolveTenant, async (req, res) => {
    try {
        const { name, code, description, tests, price, discountedPrice, category, isActive } = req.body;
        const isPlatformAdmin = isPlatformAdminUser(req.user);
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const filter = isPlatformAdmin ? { _id: req.params.id } : { _id: req.params.id, hospitalId };

        const updatedPackage = await TestPackage.findOneAndUpdate(
            filter,
            { name, code, description, tests: tests || [], price, discountedPrice, category, isActive },
            { new: true, runValidators: true }
        ).populate('tests', 'name code price category isActive');

        if (!updatedPackage) return res.status(404).json({ success: false, message: 'Test package not found' });

        res.json({ success: true, message: 'Test package updated', data: updatedPackage });
    } catch (error) {
        console.error('Update Test Package Error:', error);
        res.status(500).json({ success: false, message: 'Error updating test package' });
    }
});

// 5. DELETE A TEST PACKAGE (strictly hospital-owned for hospital admins)
router.delete('/:id', verifyAdminOrSuperAdmin, resolveTenant, async (req, res) => {
    try {
        const isPlatformAdmin = isPlatformAdminUser(req.user);
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const filter = isPlatformAdmin ? { _id: req.params.id } : { _id: req.params.id, hospitalId };

        const pkg = await TestPackage.findOneAndDelete(filter);
        if (!pkg) return res.status(404).json({ success: false, message: 'Test package not found' });

        res.json({ success: true, message: 'Test package deleted successfully' });
    } catch (error) {
        console.error('Delete Test Package Error:', error);
        res.status(500).json({ success: false, message: 'Error deleting test package' });
    }
});

module.exports = router;
