const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { verifyToken } = require('../middleware/auth.middleware');
const ReferralMaster = require('../models/referral.model');
const DoctorMaster = require('../models/doctor.model');
const UserMaster = require('../models/user.model');
const AppointmentMaster = require('../models/appointment.model');
const ClinicPatient = require('../models/clinicPatient.model');
const { getTenantModels } = require('../db/tenantModels');
const { requireTenant } = require('../middleware/tenantMiddleware');

const getReferralModel = (req) => {
    if (req.tenantDb) {
        const { Referral } = getTenantModels(req.tenantDb);
        if (!Referral) throw new Error('Tenant Referral model unavailable');
        return Referral;
    }
    return ReferralMaster;
};

// Resolve all IDs that can represent the logged-in doctor (User._id + master/tenant Doctor._id)
async function resolveDoctorIdentifiers(req) {
    const hospitalId = req.hospitalId || req.user?.hospitalId || null;
    const rawUserId = req.user?._id || req.user?.id;
    const email = req.user?.email ? String(req.user.email).toLowerCase().trim() : null;
    const ids = [];
    const seen = new Set();

    const addId = (val) => {
        if (!val) return;
        const s = String(val);
        if (!seen.has(s) && mongoose.Types.ObjectId.isValid(s)) {
            seen.add(s);
            ids.push(new mongoose.Types.ObjectId(s));
        }
    };

    addId(rawUserId);

    const hospScope = hospitalId ? { hospitalId } : {};
    const TenantDoctor = req.tenantDb ? getTenantModels(req.tenantDb).Doctor : null;
    const TenantUser = req.tenantDb ? getTenantModels(req.tenantDb).User : null;

    const docLookups = [
        DoctorMaster.find({ $or: [{ userId: rawUserId }, ...(email ? [{ email }] : [])], ...hospScope }).select('_id userId').lean()
    ];
    if (TenantDoctor) {
        docLookups.push(
            TenantDoctor.find({ $or: [{ userId: rawUserId }, ...(email ? [{ email }] : [])], ...hospScope }).select('_id userId').lean()
        );
    }
    if (TenantUser && email) {
        docLookups.push(TenantUser.find({ email, ...hospScope }).select('_id').lean());
    }

    const results = await Promise.all(docLookups);
    results.flat().forEach((d) => {
        if (!d) return;
        addId(d._id);
        addId(d.userId);
    });

    return ids;
}

