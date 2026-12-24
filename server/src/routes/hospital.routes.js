const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Hospital = require('../models/hospital.model');
const User = require('../models/user.model');
const Role = require('../models/role.model');
const Doctor = require('../models/doctor.model');
const Inventory = require('../models/inventory.model');
const LabTest = require('../models/labTest.model');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const { sendStaffWelcomeEmail, renderEmailPreview } = require('../services/email.service');
const { HospitalPolicy, POLICY_CATEGORIES } = require('../models/hospitalPolicy.model');
const { getTenantModels } = require('../db/tenantModels');
const Lab = require('../models/lab.model');
const Pharmacy = require('../models/pharmacy.model');
const Reception = require('../models/reception.model');
const Appointment = require('../models/appointment.model');
const FacilityCharge = require('../models/facilityCharge.model');
const QuestionLibrary = require('../models/questionLibrary.model');
const DepartmentUpi = require('../models/departmentUpi.model');
const jwt = require('jsonwebtoken');
const { verifyToken } = require('../middleware/auth.middleware');
const { getTenantConnection, getTenantDbName, getActiveConnections, removeTenantConnection } = require('../db/tenantDb');
const aiWalletService = require('../services/ai/aiWallet.service');

const { JWT_SECRET } = require('../config/jwt');
const validatePassword = require('../utils/validatePassword');
const AuditLog = require('../models/auditLog.model');
const {
    isEnterprisePlanHospital,
    validateEnterpriseLimitsPayload,
    getHospitalLoginUsageMap,
    getEnterpriseLoginUsage,
} = require('../utils/enterpriseQuota');

const COMMON_NABH_LOGO_PATH = '/assets/nabh-logo.png';

const clearPublicBrandingCache = () => {
    try {
        const pub = require('./public.routes');
        if (typeof pub.clearBrandingCache === 'function') pub.clearBrandingCache();
    } catch (_) {}
};

const resolveAuthoritativeAccreditation = (hospital) => {
    const topAcc = hospital?.accreditation?.toObject ? hospital.accreditation.toObject() : (hospital?.accreditation || {});
    const enabled = topAcc?.enabled === true;
    return {
        enabled,
        certNo: enabled && topAcc?.certNo ? String(topAcc.certNo).trim() : '',
        logoUrl: enabled ? COMMON_NABH_LOGO_PATH : '',
        updatedBy: topAcc?.updatedBy || null,
        updatedByName: topAcc?.updatedByName || '',
        updatedAt: topAcc?.updatedAt || null
    };
};

const emitTenantBrandingUpdate = (req, hospital, mergedBranding) => {
    const io = req.app.get('io');
    if (io && hospital?._id) {
        io.to(`hospital_${hospital._id}`).emit('branding_update', {
            hospitalId: hospital._id,
            branding: mergedBranding || buildMergedHospitalBranding(hospital),
            accreditation: resolveAuthoritativeAccreditation(hospital),
            hospitalName: hospital.name
        });
    }
};

const buildMergedHospitalBranding = (hospital) => {
    const rawB = hospital.branding?.toObject ? hospital.branding.toObject() : (hospital.branding || {});
    const rawBS = hospital.brandingSchema?.toObject ? hospital.brandingSchema.toObject() : (hospital.brandingSchema || {});
    const merged = { ...rawBS, ...rawB };
    for (const key of Object.keys(rawB)) {
        if (rawB[key] !== undefined && rawB[key] !== '' && rawB[key] !== null) {
            merged[key] = rawB[key];
        }
    }
    if (!merged.appName && rawBS.appName) merged.appName = rawBS.appName;
    if (!merged.logoUrl && rawBS.logoUrl) merged.logoUrl = rawBS.logoUrl;
    if (!merged.logoUrl && hospital.logo) merged.logoUrl = hospital.logo;
    if (!merged.address && hospital.address) merged.address = hospital.address;
    if (!merged.supportPhone && hospital.phone) merged.supportPhone = hospital.phone;
    merged.accreditation = resolveAuthoritativeAccreditation(hospital);
    return merged;
};

/**
 * Central Admin middleware — only 'centraladmin' (or legacy 'superadmin') can access
 */
