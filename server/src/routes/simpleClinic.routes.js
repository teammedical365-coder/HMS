const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const Hospital = require('../models/hospital.model');
const User = require('../models/user.model');
const Role = require('../models/role.model');
const Doctor = require('../models/doctor.model');
const { sendStaffWelcomeEmail } = require('../services/email.service');
const ClinicPatient = require('../models/clinicPatient.model');
const ClinicSubscription = require('../models/clinicSubscription.model');
const { verifyToken } = require('../middleware/auth.middleware');
const { getTenantConnection, removeTenantConnection } = require('../db/tenantDb');
const { getTenantModels } = require('../db/tenantModels');
const aiWalletService = require('../services/ai/aiWallet.service');

const { JWT_SECRET } = require('../config/jwt');
const validatePassword = require('../utils/validatePassword');

// Generate a unique clinic code from name (3-4 uppercase letters)
const generateClinicCode = async (name) => {
    const base = name.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'CLN';
    let code = base;
    let suffix = 1;
    while (await Hospital.findOne({ clinicCode: code })) {
        code = base.slice(0, 3) + suffix;
        suffix++;
    }
    return code;
};

const verifyCentralAdmin = async (req, res, next) => {
    try {
        await verifyToken(req, res, () => {
            const role = req.user.role;
            if (role === 'centraladmin' || role === 'superadmin') return next();
            return res.status(403).json({ success: false, message: 'Central Admin access required' });
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

// ==========================================
// GET all simple clinics
// GET /api/simple-clinics
// ==========================================
router.get('/', verifyCentralAdmin, async (req, res) => {
    try {
        const plan = req.query.plan || 'starter';
        
        let filter = { clinicType: 'clinic' };
        if (plan === 'starter') {
            filter.$or = [
                { subscriptionPlan: 'starter' },
                { subscriptionPlan: 'none' },
                { subscriptionPlan: { $exists: false } },
                { clinicPlan: 'starter' },
                { subscriptionPlan: 'free_doctor_opd' }
            ];
        } else if (plan === 'all') {
            // Return all clinics regardless of plan
            filter.clinicType = 'clinic';
        } else if (plan === 'clinic_basic') {
            filter.$or = [
                { subscriptionPlan: 'clinic_basic' },
                { clinicPlan: 'basic' }
            ];
        } else {
            filter.subscriptionPlan = plan;
        }

        const clinics = await Hospital.find(filter).populate('adminUserId', 'name email phone');

        // Map legacy data so frontend receives expected plan names
        const mappedClinics = clinics.map(c => {
            const clinic = c.toObject();
            if (!clinic.subscriptionPlan || clinic.subscriptionPlan === 'none' || clinic.subscriptionPlan === 'starter') {
                clinic.subscriptionPlan = clinic.clinicPlan === 'basic' ? 'clinic_basic' : 'starter';
            }
            return clinic;
        });

        res.json({ success: true, clinics: mappedClinics });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// CREATE simple clinic
// POST /api/simple-clinics
// ==========================================
router.post('/', verifyCentralAdmin, async (req, res) => {
    try {
        console.log("👉 RAW BACKEND POST BODY:", req.body);
        const { name, slug, address, city, state, phone, email, website, defaultFee, plan } = req.body;
        if (!name) return res.status(400).json({ success: false, message: 'Clinic name is required' });

        const finalSlug = slug
            ? slug.toLowerCase().replace(/[^a-z0-9-]/g, '')
            : name.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');

        const existing = await Hospital.findOne({ slug: finalSlug });
        if (existing) return res.status(400).json({ success: false, message: 'Slug already in use. Try a different clinic name or slug.' });

        const clinicCode = await generateClinicCode(name);

        const clinicData = {
            name,
            slug: finalSlug,
            clinicCode,
            address: address || '',
            city: city || '',
            state: state || '',
            phone: phone || '',
            email: email || '',
            website: website || '',
            defaultFee: defaultFee !== undefined ? Number(defaultFee) : 0,
            isActive: true,
            clinicType: 'clinic',
            appointmentMode: 'token',
            subscriptionPlan: 'starter',
            tier: { maxDoctors: 1, maxReceptionists: 1, maxStaff: 0 },
        };



        const clinic = new Hospital(clinicData);

        await clinic.save();

        // Auto-provision tenant database
        try {
            await getTenantConnection(clinic._id.toString());
        } catch (tenantErr) {
            console.error('Tenant DB provisioning error (non-fatal):', tenantErr.message);
        }

        // Auto-provision initial 1,00,000 AI Tokens
        try {
            await aiWalletService.getOrCreateWallet(clinic._id);
        } catch (walletErr) {
            console.warn('AI Token wallet provisioning error (non-fatal):', walletErr.message);
        }

        res.status(201).json({ success: true, clinic, message: 'Simple clinic created successfully' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// UPDATE simple clinic
// PUT /api/simple-clinics/:id
// ==========================================
router.put('/:id', verifyCentralAdmin, async (req, res) => {
    try {
        const { name, address, city, state, phone, email, website, defaultFee, isActive,
                maxDoctors, maxReceptionists, ratePerPatient, billingEnabled, appointmentMode } = req.body;

        const update = {};
        if (name       !== undefined) update.name       = name;
        if (address    !== undefined) update.address    = address;
        if (city       !== undefined) update.city       = city;
        if (state      !== undefined) update.state      = state;
        if (phone      !== undefined) update.phone      = phone;
        if (email      !== undefined) update.email      = email;
        if (website    !== undefined) update.website    = website;
        if (defaultFee !== undefined) update.defaultFee = defaultFee;
        if (isActive   !== undefined) update.isActive   = isActive;

        // Tier update
        if (maxDoctors       !== undefined) update['tier.maxDoctors']       = Number(maxDoctors);
        if (maxReceptionists !== undefined) update['tier.maxReceptionists'] = Number(maxReceptionists);

        // Subscription config
        if (ratePerPatient !== undefined) update['subscription.ratePerPatient'] = Number(ratePerPatient);
        if (billingEnabled !== undefined) update['subscription.billingEnabled'] = billingEnabled;

        // Appointment mode — central admin can switch between token and slot
        if (appointmentMode !== undefined && ['slot', 'token'].includes(appointmentMode)) {
            update.appointmentMode = appointmentMode;
        }

        const clinic = await Hospital.findOneAndUpdate(
            { _id: req.params.id, clinicType: 'clinic' },
            { $set: update },
            { new: true, runValidators: true }
        );
        if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
        res.json({ success: true, clinic });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// DELETE simple clinic
// DELETE /api/simple-clinics/:id
// ==========================================
router.delete('/:id', verifyCentralAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid clinic ID' });
        }
        const clinic = await Hospital.findOneAndDelete({ _id: req.params.id, clinicType: 'clinic' });
        if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

        // Delete all staff associated with this clinic
        await User.deleteMany({ hospitalId: clinic._id });

        // Remove tenant DB connection
        try {
            await removeTenantConnection(clinic._id.toString());
        } catch (e) { /* non-fatal */ }

        res.json({ success: true, message: 'Clinic and all associated data deleted' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// GET clinic stats/analytics
// GET /api/simple-clinics/:id/stats
// ==========================================
router.get('/:id/stats', verifyCentralAdmin, async (req, res) => {
    try {
        const mongoose = require('mongoose');
        const Appointment = require('../models/appointment.model');

        const clinic = await Hospital.findOne({ _id: req.params.id, clinicType: 'clinic' }).populate('adminUserId', 'name email phone');
        if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

        const clinicObjId = new mongoose.Types.ObjectId(clinic._id.toString());

        const [totalPatients, totalAppointments, completedAppointments, revenueAgg, recentAppointments] = await Promise.all([
            ClinicPatient.countDocuments({ clinicId: clinic._id }),
            Appointment.countDocuments({ hospitalId: clinicObjId }),
            Appointment.countDocuments({ hospitalId: clinicObjId, status: 'completed' }),
            Appointment.aggregate([
                { $match: { hospitalId: clinicObjId, paymentStatus: 'paid' } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]),
            Appointment.find({ hospitalId: clinicObjId })
                .sort({ createdAt: -1 })
                .limit(5)
                .select('patientId clinicPatientId doctorName status appointmentDate amount paymentStatus')
                .populate('clinicPatientId', 'name patientUid')
                .lean()
        ]);

        // Staff (only login accounts, not patients)
        const STAFF_ROLES_LEGACY = ['hospitaladmin', 'doctor', 'receptionist', 'clinic doctor'];
        const Role = require('../models/role.model');
        const staffRoleIds = await Role.find({
            hospitalId: { $in: [clinic._id, null] },
            name: { $in: STAFF_ROLES_LEGACY.map(r => new RegExp(`^${r}$`, 'i')) }
        }).select('_id name').lean();
        const staffRoleIdSet = staffRoleIds.map(r => r._id);

        const staff = await User.find({
            hospitalId: clinic._id,
            $or: [
                { role: { $in: STAFF_ROLES_LEGACY } },
                { role: { $in: staffRoleIdSet } },
            ],
        }).select('name email phone role createdAt').lean();

        const roleMap = Object.fromEntries(staffRoleIds.map(r => [String(r._id), r.name]));
        const enrichedStaff = staff.map(s => ({
            ...s,
            role: roleMap[String(s.role)] || String(s.role),
        }));

        // Monthly revenue (last 6 months)
        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
        const monthlyRevenue = await Appointment.aggregate([
            { $match: { hospitalId: clinicObjId, paymentStatus: 'paid', createdAt: { $gte: sixMonthsAgo } } },
            { $group: { _id: { month: { $month: '$createdAt' }, year: { $year: '$createdAt' } }, revenue: { $sum: '$amount' }, count: { $sum: 1 } } },
            { $sort: { '_id.year': 1, '_id.month': 1 } }
        ]);

        // Recent subscription records
        const subscriptions = await ClinicSubscription.find({ clinicId: clinic._id })
            .sort({ year: -1, month: -1 }).limit(6).lean();

        res.json({
            success: true,
            clinic,
            stats: {
                totalPatients,
                totalAppointments,
                completedAppointments,
                pendingAppointments: totalAppointments - completedAppointments,
                revenue: revenueAgg[0]?.total || 0,
                staff: enrichedStaff,
                recentAppointments,
                monthlyRevenue,
                subscriptions,
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// CREATE clinic manager (hospitaladmin)
// POST /api/simple-clinics/:id/manager
// ==========================================
router.post('/:id/manager', verifyCentralAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid clinic ID format' });
        }

        const { name, email, password, phone } = req.body;
        if (!name || !email || !password) return res.status(400).json({ success: false, message: 'Name, email and password are required' });
        const pwErrM = validatePassword(password);
        if (pwErrM) return res.status(400).json({ success: false, message: pwErrM });

        const clinic = await Hospital.findOne({ _id: req.params.id, clinicType: 'clinic' });
        if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

        if (clinic.subscriptionPlan === 'free_doctor_opd' && clinic.adminUserId) {
            return res.status(400).json({ success: false, message: 'Free Doctor OPD Plan allows only 1 administrator.' });
        }

        const isStarter = clinic.subscriptionPlan === 'starter' || clinic.clinicPlan === 'starter' || (!clinic.subscriptionPlan && clinic.clinicPlan !== 'basic');
        if (isStarter && clinic.adminUserId) {
            return res.status(400).json({ success: false, message: 'Starter Plan allows only 1 Hospital Admin.' });
        }

        const existing = await User.findOne({ email, hospitalId: clinic._id });
        if (existing) return res.status(400).json({ success: false, message: 'Email already in use in this clinic' });

        const manager = new User({
            name, email, password, phone: phone || '',
            role: 'hospitaladmin',
            hospitalId: clinic._id
        });
        await manager.save();

        // --- SEND WELCOME EMAIL (Dispatched asynchronously in background) ---
        (async () => {
            try {
                const hName = clinic.name || 'Medical 365';
                const loginUrl = clinic.customDomain ? `https://${clinic.customDomain}/login` : `https://${clinic.slug}.medical365.in/login`;
                await sendStaffWelcomeEmail({ email: manager.email, password: password, name: manager.name, role: 'Clinic Manager', hospitalName: hName, loginUrl });
            } catch (emailErr) { console.error('[simpleClinic.routes] Failed to send manager email in background:', emailErr.message); }
        })();
        // --------------------------

        clinic.adminUserId = manager._id;
        await clinic.save();

        const token = jwt.sign(
            { userId: manager._id, role: 'hospitaladmin', hospitalId: clinic._id },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.status(201).json({
            success: true,
            manager: { _id: manager._id, name, email, phone },
            token,
            message: 'Clinic manager created. They can login at /hospitaladmin/login'
        });
    } catch (err) {
        console.error('Error in POST /api/simple-clinics/:id/manager:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred', error: err.message });
    }
});

// ==========================================
// GET clinic staff
// GET /api/simple-clinics/:id/staff
// ==========================================
router.get('/:id/staff', verifyCentralAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid clinic ID format' });
        }

        const Role = require('../models/role.model');
        const roleDoc = await Role.findOne({ name: 'Clinic Doctor', hospitalId: null });

        const STAFF_ROLES = ['hospitaladmin', 'doctor', 'receptionist'];
        const query = {
            hospitalId: req.params.id,
            $or: [
                { role: { $in: STAFF_ROLES } }
            ]
        };
        if (roleDoc) {
            query.$or.push({ role: roleDoc._id });
        }

        const staff = await User.find(query)
            .select('name email phone role createdAt')
            .lean();

        const clinic = await Hospital.findById(req.params.id).select('tier').lean();

        const enriched = staff.map(s => {
            let roleName = String(s.role);
            if (s.role === 'hospitaladmin') roleName = 'Clinic Admin';
            else if (s.role === 'receptionist') roleName = 'Clinic Receptionist';
            else if (roleDoc && String(s.role) === String(roleDoc._id)) roleName = 'Clinic Doctor';
            else if (s.role === 'doctor') roleName = 'Clinic Doctor'; // Legacy
            return {
                ...s,
                roleName
            };
        });

        res.json({ success: true, staff: enriched, tier: clinic?.tier });
    } catch (err) {
        console.error('Error in GET /api/simple-clinics/:id/staff:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred', error: err.message });
    }
});

// ==========================================
// CREATE clinic staff member (tier-enforced)
// POST /api/simple-clinics/:id/staff
// staffRole: 'doctor' | 'receptionist'
// ==========================================
router.post('/:id/staff', verifyCentralAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid clinic ID format' });
        }

        const { name, email, password, phone, staffRole } = req.body;
        if (!name || !email || !password) return res.status(400).json({ success: false, message: 'Name, email and password are required' });
        const pwErrS = validatePassword(password);
        if (pwErrS) return res.status(400).json({ success: false, message: pwErrS });

        // Clinics only support doctor staff — receptionist is handled by Clinic Admin
        if (staffRole === 'receptionist') {
            return res.status(400).json({ success: false, message: 'Receptionist role is not available for clinics. Clinic Admin handles reception.' });
        }

        const Role = require('../models/role.model');
        const roleDoc = await Role.findOne({ name: 'Clinic Doctor', hospitalId: null });
        if (!roleDoc) {
            return res.status(500).json({ success: false, message: 'Clinic Doctor role not seeded yet' });
        }

        const clinic = await Hospital.findOne({ _id: req.params.id, clinicType: 'clinic' });
        if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

        // Free Doctor OPD Plan validation: 1 doctor max, 0 staff
        if (clinic.subscriptionPlan === 'free_doctor_opd') {
            if (staffRole && staffRole !== 'doctor') {
                return res.status(403).json({
                    success: false,
                    message: 'Staff creation is not allowed on the Free Doctor OPD Plan. The doctor operates the OPD independently. Please upgrade your subscription to add staff.'
                });
            }
            const currentDoctorCount = await User.countDocuments({
                hospitalId: clinic._id,
                $or: [{ role: 'doctor' }, { role: roleDoc._id }]
            });
            if (currentDoctorCount >= 1) {
                return res.status(403).json({
                    success: false,
                    message: 'Doctor quota reached. The Free Doctor OPD Plan allows a maximum of 1 doctor account. Please upgrade your subscription to add more doctors.'
                });
            }
        }

        // Starter Plan check
        const isStarter = clinic.subscriptionPlan === 'starter' || clinic.clinicPlan === 'starter' || (!clinic.subscriptionPlan && clinic.clinicPlan !== 'basic');
        if (isStarter) {
            const adminCount = clinic.adminUserId ? 1 : 0;
            const currentStaffCount = await User.countDocuments({
                hospitalId: clinic._id,
                $or: [{ role: 'doctor' }, { role: roleDoc._id }, { role: 'receptionist' }]
            });
            if (adminCount + currentStaffCount >= 2) {
                return res.status(400).json({ success: false, message: 'Starter Plan user limit reached. Upgrade your plan to add more staff.' });
            }
        }

        // General Tier limit check
        const maxForRole = clinic.tier?.maxDoctors || 1;
        const currentCount = await User.countDocuments({
            hospitalId: clinic._id,
            $or: [
                { role: 'doctor' },
                { role: roleDoc._id }
            ]
        });
        if (currentCount >= maxForRole) {
            return res.status(400).json({
                success: false,
                message: `Tier limit reached: max ${maxForRole} Clinic Doctor(s) for this clinic. Please contact sales to upgrade.`,
                contactSales: true,
            });
        }

        const existing = await User.findOne({ email, hospitalId: clinic._id });
        if (existing) return res.status(400).json({ success: false, message: 'Email already in use in this clinic' });

        const staffMember = new User({
            name, email, password, phone: phone || '',
            role: roleDoc._id,
            hospitalId: clinic._id,
        });
        await staffMember.save();

        // --- SEND WELCOME EMAIL (Dispatched asynchronously in background) ---
        (async () => {
            try {
                const hName = clinic.name || 'Medical 365';
                const loginUrl = clinic.customDomain ? `https://${clinic.customDomain}/login` : `https://${clinic.slug}.medical365.in/login`;
                await sendStaffWelcomeEmail({ email: staffMember.email, password: password, name: staffMember.name, role: 'Clinic Doctor', hospitalName: hName, loginUrl });
            } catch (emailErr) { console.error('[simpleClinic.routes] Failed to send clinic doctor email in background:', emailErr.message); }
        })();
        // --------------------------

        res.status(201).json({
            success: true,
            staff: { _id: staffMember._id, name, email, phone, role: roleDoc._id },
            message: 'Clinic Doctor account created successfully',
        });
    } catch (err) {
        const { formatDuplicateKeyError } = require('../utils/mongoDuplicateError');
        const dupMessage = formatDuplicateKeyError(err);
        if (dupMessage) {
            return res.status(409).json({ success: false, message: dupMessage });
        }
        console.error('Error in POST /api/simple-clinics/:id/staff:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// DELETE clinic staff member
// DELETE /api/simple-clinics/:clinicId/staff/:userId
// ==========================================
router.delete('/:clinicId/staff/:userId', verifyCentralAdmin, async (req, res) => {
    try {
        const user = await User.findOneAndDelete({ _id: req.params.userId, hospitalId: req.params.clinicId });
        if (!user) return res.status(404).json({ success: false, message: 'Staff member not found' });

        // Unlink from clinic admin if needed
        await Hospital.updateOne({ _id: req.params.clinicId, adminUserId: req.params.userId }, { $set: { adminUserId: null } });

        // Also clean up any Doctor model record
        const Doctor = require('../models/doctor.model');
        await Doctor.deleteMany({ userId: req.params.userId, hospitalId: req.params.clinicId });

        res.json({ success: true, message: 'Staff member removed' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// SUBSCRIPTION — GET all months for a clinic
// GET /api/simple-clinics/:id/subscriptions
// ==========================================
router.get('/:id/subscriptions', verifyCentralAdmin, async (req, res) => {
    try {
        const subs = await ClinicSubscription.find({ clinicId: req.params.id })
            .sort({ year: -1, month: -1 })
            .lean();
        const clinic = await Hospital.findById(req.params.id).select('name subscription clinicCode').lean();
        res.json({ success: true, subscriptions: subs, clinic });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// SUBSCRIPTION — Set rate & billing config
// PUT /api/simple-clinics/:id/subscriptions/rate
// ==========================================
router.put('/:id/subscriptions/rate', verifyCentralAdmin, async (req, res) => {
    try {
        const { ratePerPatient, billingEnabled } = req.body;
        const clinic = await Hospital.findOneAndUpdate(
            { _id: req.params.id, clinicType: 'clinic' },
            {
                $set: {
                    'subscription.ratePerPatient': Number(ratePerPatient) || 0,
                    'subscription.billingEnabled': !!billingEnabled,
                }
            },
            { new: true }
        );
        if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
        res.json({ success: true, clinic, message: 'Billing rate updated' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// SUBSCRIPTION — Mark month as paid/waived
// PUT /api/simple-clinics/:id/subscriptions/:subId
// ==========================================
router.put('/:id/subscriptions/:subId', verifyCentralAdmin, async (req, res) => {
    try {
        const { status, notes } = req.body;
        const update = { notes: notes || '' };
        if (status === 'paid')   { update.status = 'paid';   update.paidAt = new Date(); }
        if (status === 'waived') { update.status = 'waived'; }
        if (status === 'pending') update.status = 'pending';

        const sub = await ClinicSubscription.findOneAndUpdate(
            { _id: req.params.subId, clinicId: req.params.id },
            update,
            { new: true }
        );
        if (!sub) return res.status(404).json({ success: false, message: 'Subscription record not found' });
        res.json({ success: true, subscription: sub });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

module.exports = router;