// Helper: robustly populate referral fields from Master + Tenant User / Doctor / ClinicPatient collections
async function populateReferralData(referrals, req) {
    if (!referrals) return null;
    const isArray = Array.isArray(referrals);
    const list = isArray ? referrals : [referrals];

    const tenantModels = req?.tenantDb ? getTenantModels(req.tenantDb) : null;
    const SurgeryPlanModel = tenantModels?.SurgeryPlan || require('../models/surgeryPlan.model');
    const TenantUser = tenantModels?.User || null;
    const TenantDoctor = tenantModels?.Doctor || null;
    const TenantAppt = tenantModels?.Appointment || null;

    const lookupDoctorOrUser = async (rawDoc, hospScope) => {
        if (!rawDoc) return null;
        let d = await UserMaster.findOne({ _id: rawDoc, ...hospScope }).select('name email phone specialization firstName lastName').lean();
        if (!d && TenantUser) d = await TenantUser.findOne({ _id: rawDoc, ...hospScope }).select('name email phone specialization firstName lastName').lean();
        if (!d) d = await DoctorMaster.findOne({ _id: rawDoc, ...hospScope }).select('name email phone specialization firstName lastName userId').lean();
        if (!d && TenantDoctor) d = await TenantDoctor.findOne({ _id: rawDoc, ...hospScope }).select('name email phone specialization firstName lastName userId').lean();
        if (!d) d = await DoctorMaster.findOne({ userId: rawDoc, ...hospScope }).select('name email phone specialization firstName lastName userId').lean();
        if (!d && TenantDoctor) d = await TenantDoctor.findOne({ userId: rawDoc, ...hospScope }).select('name email phone specialization firstName lastName userId').lean();
        if (!d) d = await UserMaster.findById(rawDoc).select('name email phone specialization firstName lastName').lean();
        return d;
    };

    const populated = await Promise.all(list.map(async (doc) => {
        const item = doc.toObject ? doc.toObject() : { ...doc };
        const effHospId = item.hospitalId || req?.hospitalId || req?.user?.hospitalId || null;
        const hospScope = effHospId ? { hospitalId: effHospId } : {};

        // 1. Populate patientId across Master User, Tenant User, and ClinicPatient
        if (item.patientId) {
            const rawP = typeof item.patientId === 'object' && item.patientId._id ? item.patientId._id : item.patientId;
            let p = await UserMaster.findOne({ _id: rawP, ...hospScope }).select('name email phone patientId mrn age gender').lean();
            if (!p && TenantUser) p = await TenantUser.findOne({ _id: rawP, ...hospScope }).select('name email phone patientId mrn age gender').lean();
            if (!p) {
                const cp = await ClinicPatient.findById(rawP).select('name email phone patientUid age gender').lean();
                if (cp) p = { _id: cp._id, name: cp.name, email: cp.email, phone: cp.phone, patientId: cp.patientUid, mrn: cp.patientUid, age: cp.age, gender: cp.gender };
            }
            if (p) {
                item.patientId = p;
            } else if (typeof item.patientId === 'object' && !item.patientId.name) {
                item.patientId = { _id: rawP, name: 'Patient', patientId: '-' };
            }
        }

        // 2. Populate referringDoctorId
        if (item.referringDoctorId) {
            const rawDoc = typeof item.referringDoctorId === 'object' && item.referringDoctorId._id ? item.referringDoctorId._id : item.referringDoctorId;
            const d = await lookupDoctorOrUser(rawDoc, hospScope);
            if (d) item.referringDoctorId = d;
        }

        // 3. Populate referredToDoctorId
        if (item.referredToDoctorId) {
            const rawDoc = typeof item.referredToDoctorId === 'object' && item.referredToDoctorId._id ? item.referredToDoctorId._id : item.referredToDoctorId;
            const d = await lookupDoctorOrUser(rawDoc, hospScope);
            if (d) item.referredToDoctorId = d;
        }

        // 4. Populate appointmentId if present
        if (item.appointmentId) {
            const rawAppt = typeof item.appointmentId === 'object' && item.appointmentId._id ? item.appointmentId._id : item.appointmentId;
            let appt = await AppointmentMaster.findOne({ _id: rawAppt, ...hospScope }).lean();
            if (!appt && TenantAppt) appt = await TenantAppt.findOne({ _id: rawAppt, ...hospScope }).lean();
            if (appt) item.appointmentId = appt;
        }

        // 5. Populate surgeryPlanId if present
        if (item.surgeryPlanId) {
            const rawSp = typeof item.surgeryPlanId === 'object' && item.surgeryPlanId._id ? item.surgeryPlanId._id : item.surgeryPlanId;
            const sp = await SurgeryPlanModel.findOne({ _id: rawSp, ...hospScope }).lean();
            if (sp) item.surgeryPlanId = sp;
        }

        return item;
    }));

    return isArray ? populated : populated[0];
}