const verifyCentralAdmin = async (req, res, next) => {
    try {
        await verifyToken(req, res, () => {
            const role = String(req.user._roleData?.name || req.user.role || '').toLowerCase();
            if (role === 'centraladmin' || role === 'superadmin') {
                return next();
            }
            return res.status(403).json({ success: false, message: 'Central Admin access required' });
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

/**
 * Hospital Admin middleware — 'hospitaladmin' or 'centraladmin'/'superadmin'
 */
const verifyHospitalAdmin = async (req, res, next) => {
    try {
        await verifyToken(req, res, () => {
            const role = String(req.user._roleData?.name || req.user.role || '').toLowerCase().trim();
            const perms = req.user._roleData?.permissions || req.user.permissions || [];
            if (
                role === 'centraladmin' ||
                role === 'superadmin' ||
                role === 'hospitaladmin' ||
                role === 'hospital admin' ||
                perms.includes('*') ||
                (role === 'admin' && (perms.includes('admin_manage_roles') || perms.includes('admin_view_stats')))
            ) {
                return next();
            }
            return res.status(403).json({ success: false, message: 'Hospital Admin access required' });
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

// ==========================================
// HOSPITAL CRUD (Central Admin only)
// ==========================================

// Get all hospitals
router.get('/', verifyCentralAdmin, async (req, res) => {
    try {
        const plan = req.query.plan || 'enterprise';

        let filter = {};
        if (plan === 'enterprise') {
            filter.clinicType = { $ne: 'clinic' };
            filter.$or = [
                { subscriptionPlan: 'enterprise' },
                { subscriptionPlan: 'none' },
                { subscriptionPlan: { $exists: false } }
            ];
        } else if (plan === 'starter') {
            filter.clinicType = 'clinic';
            filter.$or = [
                { subscriptionPlan: 'starter' },
                { subscriptionPlan: 'none' },
                { subscriptionPlan: { $exists: false } }
            ];
        } else if (plan && plan !== 'all') {
            filter.clinicType = { $ne: 'clinic' };
            filter.subscriptionPlan = plan;
        }

        const hospitals = await Hospital.find(filter)
            .populate('adminUserId', 'name email')
            .lean();

        const enterpriseIds = hospitals
            .filter(h => h.clinicType !== 'clinic' && (!h.subscriptionPlan || h.subscriptionPlan === 'enterprise' || h.subscriptionPlan === 'none'))
            .map(h => h._id);
        const usageMap = await getHospitalLoginUsageMap(enterpriseIds);

        // Map legacy data so frontend receives expected plan names and authoritative NABH status
        const mappedHospitals = hospitals.map(h => {
            const hospital = { ...h };
            if (!hospital.subscriptionPlan || hospital.subscriptionPlan === 'none') {
                if (hospital.clinicType === 'clinic') {
                    hospital.subscriptionPlan = 'starter';
                } else {
                    hospital.subscriptionPlan = 'enterprise';
                }
            }
            if (isEnterprisePlanHospital(hospital)) {
                hospital.enterpriseUsage = usageMap.get(String(h._id)) || { currentDoctors: 0, currentStaff: 0, currentTotalLogins: 0 };
            }
            hospital.accreditation = resolveAuthoritativeAccreditation(h);
            return hospital;
        });

        res.json({ success: true, hospitals: mappedHospitals });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// PUBLIC: Resolve hospital by slug (for login page — no auth needed)
// GET /api/hospitals/resolve/:slug
// Returns hospital name, logo, id for the login branding
// ==========================================
router.get('/resolve/:slug', async (req, res) => {
    try {
        const rawParam = decodeURIComponent(String(req.params.slug || '')).trim();
        let cleanIdentifier = rawParam
            .replace(/^https?:\/\//i, '')
            .split('/')[0]
            .split('?')[0]
            .split(':')[0]
            .trim()
            .toLowerCase();

        // Fallback to Origin / Referer host if caller passed empty/'null'/'undefined'
        if (!cleanIdentifier || cleanIdentifier === 'null' || cleanIdentifier === 'undefined') {
            const originOrRef = req.get('origin') || req.get('referer') || '';
            if (originOrRef) {
                try {
                    cleanIdentifier = new URL(originOrRef).hostname.toLowerCase();
                } catch { /* ignore malformed header */ }
            }
        }

        if (!cleanIdentifier || cleanIdentifier === 'null' || cleanIdentifier === 'undefined') {
            return res.status(400).json({ success: false, message: 'Hospital identifier or domain is required.' });
        }

        const BASE_DOMAIN = (process.env.BASE_DOMAIN || 'medical365.in').toLowerCase();
        const withoutWww = cleanIdentifier.replace(/^www\./, '');
        const candidates = new Set([cleanIdentifier, withoutWww, `www.${withoutWww}`]);
        if (withoutWww.endsWith(`.${BASE_DOMAIN}`)) {
            candidates.add(withoutWww.slice(0, -(`.${BASE_DOMAIN}`.length)));
        } else if (withoutWww.endsWith('.localhost')) {
            candidates.add(withoutWww.slice(0, -'.localhost'.length));
        }

        const candidateList = Array.from(candidates).filter(Boolean);
        const hospital = await Hospital.findOne(
            {
                $or: [
                    { slug: { $in: candidateList } },
                    { customDomain: { $in: candidateList } }
                ],
                isActive: true
            },
            'name slug customDomain city logo departments departmentFees departmentValidity appointmentMode facilities isActive _id'
        );
        if (!hospital) {
            return res.status(404).json({ success: false, message: 'Hospital not found. Check the URL and try again.' });
        }
        res.json({ success: true, hospital });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Create a new hospital
router.post('/', verifyCentralAdmin, async (req, res) => {
    try {
        const { name, address, city, state, phone, email, website, logo, departments, slug: customSlug, plan, whiteLabelEnabled, brandingSchema, enterpriseLimits } = req.body;
        if (!name) return res.status(400).json({ success: false, message: 'Hospital name is required' });

        const RESERVED_SLUGS = ['api', 'admin', 'login', 'logout', 'signup', 'register', 'uploads',
            'static', 'health', 'public', 'www', 'mail', 'ftp', 'app', 'dashboard', 'root', 'support'];

        // Auto-generate URL slug from hospital name: "AKG Hospital" -> "akg-hospital"
        const baseSlug = (customSlug || name)
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9\s-]/g, '')
            .replace(/\s+/g, '-')
            .replace(/-+/g, '-')
            .slice(0, 60); // max length

        if (!baseSlug) return res.status(400).json({ success: false, message: 'Could not generate a valid slug from the hospital name' });
        if (RESERVED_SLUGS.includes(baseSlug)) {
            return res.status(400).json({ success: false, message: `Slug "${baseSlug}" is reserved. Use a different hospital name.` });
        }

        // Ensure slug uniqueness by appending number if needed
        let slug = baseSlug;
        let counter = 1;
        while (await Hospital.findOne({ slug })) {
            slug = `${baseSlug}-${counter++}`;
        }

        const safeBrandingSchema = (brandingSchema && typeof brandingSchema === 'object') ? { ...brandingSchema } : undefined;
        if (safeBrandingSchema && 'accreditation' in safeBrandingSchema) {
            delete safeBrandingSchema.accreditation;
        }
        const hospitalData = {
            name, slug, address, city, state, phone, email, website, logo,
            departments: departments || [], whiteLabelEnabled, brandingSchema: safeBrandingSchema,
            accreditation: { enabled: false, certNo: '', auditTrail: [] }
        };
        if (plan === 'free_doctor_opd') {
            hospitalData.subscriptionPlan = 'free_doctor_opd';
            hospitalData.tier = { maxDoctors: 1, maxStaff: 0, maxReceptionists: 0, maxDailyAppointments: 20 };
        } else if (plan === 'multi_speciality_starter') {
            hospitalData.subscriptionPlan = 'multi_speciality_starter';
            hospitalData.tier = { maxDoctors: 15, maxStaff: 25 };
        } else if (plan === 'clinic_basic') {
            hospitalData.subscriptionPlan = 'clinic_basic';
            hospitalData.tier = { maxDoctors: 5, maxStaff: 3 };
        } else {
            const quotaCheck = validateEnterpriseLimitsPayload(enterpriseLimits, { required: true });
            if (!quotaCheck.valid) {
                return res.status(400).json({ success: false, message: quotaCheck.message });
            }
            hospitalData.subscriptionPlan = 'enterprise';
            hospitalData.enterpriseLimits = quotaCheck.limits;
        }

        const hospital = new Hospital(hospitalData);
        await hospital.save();


        // 🏥 Auto-provision the hospital's isolated tenant database.
        // MongoDB only physically creates a database when a document is written to it.
        // We write a 'hospital_meta' seed document to force the DB to appear in Compass.
        try {
            const tenantConn = await getTenantConnection(String(hospital._id));
            const dbName = getTenantDbName(String(hospital._id));

            // Write a seed document — this is what forces MongoDB to create the database
            await tenantConn.db.collection('hospital_meta').insertOne({
                hospitalId: hospital._id,
                hospitalName: hospital.name,
                city: hospital.city || '',
                state: hospital.state || '',
                createdAt: new Date(),
                _type: 'tenant_init',
            });

            console.log(`✅ Tenant DB created and seeded: ${dbName}`);

            // 📜 Auto-seed initial policy templates into the newly created tenant DB
            try {
                const { HospitalPolicy: TenantPolicy } = getTenantModels(tenantConn);
                const defaultPolicies = [
                    { title: 'General Hospital Policy', category: 'General Hospital Policy', content: '1. Code of Conduct: Mutual dignity and respect are expected from all patients, visitors, and hospital staff.\n2. Admission: Authentic identification required upon admission.\n3. Safety: Strict hygiene and safety protocols observed across all facilities.', isMandatory: true, displayOrder: 1, applicableTo: ['ALL'] },
                    { title: 'Appointment & Cancellation Policy', category: 'Appointment & Cancellation Policy', content: '1. Punctuality: Please arrive 15 minutes before your scheduled appointment.\n2. Cancellation: Notice of cancellation requested at least 2 hours in advance.\n3. Triage: Emergency cases take clinical priority.', isMandatory: true, displayOrder: 2, applicableTo: ['APPOINTMENT_BOOKING'] },
                    { title: 'Patient Privacy Policy', category: 'Patient Privacy Policy', content: '1. Medical Confidentiality: Patient health records are strictly confidential and shared only for clinical care.\n2. Security: Electronic records are encrypted and protected under healthcare privacy standards.', isMandatory: true, displayOrder: 3, applicableTo: ['PATIENT_REGISTRATION', 'APPOINTMENT_BOOKING'] },
                    { title: 'Patient Consent', category: 'Patient Consent', content: '1. Routine Care: By registering, the patient agrees to routine clinical examinations and diagnostic investigations.\n2. Special Procedures: Surgeries and invasive procedures require additional specific consent.', isMandatory: true, displayOrder: 4, applicableTo: ['PATIENT_REGISTRATION', 'APPOINTMENT_BOOKING'] }
                ];

                const seedDocs = defaultPolicies.map(p => ({
                    ...p,
                    hospitalId: hospital._id,
                    version: 1
                }));
                await TenantPolicy.insertMany(seedDocs);
                console.log(`📜 [Policy System] Auto-seeded initial policies for hospital: ${hospital.name}`);
            } catch (policyErr) {
                console.warn(`⚠️ [Policy System] Could not seed policies for ${hospital.name}:`, policyErr.message);
            }
        } catch (dbErr) {
            // Non-fatal: hospital is created, DB will be provisioned on first login
            console.warn(`⚠️  Could not pre-provision tenant DB for ${hospital.name}:`, dbErr.message);
        }

            // 🤖 Auto-provision initial 1,00,000 AI Tokens
            try {
                await aiWalletService.getOrCreateWallet(hospital._id);
                console.log(`✅ [AI Tokens] Initialized 1,00,000 AI Tokens for hospital: ${hospital.name}`);
            } catch (walletErr) {
                console.warn(`⚠️  [AI Tokens] Could not pre-provision AI Token wallet for ${hospital.name}:`, walletErr.message);
            }

            res.status(201).json({
                success: true,
                message: 'Hospital created successfully',
                hospital,
                tenantDb: getTenantDbName(String(hospital._id))
            });
        } catch (err) {
            res.status(500).json({ success: false, message: 'An internal error occurred' });
        }
    });

// ==========================================
// SUPREME ADMIN: Tenant DB Monitoring
// ==========================================

/**
 * GET /api/hospitals/tenant-status
 * Returns all active tenant database connections for the Supreme Admin dashboard.
 */
router.get('/tenant-status', verifyCentralAdmin, async (req, res) => {
    try {
        const { getActiveConnections, getTenantDbName } = require('../db/tenantDb');
        const hospitals = await Hospital.find({}, 'name city isActive').lean();

        const activeConns = getActiveConnections();

        const report = hospitals.map(h => {
            const dbName = getTenantDbName(String(h._id));
            const connInfo = activeConns.find(c => c.dbName === dbName);
            return {
                hospitalId: h._id,
                hospitalName: h.name,
                city: h.city,
                isActive: h.isActive,
                tenantDb: dbName,
                connectionStatus: connInfo ? 'connected' : 'not-loaded',
                readyState: connInfo?.readyState ?? null,
            };
        });

        res.json({
            success: true,
            totalHospitals: hospitals.length,
            activeConnections: activeConns.length,
            report,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Update a hospital
const updateHospital = async (req, res) => {
    try {
        const { name, address, city, state, phone, email, website, logo, isActive, departments, slug, appointmentMode, customDomain, plan, whiteLabelEnabled, brandingSchema } = req.body;
        if (req.body.accreditation !== undefined || req.body?.branding?.accreditation !== undefined || req.body?.brandingSchema?.accreditation !== undefined) {
            return res.status(400).json({
                success: false,
                message: 'NABH accreditation status must be managed exclusively via /api/hospitals/:id/nabh so an audit trail is maintained.'
            });
        }
        const hospital = await Hospital.findOne({ _id: req.params.id, clinicType: { $ne: 'clinic' } });
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        if (name !== undefined) hospital.name = name;

        if (slug !== undefined) {
            const formattedSlug = slug.toLowerCase().trim().replace(/[^a-z0-9-]/g, '');
            if (!formattedSlug) {
                return res.status(400).json({ success: false, message: 'Subdomain prefix (slug) cannot be empty.' });
            }
            const existingSlug = await Hospital.findOne({
                slug: formattedSlug,
                _id: { $ne: req.params.id }
            });
            if (existingSlug) {
                return res.status(400).json({ success: false, message: 'Subdomain prefix (slug) is already in use.' });
            }
            hospital.slug = formattedSlug;
        }

        if (customDomain !== undefined) {
            // strip protocol and trailing slash
            const formattedDomain = customDomain ? customDomain.replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase() : undefined;
            if (formattedDomain) {
                const existingDomain = await Hospital.findOne({
                    customDomain: formattedDomain,
                    _id: { $ne: req.params.id }
                });
                if (existingDomain) {
                    return res.status(400).json({ success: false, message: 'Custom domain is already in use.' });
                }
            }
            hospital.customDomain = formattedDomain;
        }

        if (address !== undefined) hospital.address = address;
        if (city !== undefined) hospital.city = city;
        if (state !== undefined) hospital.state = state;
        if (phone !== undefined) hospital.phone = phone;
        if (email !== undefined) hospital.email = email;
        if (website !== undefined) hospital.website = website;
        if (logo !== undefined) hospital.logo = logo;
        if (isActive !== undefined) hospital.isActive = isActive;
        if (departments !== undefined) hospital.departments = departments;
        if (appointmentMode !== undefined && ['slot', 'token'].includes(appointmentMode)) hospital.appointmentMode = appointmentMode;
        if (whiteLabelEnabled !== undefined) hospital.whiteLabelEnabled = whiteLabelEnabled;
        if (brandingSchema !== undefined && brandingSchema && typeof brandingSchema === 'object') {
            const cleanedBS = { ...brandingSchema };
            delete cleanedBS.accreditation;
            hospital.brandingSchema = cleanedBS;
        }

        if (plan === 'free_doctor_opd') {
            hospital.subscriptionPlan = 'free_doctor_opd';
            hospital.tier = { maxDoctors: 1, maxStaff: 0, maxReceptionists: 0, maxDailyAppointments: 20 };
        } else if (plan === 'multi_speciality_starter') {
            hospital.subscriptionPlan = 'multi_speciality_starter';
            hospital.tier = { maxDoctors: 15, maxStaff: 25 };
        } else if (plan === 'clinic_basic') {
            hospital.subscriptionPlan = 'clinic_basic';
            hospital.tier = { maxDoctors: 5, maxStaff: 3 };
        } else if (plan === 'enterprise') {
            hospital.subscriptionPlan = 'enterprise';
            hospital.tier = undefined; // unlimited tier overridden by enterpriseLimits
            if (req.body.enterpriseLimits !== undefined) {
                const quotaCheck = validateEnterpriseLimitsPayload(req.body.enterpriseLimits, { required: true });
                if (!quotaCheck.valid) {
                    return res.status(400).json({ success: false, message: quotaCheck.message });
                }
                hospital.enterpriseLimits = quotaCheck.limits;
            }
        } else if (isEnterprisePlanHospital(hospital) && req.body.enterpriseLimits !== undefined) {
            const quotaCheck = validateEnterpriseLimitsPayload(req.body.enterpriseLimits, { required: true });
            if (!quotaCheck.valid) {
                return res.status(400).json({ success: false, message: quotaCheck.message });
            }
            hospital.enterpriseLimits = quotaCheck.limits;
        }

        await hospital.save();
        clearPublicBrandingCache();
        emitTenantBrandingUpdate(req, hospital);
        res.json({ success: true, message: 'Hospital updated successfully', hospital });
    } catch (err) {
        console.error("Error updating hospital:", err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

router.put('/:id', verifyCentralAdmin, updateHospital);
router.patch('/:id', verifyCentralAdmin, updateHospital);


// ==========================================
// APPOINTMENT MODE — Supreme Admin sets per hospital
// GET /api/hospitals/:id/next-token?doctorId=X&date=YYYY-MM-DD
// Returns the next available token number for a doctor on a given date
// ==========================================
router.get('/:id/next-token', verifyToken, async (req, res) => {
    try {
        const callerRole = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/[\s_-]+/g, '');
        const isPlatform = callerRole === 'superadmin' || callerRole === 'centraladmin';
        if (!isPlatform && req.user?.hospitalId && String(req.user.hospitalId) !== String(req.params.id)) {
            return res.status(403).json({ success: false, message: 'Access denied to another hospital facility' });
        }

        const { doctorId, date } = req.query;
        if (!doctorId || !date) {
            return res.status(400).json({ success: false, message: 'doctorId and date are required' });
        }

        const hospital = await Hospital.findById(req.params.id);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });
        if (hospital.appointmentMode !== 'token') {
            return res.json({ success: true, mode: 'slot', nextToken: null });
        }

        // Count non-cancelled appointments for this doctor on this date
        const [dischargingId, setDischargingId] = useState(null);
        const [upiOptions, setUpiOptions] = useState([]);
        const startOfDay = new Date(date);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(date);
        endOfDay.setUTCHours(23, 59, 59, 999);

        const count = await Appointment.countDocuments({
            doctorId,
            hospitalId: req.params.id,
            appointmentDate: { $gte: startOfDay, $lte: endOfDay },
            status: { $ne: 'cancelled' }
        });

        res.json({ success: true, mode: 'token', nextToken: count + 1 });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Delete a hospital and ALL related data (cascade delete)
router.delete('/:id', verifyCentralAdmin, async (req, res) => {
    try {
        const hospitalId = req.params.id;
        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Invalid hospital ID' });
        }
        const hospital = await Hospital.findOne({ _id: hospitalId, clinicType: { $ne: 'clinic' } });
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        const deletionLog = {};

        // 1. Delete all related data from master DB (all collections with hospitalId)
        const masterDeletions = await Promise.all([
            Appointment.deleteMany({ hospitalId }).then(r => deletionLog.appointments = r.deletedCount),
            Doctor.deleteMany({ hospitalId }).then(r => deletionLog.doctors = r.deletedCount),
            Lab.deleteMany({ hospitalId }).then(r => deletionLog.labs = r.deletedCount),
            Pharmacy.deleteMany({ hospitalId }).then(r => deletionLog.pharmacies = r.deletedCount),
            Reception.deleteMany({ hospitalId }).then(r => deletionLog.receptions = r.deletedCount),
            Inventory.deleteMany({ hospitalId }).then(r => deletionLog.inventory = r.deletedCount),
            Role.deleteMany({ hospitalId }).then(r => deletionLog.roles = r.deletedCount),
            FacilityCharge.deleteMany({ hospitalId }).then(r => deletionLog.facilityCharges = r.deletedCount),
            QuestionLibrary.deleteMany({ hospitalId }).then(r => deletionLog.questionLibraries = r.deletedCount),
            User.deleteMany({ hospitalId }).then(r => deletionLog.users = r.deletedCount),
        ]);

        // 2. Drop the tenant database entirely and clean up connection cache
        try {
            const tenantConn = await getTenantConnection(String(hospitalId));
            await tenantConn.db.dropDatabase();
            console.log(`🗑️  Dropped tenant DB for hospital: ${hospital.name}`);
            await removeTenantConnection(String(hospitalId));
            deletionLog.tenantDbDropped = true;
        } catch (dbErr) {
            console.warn(`⚠️  Could not drop tenant DB for ${hospital.name}:`, dbErr.message);
            deletionLog.tenantDbDropped = false;
        }

        // 3. Delete the hospital record itself
        await Hospital.findByIdAndDelete(hospitalId);

        console.log(`🏥 Hospital "${hospital.name}" fully deleted. Summary:`, deletionLog);

        res.json({
            success: true,
            message: `Hospital "${hospital.name}" and all related data deleted successfully.`,
            deletionLog
        });
    } catch (err) {
        console.error('Delete hospital error:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// HOSPITAL ADMIN AUTH
// ==========================================

// Hospital Admin Signup (creates a hospitaladmin account) — Central Admin only
router.post('/admin/signup', verifyCentralAdmin, async (req, res) => {
    try {
        const { name, email, password, phone, hospitalId, aadhaarNumber, age } = req.body;

        if (!name || !email || !password || !hospitalId) {
            return res.status(400).json({ success: false, message: 'Name, email, password, and hospitalId are required' });
        }

        if (aadhaarNumber && !/^\d{12}$/.test(aadhaarNumber)) {
            return res.status(400).json({ success: false, message: 'Aadhaar number must be exactly 12 digits.' });
        }

        if (age !== undefined && age !== '') {
            const ageNum = Number(age);
            if (!Number.isInteger(ageNum) || ageNum < 1 || ageNum > 999) {
                return res.status(400).json({ success: false, message: 'Age must be a valid integer between 1 and 999.' });
            }
        }

        const pwErrH = validatePassword(password);
        if (pwErrH) return res.status(400).json({ success: false, message: pwErrH });

        const hospital = await Hospital.findOne({ _id: hospitalId, clinicType: { $ne: 'clinic' } });
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        const existing = await User.findOne({ email, hospitalId });
        if (existing) return res.status(400).json({ success: false, message: 'Email already registered for this hospital' });

        const admin = new User({
            name, email, password, phone: phone || '',
            role: 'hospitaladmin',
            hospitalId,
            aadhaarNumber: aadhaarNumber || '',
            age: age ? parseInt(age, 10) : undefined
        });

        await admin.save();

        // --- SEND WELCOME EMAIL (Dispatched asynchronously in background) ---
        (async () => {
            try {
                const hName = hospital.name || 'Medical 365';
                const loginUrl = hospital.customDomain ? `https://${hospital.customDomain}/login` : `https://${hospital.slug}.medical365.in/login`;
                await sendStaffWelcomeEmail({ email: admin.email, password: password, name: admin.name, role: 'Hospital Admin', hospitalName: hName, loginUrl });
            } catch (emailErr) { console.error('[hospital.routes] Failed to send email in background:', emailErr.message); }
        })();
        // --------------------------

        // Link hospital admin to hospital record
        hospital.adminUserId = admin._id;
        await hospital.save();

        res.status(201).json({
            success: true,
            message: 'Hospital Admin created successfully',
            user: {
                id: admin._id,
                name: admin.name,
                email: admin.email,
                role: 'hospitaladmin',
                hospitalId,
                hospitalName: hospital.name
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Hospital Admin Login — dedicated endpoint
router.post('/admin/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ success: false, message: 'Email and password are required' });

        const user = await User.findOne({ email: email.toLowerCase().trim() });
        if (!user) return res.status(401).json({ success: false, message: 'Invalid email or password' });

        // Only allow hospitaladmin role through this endpoint
        const userRole = typeof user.role === 'string' ? user.role : null;
        if (userRole !== 'hospitaladmin') {
            return res.status(403).json({ success: false, message: 'This login is for Hospital Admins only.' });
        }

        if (!user.hospitalId) {
            return res.status(403).json({ success: false, message: 'This account is not linked to any hospital. Contact your Central Admin.' });
        }

        const isPasswordValid = await user.comparePassword(password);
        if (!isPasswordValid) return res.status(401).json({ success: false, message: 'Invalid email or password' });

        const hospital = await Hospital.findById(user.hospitalId);
        if (!hospital) {
            return res.status(403).json({ success: false, message: 'Linked hospital not found. Contact your Central Admin.' });
        }

        if (!hospital.isActive) {
            return res.status(403).json({ success: false, message: 'Hospital account is inactive. Contact your Central Admin.' });
        }

        // Embed hospitalId in the JWT so all downstream middleware can scope data
        const token = jwt.sign(
            {
                userId: user._id,
                email: user.email,
                roleId: 'hospitaladmin',
                hospitalId: String(user.hospitalId)   // ← scoped in token
            },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.json({
            success: true,
            message: 'Login successful',
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                role: 'hospitaladmin',
                permissions: ['admin_manage_roles', 'admin_view_stats'],
                dashboardPath: '/hospitaladmin',
                navLinks: [],
                hospitalId: user.hospitalId,
                hospitalName: hospital.name,
                subscriptionPlan: hospital.subscriptionPlan || 'none',
                clinicType: hospital.clinicType || 'hospital'
            },
            token
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Get my hospital info (for hospital admins / staff)
router.get('/my-hospital', verifyToken, async (req, res) => {
    try {
        if (req.user.role === 'centraladmin' || req.user.role === 'superadmin') {
            return res.json({ success: true, hospital: null, message: 'Central admin manages all hospitals' });
        }

        const hospitalId = req.user.hospitalId?._id || req.user.hospitalId || null;
        const hospital = hospitalId
            ? await Hospital.findById(hospitalId)
            : null;

        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });
        const hospitalObj = hospital.toObject();
        if (isEnterprisePlanHospital(hospitalObj)) {
            hospitalObj.enterpriseUsage = await getEnterpriseLoginUsage(hospital._id);
        }
        res.json({ success: true, hospital: hospitalObj });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Get UPI IDs for the current hospital (Hospital Admin)
router.get('/my-hospital/upi-ids', verifyToken, async (req, res) => {
    try {
        if (!req.user?.hospitalId) return res.status(403).json({ success: false, message: 'Hospital context required' });
        const hospital = await Hospital.findById(req.user.hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });
        res.json({ success: true, upiIds: hospital.upiIds || [] });
    } catch (err) {
        console.error('Error fetching UPI IDs:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Update UPI IDs for the current hospital (Hospital Admin)
router.put('/my-hospital/upi-ids', verifyHospitalAdmin, async (req, res) => {
    try {
        const { upiIds } = req.body;
        if (!Array.isArray(upiIds)) {
            return res.status(400).json({ success: false, message: 'upiIds must be an array' });
        }
        // Validate each entry
        for (const item of upiIds) {
            if (typeof item.label !== 'string' || typeof item.upiId !== 'string' || !item.label.trim() || !item.upiId.trim()) {
                return res.status(400).json({ success: false, message: 'Each UPI entry must have non-empty label and upiId' });
            }
        }
        const hospital = await Hospital.findById(req.user.hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });
        hospital.upiIds = upiIds;
        await hospital.save();
        res.json({ success: true, message: 'UPI IDs updated', upiIds: hospital.upiIds });
    } catch (err) {
        console.error('Error updating UPI IDs:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Get branding details for current hospital (Authenticated Tenant)
router.get('/my-hospital/branding', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'Hospital context required' });

        const hospital = await Hospital.findById(hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        const mergedBranding = buildMergedHospitalBranding(hospital);
        const authoritativeAcc = resolveAuthoritativeAccreditation(hospital);

        res.json({
            success: true,
            hospital: {
                id: hospital._id,
                name: hospital.name,
                email: hospital.email,
                phone: hospital.phone,
                address: hospital.address,
                city: hospital.city,
                state: hospital.state,
                website: hospital.website,
                logo: hospital.logo,
                accreditation: authoritativeAcc,
                branding: mergedBranding,
                brandingSchema: hospital.brandingSchema || {}
            }
        });
    } catch (err) {
        console.error('Error fetching my-hospital branding:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Update branding & profile for current hospital (Hospital Admin)
router.put('/my-hospital/branding', verifyHospitalAdmin, async (req, res) => {
    try {
        // Security enforcement: hospital users/admins can NEVER activate or modify NABH accreditation
        if (
            req.body?.accreditation !== undefined ||
            req.body?.branding?.accreditation !== undefined ||
            req.body?.brandingSchema?.accreditation !== undefined
        ) {
            return res.status(403).json({
                success: false,
                message: 'Forbidden: NABH accreditation status can only be modified by Medical365 Central Admin.'
            });
        }

        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'Hospital context required' });

        const hospital = await Hospital.findById(hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        const {
            name, logo, email, phone, address, city, state, website,
            branding = {}
        } = req.body;

        // Update core profile fields if provided
        if (name && typeof name === 'string' && name.trim()) hospital.name = name.trim();
        if (logo !== undefined) hospital.logo = logo;
        if (email && typeof email === 'string') hospital.email = email.trim().toLowerCase();
        if (phone && typeof phone === 'string') hospital.phone = phone.trim();
        if (address !== undefined) hospital.address = address;
        if (city !== undefined) hospital.city = city;
        if (state !== undefined) hospital.state = state;
        if (website !== undefined) hospital.website = website;

        // Merge branding fields (strict allowlist; never touches accreditation)
        const currentBranding = hospital.branding?.toObject ? hospital.branding.toObject() : { ...(hospital.branding || {}) };
        delete currentBranding.accreditation;
        const allowedBrandingKeys = [
            'appName', 'tagline', 'logoUrl', 'faviconUrl', 'emailDisplayName',
            'primaryColor', 'secondaryColor', 'accentColor', 'successColor',
            'backgroundColor', 'textColor', 'supportEmail', 'supportPhone',
            'address', 'websiteUrl', 'footerText'
        ];

        for (const key of allowedBrandingKeys) {
            if (branding[key] !== undefined) {
                currentBranding[key] = branding[key];
            }
        }

        // If appName not provided, sync with hospital name
        if (!currentBranding.appName && hospital.name) {
            currentBranding.appName = hospital.name;
        }

        hospital.branding = currentBranding;
        hospital.markModified('branding');
        await hospital.save();
        clearPublicBrandingCache();

        const mergedBranding = buildMergedHospitalBranding(hospital);
        const authoritativeAcc = resolveAuthoritativeAccreditation(hospital);

        // Tenant-scoped real-time live update notification via Socket.IO
        emitTenantBrandingUpdate(req, hospital, mergedBranding);

        res.json({
            success: true,
            message: 'Hospital branding and profile updated successfully',
            hospital: {
                id: hospital._id,
                name: hospital.name,
                email: hospital.email,
                phone: hospital.phone,
                address: hospital.address,
                city: hospital.city,
                state: hospital.state,
                website: hospital.website,
                logo: hospital.logo,
                accreditation: authoritativeAcc,
                branding: mergedBranding
            }
        });
    } catch (err) {
        console.error('Error updating my-hospital branding:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Preview email template with current hospital branding (Hospital Admin)
router.post('/my-hospital/preview-email', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'Hospital context required' });

        const hospital = await Hospital.findById(hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        const { type = 'otp', recipientName = 'Dr. Rahul Sharma' } = req.body;
        const preview = renderEmailPreview({ type, hospital, recipientName });

        res.json({ success: true, preview });
    } catch (err) {
        console.error('Error generating email preview:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// Update facilities (Hospital admin specific feature)
router.put('/my-hospital/facilities', verifyHospitalAdmin, async (req, res) => {
    try {
        if (req.user.role === 'centraladmin' || req.user.role === 'superadmin') {
            return res.status(403).json({ success: false, message: 'Only hospital admins manage their facilities this way' });
        }

        const { facilities } = req.body;
        if (!facilities || !Array.isArray(facilities)) return res.status(400).json({ success: false, message: 'Valid facilities data array required' });

        const hospital = await Hospital.findByIdAndUpdate(
            req.user.hospitalId,
            { $set: { facilities } },
            { new: true, runValidators: true }
        );
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        res.json({ success: true, message: 'Facilities updated successfully', hospital });
    } catch (err) {
        console.error('Error updating facilities:', err);
        res.status(500).json({ success: false, message: err.message || 'An internal error occurred' });
    }
});

// Update department fees (Hospital admin specific feature)
router.put('/my-hospital/department-fees', verifyHospitalAdmin, async (req, res) => {
    try {
        if (req.user.role === 'centraladmin' || req.user.role === 'superadmin') {
            return res.status(403).json({ success: false, message: 'Only hospital admins manage their department fees this way' });
        }

        const { departmentFees, departmentValidity } = req.body;
        if (!departmentFees || typeof departmentFees !== 'object') {
            return res.status(400).json({ success: false, message: 'Department fees data required' });
        }

        const updateData = { departmentFees };
        if (departmentValidity && typeof departmentValidity === 'object') {
            updateData.departmentValidity = departmentValidity;
        }

        const hospital = await Hospital.findByIdAndUpdate(
            req.user.hospitalId,
            { $set: updateData },
            { new: true }
        );
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        res.json({ success: true, message: 'Department fees updated successfully', hospital });
    } catch (err) {
        console.error('Error updating department fees:', err);
        res.status(500).json({ success: false, message: err.message || 'An internal error occurred' });
    }
});

// ==========================================
// HOSPITAL INVENTORY MANAGEMENT
// Hospital admins manage their own medicine inventory
// ==========================================

// GET hospital inventory
router.get('/my-hospital/inventory', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital linked to this account' });

        const items = await Inventory.find({ hospitalId }).sort({ createdAt: -1 }).lean();
        res.json({ success: true, data: items });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ADD inventory item
router.post('/my-hospital/inventory', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital linked to this account' });

        const item = new Inventory({ ...req.body, hospitalId });
        await item.save();
        res.status(201).json({ success: true, data: item });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// UPDATE inventory item
router.put('/my-hospital/inventory/:id', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(403).json({ success: false, message: 'Hospital context required' });
        const item = await Inventory.findOne({ _id: req.params.id, hospitalId });
        if (!item) return res.status(404).json({ success: false, message: 'Item not found' });

        const allowed = ['name', 'salt', 'category', 'stock', 'unit', 'buyingPrice', 'sellingPrice', 'vendor', 'batchNumber', 'expiryDate', 'unitConfig', 'inventoryConfig', 'pricingConfig'];
        allowed.forEach(field => {
            if (req.body[field] !== undefined) item[field] = req.body[field];
        });

        await item.save(); // triggers status hook
        res.json({ success: true, data: item });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// DELETE inventory item
router.delete('/my-hospital/inventory/:id', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(403).json({ success: false, message: 'Hospital context required' });
        const deleted = await Inventory.findOneAndDelete({ _id: req.params.id, hospitalId });
        if (!deleted) return res.status(404).json({ success: false, message: 'Item not found' });
        res.json({ success: true, message: 'Item deleted' });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// HOSPITAL LAB TEST PRICING
// Hospital admins set their own lab test prices
// ==========================================

// GET lab tests with hospital prices (global + hospital-specific)
router.get('/my-hospital/lab-tests', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital linked' });

        const hid = hospitalId.toString();
        const tests = await LabTest.find({
            isActive: true,
            $or: [{ hospitalId: null }, { hospitalId: hospitalId }]
        }).sort({ name: 1 }).lean();

        tests.forEach(t => {
            const hp = t.hospitalPrices && t.hospitalPrices[hid];
            t.hospitalPrice = hp !== undefined ? hp : null;
            t.effectivePrice = hp !== undefined ? hp : t.price;
            t.isOwnTest = t.hospitalId ? t.hospitalId.toString() === hid : false;
        });
        res.json({ success: true, data: tests });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// SET hospital-specific lab test price
router.put('/my-hospital/lab-tests/:testId/price', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital linked' });

        const { price } = req.body;
        const test = await LabTest.findById(req.params.testId);
        if (!test) return res.status(404).json({ success: false, message: 'Lab test not found' });

        if (price === null || price === undefined || price === '') {
            test.hospitalPrices.delete(hospitalId.toString());
        } else {
            test.hospitalPrices.set(hospitalId.toString(), Number(price));
        }
        await test.save();
        res.json({ success: true, message: 'Price updated', data: test });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// HOSPITAL STATS (Central & Hospital Admins)
// Full hospital analytics dashboard
// ==========================================
router.get('/:id/stats', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.params.id;
        const { startDate, endDate } = req.query;

        if (!mongoose.Types.ObjectId.isValid(hospitalId)) {
            return res.status(400).json({ success: false, message: 'Invalid hospital ID' });
        }

        // Security check for hospital admins (supports custom 'Admin' / 'Hospital Admin' roles via _roleData)
        const resolvedRole = String(req.user._roleData?.name || req.user.role || '').toLowerCase().trim();
        const isPlatformAdmin = !req.user.hospitalId && (resolvedRole === 'centraladmin' || resolvedRole === 'superadmin');
        if (!isPlatformAdmin && String(req.user.hospitalId) !== hospitalId) {
            return res.status(403).json({ success: false, message: 'Unauthorized to view stats for this hospital' });
        }

        // Lazy-load models to avoid circular issues
        const Appointment = require('../models/appointment.model');
        const Doctor = require('../models/doctor.model');
        const Lab = require('../models/lab.model');
        const LabLocation = require('../models/labLocation.model');
        const LabOrder = require('../models/labOrder.model');
        const Pharmacy = require('../models/pharmacy.model');
        const LabReport = require('../models/labReport.model');
        const PharmacyOrder = require('../models/pharmacyOrder.model');
        const PaymentTransaction = require('../models/paymentTransaction.model');
        const Role = require('../models/role.model');
        const Bed = require('../models/bed.model');
        const { getTenantConnection } = require('../db/tenantDb');
        const { getTenantModels } = require('../db/tenantModels');

        // Parallel initial fetch: Hospital record + All Roles lookup map
        const [hospital, roles, doctorIds] = await Promise.all([
            Hospital.findById(hospitalId).populate('adminUserId', 'name email').lean(),
            Role.find().select('_id name').lean(),
            Doctor.find({ hospitalId }).select('_id doctorId userId').lean()
        ]);

        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        // Build fast in-memory role lookup
        const roleMap = new Map(roles.map(r => [String(r._id), r.name]));
        const patientRoleIds = roles.filter(r => /^patient$/i.test(r.name)).map(r => r._id);
        const excludedRoles = ['centraladmin', 'superadmin', 'hospitaladmin', 'patient', ...patientRoleIds.map(String), ...patientRoleIds];

        const doctorObjectIds = doctorIds.map(d => d._id);
        const doctorUserIds = doctorIds.map(d => d.userId).filter(Boolean);

        // Date filter construction
        let dateFilter = {};
        if (startDate || endDate) {
            dateFilter.appointmentDate = {};
            if (startDate) dateFilter.appointmentDate.$gte = new Date(startDate);
            if (endDate) dateFilter.appointmentDate.$lte = new Date(endDate);
        }

        let createdDateFilter = {};
        if (startDate || endDate) {
            createdDateFilter.createdAt = {};
            if (startDate) createdDateFilter.createdAt.$gte = new Date(startDate);
            if (endDate) createdDateFilter.createdAt.$lte = new Date(endDate);
        }

        const appointmentMatch = {
            $or: [
                { hospitalId: new mongoose.Types.ObjectId(hospitalId) },
                { doctorId: { $in: doctorObjectIds } }
            ]
        };

        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const todayEnd = new Date();
        todayEnd.setHours(23, 59, 59, 999);

        let tenantBedCount = 0;
        let tenantOccupiedCount = 0;
        let activeAdmissionsCount = 0;
        try {
            const tConn = await getTenantConnection(String(hospitalId));
            if (tConn) {
                const { Bed: TenantBed, Admission: TenantAdmission } = getTenantModels(tConn);
                [tenantBedCount, tenantOccupiedCount, activeAdmissionsCount] = await Promise.all([
                    TenantBed.countDocuments({ hospitalId }),
                    TenantBed.countDocuments({ hospitalId, status: 'OCCUPIED' }),
                    TenantAdmission.countDocuments({ hospitalId, status: 'Admitted' })
                ]);
            }
        } catch (_) {}

        // Run ALL remaining analytics and list queries concurrently in parallel
        const [
            totalStaff,
            staffByRole,
            doctorCount,
            labCount,
            labLocationCount,
            pharmacyCount,
            masterTotalBeds,
            masterOccupiedBeds,
            registeredPatientCount,
            uniquePatientIds,
            totalAppointments,
            todayAppointments,
            completedAppointments,
            pendingAppointments,
            revenueData,
            paymentTxnData,
            monthlyRevenue,
            labReportCount,
            completedLabReportsCount,
            pendingLabReports,
            pendingLabOrdersCount,
            pharmacyOrderCount,
            recentAppointments,
            staffList
        ] = await Promise.all([
            // 1. Staff count
            User.countDocuments({
                hospitalId,
                role: { $nin: excludedRoles }
            }),
            // 1b. Staff by role
            User.aggregate([
                {
                    $match: {
                        hospitalId: new mongoose.Types.ObjectId(hospitalId),
                        role: { $nin: excludedRoles }
                    }
                },
                { $group: { _id: '$role', count: { $sum: 1 } } }
            ]),
            // 2. Doctor count
            Doctor.countDocuments({ hospitalId }),
            // 3. Lab count
            Lab.countDocuments({ hospitalId }),
            LabLocation.countDocuments({ hospitalId, isActive: true }).catch(() => 0),
            // 4. Pharmacy count
            Pharmacy.countDocuments({ hospitalId }),
            // 4b. Bed Occupancy (master fallback)
            Bed.countDocuments({ hospitalId }),
            Bed.countDocuments({ hospitalId, status: 'OCCUPIED' }),
            // 5. Registered & Unique Patients
            User.countDocuments({ hospitalId, role: { $in: ['patient', ...patientRoleIds] } }),
            Appointment.distinct('userId', {
                $or: [
                    { hospitalId: new mongoose.Types.ObjectId(hospitalId) },
                    { doctorId: { $in: doctorObjectIds } }
                ],
                ...dateFilter
            }),
            // 6. Appointments stats
            Appointment.countDocuments({
                ...appointmentMatch,
                ...dateFilter
            }),
            Appointment.countDocuments({
                ...appointmentMatch,
                appointmentDate: { $gte: todayStart, $lte: todayEnd },
                status: { $ne: 'cancelled' }
            }),
            Appointment.countDocuments({
                ...appointmentMatch,
                status: 'completed',
                ...dateFilter
            }),
            Appointment.countDocuments({
                ...appointmentMatch,
                status: { $in: ['pending', 'confirmed'] },
                ...dateFilter
            }),
            // 7. Revenue (Appointments + PaymentTransactions)
            Appointment.aggregate([
                {
                    $match: {
                        $and: [
                            appointmentMatch,
                            {
                                $or: [
                                    { paymentStatus: { $regex: /^paid$/i } },
                                    { amount: { $gt: 0 } }
                                ]
                            }
                        ],
                        ...(startDate || endDate ? { appointmentDate: dateFilter.appointmentDate } : {})
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalRevenue: { $sum: '$amount' }
                    }
                }
            ]),
            PaymentTransaction.aggregate([
                {
                    $match: {
                        hospitalId: new mongoose.Types.ObjectId(hospitalId),
                        paymentStatus: { $regex: /^paid$/i },
                        ...(startDate || endDate ? { createdAt: createdDateFilter.createdAt } : {})
                    }
                },
                {
                    $group: {
                        _id: null,
                        totalCollected: { $sum: '$amount' }
                    }
                }
            ]).catch(() => []),
            // 7b. Monthly revenue
            Appointment.aggregate([
                {
                    $match: {
                        $and: [
                            appointmentMatch,
                            {
                                $or: [
                                    { paymentStatus: { $regex: /^paid$/i } },
                                    { amount: { $gt: 0 } }
                                ]
                            }
                        ],
                        appointmentDate: { $gte: sixMonthsAgo }
                    }
                },
                {
                    $group: {
                        _id: {
                            year: { $year: '$appointmentDate' },
                            month: { $month: '$appointmentDate' }
                        },
                        revenue: { $sum: '$amount' },
                        count: { $sum: 1 }
                    }
                },
                { $sort: { '_id.year': 1, '_id.month': 1 } }
            ]),
            // 8. Lab reports & orders
            LabReport.countDocuments({
                $or: [
                    { hospitalId },
                    ...(doctorUserIds.length > 0 ? [{ doctorId: { $in: doctorUserIds } }] : [])
                ],
                ...createdDateFilter
            }),
            LabReport.countDocuments({
                $or: [
                    { hospitalId },
                    ...(doctorUserIds.length > 0 ? [{ doctorId: { $in: doctorUserIds } }] : [])
                ],
                reportStatus: { $in: ['UPLOADED', 'RELEASED', 'APPROVED', 'DONE'] },
                ...createdDateFilter
            }),
            LabReport.countDocuments({
                $or: [
                    { hospitalId },
                    ...(doctorUserIds.length > 0 ? [{ doctorId: { $in: doctorUserIds } }] : [])
                ],
                reportStatus: { $in: ['PENDING', 'GENERATED', 'UNDER_REVIEW'] },
                ...createdDateFilter
            }),
            LabOrder.countDocuments({
                hospitalId,
                status: { $in: ['Confirmed', 'In Progress'] },
                ...createdDateFilter
            }).catch(() => 0),
            // 9. Pharmacy orders
            PharmacyOrder.countDocuments({
                $or: [
                    { hospitalId },
                    ...(doctorUserIds.length > 0 ? [{ doctorId: { $in: doctorUserIds } }] : [])
                ],
                ...createdDateFilter
            }),
            // 10. Recent appointments
            Appointment.find({
                ...appointmentMatch,
                ...dateFilter
            })
                .populate('userId', 'name patientId phone')
                .populate('doctorId', 'name specialty')
                .sort({ createdAt: -1 })
                .limit(10)
                .lean(),
            // 11. Staff list
            User.find({
                hospitalId,
                role: { $nin: excludedRoles }
            }, { password: 0 })
                .sort({ createdAt: -1 })
                .lean()
        ]);

        // In-memory role resolution (0ms, no extra DB queries)
        const staffBreakdown = staffByRole.map((item) => {
            const name = roleMap.get(String(item._id)) || String(item._id);
            return { role: name, count: item.count };
        }).filter(item => item.role && item.role.toLowerCase() !== 'patient');

        const actualStaff = staffList.map((u) => {
            const roleName = roleMap.get(String(u.role)) || String(u.role);
            return { ...u, roleName };
        }).filter(u => !['patient'].includes(u.roleName?.toLowerCase()));

        const totalBeds = tenantBedCount > 0 ? tenantBedCount : masterTotalBeds;
        const occupiedBeds = tenantBedCount > 0
            ? Math.min(totalBeds, Math.max(tenantOccupiedCount, activeAdmissionsCount))
            : masterOccupiedBeds;
        const appointmentRevenue = revenueData[0]?.totalRevenue || 0;
        const paymentTxnRevenue = paymentTxnData[0]?.totalCollected || 0;
        const totalRevenue = Math.max(appointmentRevenue, paymentTxnRevenue);
        const totalPatients = Math.max(uniquePatientIds.length, (startDate || endDate) ? 0 : registeredPatientCount);
        const occupancyRate = totalBeds > 0 ? Math.round((occupiedBeds / totalBeds) * 100) : 0;

        const callerRole = String(req.user._roleData?.name || req.user.role || '').toLowerCase();
        const isCentralCaller = callerRole === 'centraladmin' || callerRole === 'superadmin';
        const authoritativeAcc = resolveAuthoritativeAccreditation(hospital);
        const accPayload = isCentralCaller
            ? {
                ...authoritativeAcc,
                auditTrail: Array.isArray(hospital.accreditation?.auditTrail)
                    ? [...hospital.accreditation.auditTrail].reverse()
                    : []
            }
            : authoritativeAcc;

        res.json({
            success: true,
            hospital: {
                ...hospital,
                accreditation: accPayload,
                adminName: hospital.adminUserId?.name || null,
                adminEmail: hospital.adminUserId?.email || null
            },
            stats: {
                totalStaff,
                doctorCount,
                totalDoctors: doctorCount,
                labCount: Math.max(labCount, labLocationCount),
                pharmacyCount,
                totalBeds,
                occupiedBeds,
                activeAdmissions: activeAdmissionsCount,
                occupancyRate,
                staffBreakdown,
                totalPatients,
                totalAppointments,
                todayAppointments,
                completedAppointments,
                pendingAppointments,
                totalRevenue,
                monthlyRevenue,
                labReportCount,
                completedLabReports: completedLabReportsCount,
                pendingLabReports,
                pendingLabOrders: pendingLabOrdersCount,
                pharmacyOrderCount
            },
            recentAppointments,
            staffList: actualStaff
        });
    } catch (err) {
        console.error('Hospital stats error:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});


// ==========================================
// WHITE-LABEL BRANDING (Central Admin)
// ==========================================

/**
 * GET /api/hospitals/:id/branding — PUBLIC (no auth)
 * Returns the branding config for a hospital (for theming login pages)
 */
router.get('/:id/branding', async (req, res) => {
    try {
        const hospital = await Hospital.findById(
            req.params.id,
            'name branding brandingSchema logo slug city address phone email website accreditation'
        ).lean();
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });
        const mergedBranding = buildMergedHospitalBranding(hospital);
        mergedBranding.hospitalId = hospital._id;
        res.json({
            success: true,
            branding: mergedBranding,
            hospitalName: mergedBranding.appName || hospital.name,
            hospitalId: hospital._id,
            logo: hospital.logo,
            accreditation: mergedBranding.accreditation || { enabled: false }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

/**
 * PUT /api/hospitals/:id/branding — Central Admin only
 * Save / update the white-label branding config for a hospital (NABH status excluded)
 */
router.put('/:id/branding', verifyCentralAdmin, async (req, res) => {
    try {
        if (req.body?.accreditation !== undefined || req.body?.branding?.accreditation !== undefined) {
            return res.status(400).json({
                success: false,
                message: 'NABH accreditation cannot be changed via Branding Studio. Use /api/hospitals/:id/nabh instead.'
            });
        }

        const {
            appName, tagline, logoUrl, faviconUrl,
            primaryColor, secondaryColor, accentColor, successColor,
            backgroundColor, textColor,
            supportEmail, supportPhone, address,
            websiteUrl, instagramUrl, facebookUrl, twitterUrl,
            footerText
        } = req.body;

        const hospital = await Hospital.findById(req.params.id);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital not found' });

        // Merge branding fields (only update what is provided; never overwrite accreditation)
        const branding = hospital.branding?.toObject ? hospital.branding.toObject() : { ...(hospital.branding || {}) };
        delete branding.accreditation;
        if (appName !== undefined) branding.appName = appName;
        if (tagline !== undefined) branding.tagline = tagline;
        if (logoUrl !== undefined) branding.logoUrl = logoUrl;
        if (faviconUrl !== undefined) branding.faviconUrl = faviconUrl;
        if (primaryColor !== undefined) branding.primaryColor = primaryColor;
        if (secondaryColor !== undefined) branding.secondaryColor = secondaryColor;
        if (accentColor !== undefined) branding.accentColor = accentColor;
        if (successColor !== undefined) branding.successColor = successColor;
        if (backgroundColor !== undefined) branding.backgroundColor = backgroundColor;
        if (textColor !== undefined) branding.textColor = textColor;
        if (supportEmail !== undefined) branding.supportEmail = supportEmail;
        if (supportPhone !== undefined) branding.supportPhone = supportPhone;
        if (address !== undefined) branding.address = address;
        if (websiteUrl !== undefined) branding.websiteUrl = websiteUrl;
        if (instagramUrl !== undefined) branding.instagramUrl = instagramUrl;
        if (facebookUrl !== undefined) branding.facebookUrl = facebookUrl;
        if (twitterUrl !== undefined) branding.twitterUrl = twitterUrl;
        if (footerText !== undefined) branding.footerText = footerText;

        hospital.branding = branding;
        hospital.markModified('branding');
        await hospital.save();
        clearPublicBrandingCache();

        const mergedBranding = buildMergedHospitalBranding(hospital);
        const authoritativeAcc = resolveAuthoritativeAccreditation(hospital);

        // Tenant-scoped socket event for real-time UI updates
        emitTenantBrandingUpdate(req, hospital, mergedBranding);

        res.json({
            success: true,
            message: 'Branding updated successfully',
            branding: mergedBranding,
            accreditation: authoritativeAcc
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// ==========================================
// CENTRAL ADMIN: NABH ACCREDITATION CONTROL
// Exclusive to Central Admin / Super Admin with persistent audit trail
// ==========================================

/**
 * GET /api/hospitals/:id/nabh — Central Admin only
 * View a specific hospital's NABH accreditation status, certificate number, and audit trail
 */
router.get('/:id/nabh', verifyCentralAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid hospital ID' });
        }

        const hospital = await Hospital.findById(req.params.id, 'name slug accreditation').lean();
        if (!hospital) {
            return res.status(404).json({ success: false, message: 'Hospital not found' });
        }

        const nabh = resolveAuthoritativeAccreditation(hospital);
        const rawTrail = Array.isArray(hospital.accreditation?.auditTrail) ? hospital.accreditation.auditTrail : [];

        res.json({
            success: true,
            hospitalId: hospital._id,
            hospitalName: hospital.name,
            nabh: {
                ...nabh,
                auditTrail: [...rawTrail].reverse()
            }
        });
    } catch (err) {
        console.error('Error fetching hospital NABH status:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

/**
 * PUT/PATCH /api/hospitals/:id/nabh — Central Admin only
 * Activate, deactivate, or update verified NABH certificate number for a hospital
 */
const updateHospitalNabhStatus = async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid hospital ID' });
        }

        const { enabled, certNo } = req.body || {};
        if (typeof enabled !== 'boolean') {
            return res.status(400).json({ success: false, message: 'enabled must be explicitly provided as a boolean (true or false)' });
        }
        if (req.body?.logoUrl !== undefined) {
            return res.status(400).json({
                success: false,
                message: 'Custom per-hospital NABH PNG upload/URL is disallowed. Activated hospitals use the shared Medical365 NABH logo asset.'
            });
        }

        const hospital = await Hospital.findById(req.params.id);
        if (!hospital) {
            return res.status(404).json({ success: false, message: 'Hospital not found' });
        }

        const prevAcc = hospital.accreditation?.toObject ? hospital.accreditation.toObject() : (hospital.accreditation || {});
        const prevEnabled = prevAcc.enabled === true;
        const cleanCertNo = certNo !== undefined
            ? String(certNo).trim()
            : (prevAcc.certNo ? String(prevAcc.certNo).trim() : '');

        const adminId = req.user._id || req.user.userId;
        const adminName = req.user.name || req.user.email || 'Central Admin';
        const adminEmail = req.user.email || '';
        const now = new Date();
        const clientIp = req.ip || req.headers['x-forwarded-for'] || '';

        let trailAction = 'CERT_UPDATED';
        let auditEnumAction = 'NABH_ACCREDITATION_UPDATED';
        if (!prevEnabled && enabled) {
            trailAction = 'ACTIVATED';
            auditEnumAction = 'NABH_ACCREDITATION_ACTIVATED';
        } else if (prevEnabled && !enabled) {
            trailAction = 'DEACTIVATED';
            auditEnumAction = 'NABH_ACCREDITATION_DEACTIVATED';
        }

        const existingTrail = Array.isArray(prevAcc.auditTrail) ? prevAcc.auditTrail : [];
        const newEntry = {
            action: trailAction,
            enabled,
            certNo: enabled ? cleanCertNo : '',
            adminId,
            adminName,
            adminEmail,
            timestamp: now,
            ip: String(clientIp)
        };

        hospital.accreditation = {
            enabled,
            certNo: cleanCertNo,
            updatedBy: adminId,
            updatedByName: adminName,
            updatedAt: now,
            auditTrail: [...existingTrail, newEntry].slice(-100)
        };
        hospital.markModified('accreditation');
        await hospital.save();

        // Persist immutable compliance entry in AuditLog as well
        try {
            await AuditLog.create({
                clinicId: hospital._id,
                userId: adminId,
                userName: adminName,
                role: req.user._roleData?.name || req.user.role || 'centraladmin',
                action: auditEnumAction,
                targetModel: 'Hospital',
                targetId: hospital._id,
                targetLabel: `${hospital.name} (NABH ${enabled ? 'Enabled' : 'Disabled'}${enabled && cleanCertNo ? ` — ${cleanCertNo}` : ''})`,
                ip: String(clientIp),
                userAgent: req.headers['user-agent'] || '',
                success: true
            });
        } catch (auditErr) {
            console.warn('Warning: Could not write NABH AuditLog record:', auditErr.message);
        }

        clearPublicBrandingCache();
        const mergedBranding = buildMergedHospitalBranding(hospital);
        const authoritativeAcc = resolveAuthoritativeAccreditation(hospital);

        // Emit tenant-scoped update so ONLY this hospital updates live
        emitTenantBrandingUpdate(req, hospital, mergedBranding);

        res.json({
            success: true,
            message: `NABH accreditation ${enabled ? 'activated' : 'deactivated'} for ${hospital.name}`,
            hospitalId: hospital._id,
            hospitalName: hospital.name,
            nabh: {
                ...authoritativeAcc,
                auditTrail: [...(hospital.accreditation.auditTrail || [])].reverse()
            }
        });
    } catch (err) {
        console.error('Error updating hospital NABH status:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
};

router.put('/:id/nabh', verifyCentralAdmin, updateHospitalNabhStatus);
router.patch('/:id/nabh', verifyCentralAdmin, updateHospitalNabhStatus);

// ==========================================
// DEPARTMENT-WISE UPI ACCOUNT MANAGEMENT
// ==========================================

// 1. List all department UPI accounts for the hospital
router.get('/my-hospital/department-upi', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital context' });

        const upis = await DepartmentUpi.find({ hospitalId })
            .populate('staffUserId', 'name email phone')
            .populate('createdBy', 'name')
            .sort({ createdAt: -1 });

        res.json({ success: true, departmentUpis: upis });
    } catch (err) {
        console.error('Error fetching department UPIs:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 2. Create a new department UPI account (Hospital Admin only)
router.post('/my-hospital/department-upi', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital context' });

        const { staffUserId, upiId, label } = req.body;

        if (!staffUserId || !upiId || !label) {
            return res.status(400).json({ success: false, message: 'staffUserId, upiId, and label are required' });
        }

        // Validate staff exists and belongs to this hospital
        const staffUser = await User.findOne({ _id: staffUserId, hospitalId });
        if (!staffUser) {
            return res.status(404).json({ success: false, message: 'Staff member not found in this hospital' });
        }

        // Get role name for denormalization
        let staffRoleName = 'Staff';
        const specialRoles = ['centraladmin', 'superadmin', 'hospitaladmin'];
        if (typeof staffUser.role === 'string' && specialRoles.includes(staffUser.role)) {
            return res.status(400).json({ success: false, message: 'Cannot assign UPI to admin accounts' });
        }
        if (staffUser.role && mongoose.Types.ObjectId.isValid(staffUser.role)) {
            const roleDoc = await Role.findById(staffUser.role);
            if (roleDoc) staffRoleName = roleDoc.name;
        } else if (typeof staffUser.role === 'string') {
            staffRoleName = staffUser.role;
        }

        // Check one-staff-one-UPI constraint
        const existingForStaff = await DepartmentUpi.findOne({ hospitalId, staffUserId });
        if (existingForStaff) {
            return res.status(400).json({ success: false, message: 'This staff member already has a UPI account assigned. Each staff can have only one UPI account.' });
        }

        // Check duplicate UPI ID within hospital
        const existingUpiId = await DepartmentUpi.findOne({ hospitalId, upiId: upiId.trim() });
        if (existingUpiId) {
            return res.status(400).json({ success: false, message: 'This UPI ID is already configured for another department in this hospital.' });
        }

        const newUpi = new DepartmentUpi({
            hospitalId,
            staffUserId,
            staffRoleName,
            upiId: upiId.trim(),
            label: label.trim(),
            isActive: true,
            createdBy: req.user._id || req.user.userId
        });

        await newUpi.save();

        const populated = await DepartmentUpi.findById(newUpi._id)
            .populate('staffUserId', 'name email phone')
            .populate('createdBy', 'name');

        res.status(201).json({ success: true, message: 'Department UPI account created', departmentUpi: populated });
    } catch (err) {
        // Handle MongoDB duplicate key errors
        if (err.code === 11000) {
            return res.status(400).json({ success: false, message: 'Duplicate UPI assignment detected. Each staff can have only one UPI, and each UPI ID must be unique within the hospital.' });
        }
        console.error('Error creating department UPI:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 3. Update a department UPI account (Hospital Admin only)
router.put('/my-hospital/department-upi/:id', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital context' });

        const upiDoc = await DepartmentUpi.findOne({ _id: req.params.id, hospitalId });
        if (!upiDoc) {
            return res.status(404).json({ success: false, message: 'Department UPI account not found' });
        }

        const { upiId, label, staffUserId, isActive } = req.body;

        // If changing UPI ID, check for duplicates
        if (upiId !== undefined && upiId.trim() !== upiDoc.upiId) {
            const duplicate = await DepartmentUpi.findOne({ hospitalId, upiId: upiId.trim(), _id: { $ne: upiDoc._id } });
            if (duplicate) {
                return res.status(400).json({ success: false, message: 'This UPI ID is already configured for another department.' });
            }
            upiDoc.upiId = upiId.trim();
        }

        // If changing staff assignment, validate and update role name
        if (staffUserId !== undefined && String(staffUserId) !== String(upiDoc.staffUserId)) {
            const newStaff = await User.findOne({ _id: staffUserId, hospitalId });
            if (!newStaff) {
                return res.status(404).json({ success: false, message: 'New staff member not found in this hospital' });
            }
            // Check if new staff already has a UPI
            const existingForNewStaff = await DepartmentUpi.findOne({ hospitalId, staffUserId, _id: { $ne: upiDoc._id } });
            if (existingForNewStaff) {
                return res.status(400).json({ success: false, message: 'The selected staff member already has a UPI account assigned.' });
            }

            let newRoleName = 'Staff';
            if (newStaff.role && mongoose.Types.ObjectId.isValid(newStaff.role)) {
                const roleDoc = await Role.findById(newStaff.role);
                if (roleDoc) newRoleName = roleDoc.name;
            } else if (typeof newStaff.role === 'string') {
                newRoleName = newStaff.role;
            }

            upiDoc.staffUserId = staffUserId;
            upiDoc.staffRoleName = newRoleName;
        }

        if (label !== undefined) upiDoc.label = label.trim();
        if (isActive !== undefined) upiDoc.isActive = isActive;

        await upiDoc.save();

        const populated = await DepartmentUpi.findById(upiDoc._id)
            .populate('staffUserId', 'name email phone')
            .populate('createdBy', 'name');

        res.json({ success: true, message: 'Department UPI account updated', departmentUpi: populated });
    } catch (err) {
        if (err.code === 11000) {
            return res.status(400).json({ success: false, message: 'Duplicate UPI assignment detected.' });
        }
        console.error('Error updating department UPI:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 4. Delete a department UPI account (Hospital Admin only)
router.delete('/my-hospital/department-upi/:id', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital context' });

        const upiDoc = await DepartmentUpi.findOne({ _id: req.params.id, hospitalId });
        if (!upiDoc) {
            return res.status(404).json({ success: false, message: 'Department UPI account not found' });
        }

        await DepartmentUpi.deleteOne({ _id: upiDoc._id });
        res.json({ success: true, message: 'Department UPI account deleted' });
    } catch (err) {
        console.error('Error deleting department UPI:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 5. Get department UPI by role name (for module-wise visibility)
router.get('/my-hospital/department-upi/by-role/:roleName', verifyToken, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital context' });

        const roleName = decodeURIComponent(req.params.roleName).trim();

        // Case-insensitive, partial match on role name (e.g. 'Reception' matches 'Receptionist')
        const upiDoc = await DepartmentUpi.findOne({
            hospitalId,
            staffRoleName: { $regex: new RegExp(roleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') },
            isActive: true
        });

        if (!upiDoc) {
            return res.json({ success: true, departmentUpi: null, message: 'No UPI account configured for this department' });
        }

        res.json({ success: true, departmentUpi: upiDoc });
    } catch (err) {
        console.error('Error fetching department UPI by role:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 6. Get eligible staff members for UPI assignment (Hospital Admin)
router.get('/my-hospital/staff-for-upi', verifyHospitalAdmin, async (req, res) => {
    try {
        const hospitalId = req.user.hospitalId;
        if (!hospitalId) return res.status(400).json({ success: false, message: 'No hospital context' });

        // Get all users for this hospital (exclude patients and admins)
        const allUsers = await User.find({ hospitalId }).select('name email phone role');

        // Resolve role names
        const specialRoles = ['centraladmin', 'superadmin', 'hospitaladmin', 'patient', 'doctor'];
        const eligibleStaff = [];

        for (const user of allUsers) {
            // Skip special/admin roles
            if (typeof user.role === 'string' && specialRoles.includes(user.role.toLowerCase())) continue;

            let roleName = 'Staff';
            if (user.role && mongoose.Types.ObjectId.isValid(user.role)) {
                const roleDoc = await Role.findById(user.role).lean();
                if (roleDoc) roleName = roleDoc.name;
                // Skip if the role is patient-related or doctor-related (allow doctor assistant)
                if (roleDoc && (roleDoc.name.toLowerCase() === 'patient' || ((roleDoc.name.toLowerCase().includes('doctor') || roleDoc.name.toLowerCase() === 'doctor') && !roleDoc.name.toLowerCase().includes('assistant')))) continue;
            } else if (typeof user.role === 'string') {
                roleName = user.role;
            }

            eligibleStaff.push({
                _id: user._id,
                name: user.name,
                email: user.email,
                phone: user.phone,
                roleName
            });
        }

        // Get staff IDs that already have UPI assigned
        const assignedUpiDocs = await DepartmentUpi.find({ hospitalId }).select('staffUserId');
        const assignedStaffIds = new Set(assignedUpiDocs.map(d => String(d.staffUserId)));

        // Mark staff availability
        const staffList = eligibleStaff.map(s => ({
            ...s,
            hasUpiAssigned: assignedStaffIds.has(String(s._id))
        }));

        res.json({ success: true, staff: staffList });
    } catch (err) {
        console.error('Error fetching eligible staff for UPI:', err);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

module.exports = router;
module.exports.verifyCentralAdmin = verifyCentralAdmin;
module.exports.verifyHospitalAdmin = verifyHospitalAdmin;
module.exports.resolveAuthoritativeAccreditation = resolveAuthoritativeAccreditation;
module.exports.COMMON_NABH_LOGO_PATH = COMMON_NABH_LOGO_PATH;