// Middleware: verify doctor role
const verifyDoctorAccess = async (req, res, next) => {
    try {
        await verifyToken(req, res, async () => {
            const roleName = (req.user._roleData?.name || String(req.user.role || '')).toLowerCase().replace(/\s+/g, '');
            const allowed = ['doctor', 'clinicdoctor', 'hospitaladmin', 'centraladmin', 'superadmin', 'admin'];
            if (allowed.includes(roleName)) {
                await requireTenant(req, res, next);
            } else {
                res.status(403).json({ success: false, message: 'Doctor access required' });
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal error' });
    }
};

// POST /api/referrals — Create a referral
router.post('/', verifyDoctorAccess, async (req, res) => {
    try {
        const { patientId, appointmentId, referredToDoctorId, reason, notes } = req.body;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const referringDoctorId = req.user._id;

        if (!patientId || !referredToDoctorId || !reason) {
            return res.status(400).json({ success: false, message: 'Patient, referred doctor, and reason are required' });
        }

        const TenantDoctor = req.tenantDb ? getTenantModels(req.tenantDb).Doctor : null;
        const TenantUser = req.tenantDb ? getTenantModels(req.tenantDb).User : null;

        // Resolve referred doctor across DoctorMaster / TenantDoctor / UserMaster / TenantUser
        const referredDoctor =
            (await DoctorMaster.findOne({ userId: referredToDoctorId, hospitalId }).lean()) ||
            (await DoctorMaster.findOne({ _id: referredToDoctorId, hospitalId }).lean()) ||
            (TenantDoctor ? await TenantDoctor.findOne({ $or: [{ userId: referredToDoctorId }, { _id: referredToDoctorId }], hospitalId }).lean() : null) ||
            (await UserMaster.findOne({ _id: referredToDoctorId, hospitalId }).lean()) ||
            (TenantUser ? await TenantUser.findOne({ _id: referredToDoctorId, hospitalId }).lean() : null);

        if (!referredDoctor) {
            return res.status(400).json({ success: false, message: 'Referred doctor not found in this hospital' });
        }

        // Canonicalize referredToDoctorId to the receiving doctor's User._id when linked
        let normalizedReferredToId = referredDoctor.userId || referredDoctor._id;
        if (!referredDoctor.userId && referredDoctor.email) {
            const matchedUser = await UserMaster.findOne({ email: String(referredDoctor.email).toLowerCase().trim(), hospitalId }).select('_id').lean();
            if (matchedUser?._id) normalizedReferredToId = matchedUser._id;
        }

        const myDoctorIds = (await resolveDoctorIdentifiers(req)).map((id) => String(id));
        if (myDoctorIds.includes(String(normalizedReferredToId)) || myDoctorIds.includes(String(referredToDoctorId))) {
            return res.status(400).json({ success: false, message: 'Cannot refer to yourself. Use "Create Surgery Plan" instead.' });
        }

        // Resolve patientId cleanly if an MRN/string was passed instead of ObjectId
        let resolvedPatientId = patientId;
        if (!mongoose.Types.ObjectId.isValid(String(patientId))) {
            const pDoc =
                (await UserMaster.findOne({ $or: [{ patientId: String(patientId) }, { mrn: String(patientId) }], hospitalId }).select('_id').lean()) ||
                (await ClinicPatient.findOne({ patientUid: String(patientId), clinicId: hospitalId }).select('_id').lean());
            if (!pDoc?._id) {
                return res.status(400).json({ success: false, message: 'Patient record not found for referral.' });
            }
            resolvedPatientId = pDoc._id;
        }

        const referral = new (getReferralModel(req))({
            hospitalId,
            patientId: resolvedPatientId,
            appointmentId,
            referringDoctorId,
            referredToDoctorId: normalizedReferredToId,
            reason,
            notes,
            referralDate: new Date(),
            status: 'REFERRED',
            createdBy: req.user._id
        });

        await referral.save();

        const populated = await populateReferralData(referral, req);
        res.json({ success: true, message: 'Referral created successfully', referral: populated });
    } catch (err) {
        console.error('Error creating referral:', err);
        res.status(500).json({ success: false, message: 'Error creating referral' });
    }
});

// GET /api/referrals/my-referrals — Referrals assigned TO the logged-in doctor (+ sent referrals for Surgery Console)
router.get('/my-referrals', verifyDoctorAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const doctorIds = await resolveDoctorIdentifiers(req);
        const ReferralModel = getReferralModel(req);

        const [rawIncoming, rawSent] = await Promise.all([
            ReferralModel.find({
                hospitalId,
                referredToDoctorId: { $in: doctorIds }
            }).sort({ createdAt: -1 }),
            ReferralModel.find({
                hospitalId,
                referringDoctorId: { $in: doctorIds }
            }).sort({ createdAt: -1 })
        ]);

        const [referrals, sentReferrals] = await Promise.all([
            populateReferralData(rawIncoming, req),
            populateReferralData(rawSent, req)
        ]);
        res.json({ success: true, referrals, sentReferrals });
    } catch (err) {
        console.error('Error fetching my referrals:', err);
        res.status(500).json({ success: false, message: 'Error fetching referrals' });
    }
});

// GET /api/referrals/my-sent — Referrals SENT by the logged-in doctor
router.get('/my-sent', verifyDoctorAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const doctorIds = await resolveDoctorIdentifiers(req);

        const rawReferrals = await getReferralModel(req).find({
            hospitalId,
            referringDoctorId: { $in: doctorIds }
        }).sort({ createdAt: -1 });

        const referrals = await populateReferralData(rawReferrals, req);
        res.json({ success: true, referrals });
    } catch (err) {
        console.error('Error fetching sent referrals:', err);
        res.status(500).json({ success: false, message: 'Error fetching sent referrals' });
    }
});

// GET /api/referrals/patient/:patientId — All referrals for a specific patient
router.get('/patient/:patientId', verifyDoctorAccess, async (req, res) => {
    try {
        const { patientId } = req.params;
        const hospitalId = req.hospitalId || req.user.hospitalId;

        const rawReferrals = await getReferralModel(req).find({
            hospitalId,
            patientId
        }).sort({ createdAt: -1 });

        const referrals = await populateReferralData(rawReferrals, req);
        res.json({ success: true, referrals });
    } catch (err) {
        console.error('Error fetching patient referrals:', err);
        res.status(500).json({ success: false, message: 'Error fetching referrals' });
    }
});

// GET /api/referrals/:id — Get single referral detail
router.get('/:id', verifyDoctorAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const hospitalId = req.hospitalId || req.user.hospitalId;

        const rawReferral = await getReferralModel(req).findOne({ _id: id, hospitalId });
        if (!rawReferral) {
            return res.status(404).json({ success: false, message: 'Referral not found' });
        }

        const referral = await populateReferralData(rawReferral, req);
        res.json({ success: true, referral });
    } catch (err) {
        console.error('Error fetching referral:', err);
        res.status(500).json({ success: false, message: 'Error fetching referral' });
    }
});

// PUT /api/referrals/:id/review — Referred doctor reviews the referral
router.put('/:id/review', verifyDoctorAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const { status, reviewNotes } = req.body;
        const hospitalId = req.hospitalId || req.user.hospitalId;

        if (!['ACCEPTED', 'REJECTED', 'NOT_REQUIRED'].includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid review status' });
        }

        const referral = await getReferralModel(req).findOne({ _id: id, hospitalId });
        if (!referral) {
            return res.status(404).json({ success: false, message: 'Referral not found' });
        }

        const doctorIds = (await resolveDoctorIdentifiers(req)).map((d) => String(d));
        const isReferred = doctorIds.includes(String(referral.referredToDoctorId));

        if (!isReferred) {
            return res.status(403).json({ success: false, message: 'Only the referred doctor can review this referral' });
        }

        if (referral.status !== 'REFERRED') {
            return res.status(400).json({ success: false, message: 'Referral has already been reviewed' });
        }

        referral.status = status;
        if (reviewNotes) referral.reviewNotes = reviewNotes;
        await referral.save();

        const populated = await populateReferralData(referral, req);
        res.json({ success: true, message: `Referral ${status.toLowerCase()}`, referral: populated });
    } catch (err) {
        console.error('Error reviewing referral:', err);
        res.status(500).json({ success: false, message: 'Error reviewing referral' });
    }
});

module.exports = router;
