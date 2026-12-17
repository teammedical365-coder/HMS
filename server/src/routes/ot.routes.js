const express = require('express');
const router = express.Router();
const { verifyToken } = require('../middleware/auth.middleware');
const OTRoomMaster = require('../models/otRoom.model');
const SurgeryPlanMaster = require('../models/surgeryPlan.model');
const FacilityChargeMaster = require('../models/facilityCharge.model');
const DoctorMaster = require('../models/doctor.model');
const UserMaster = require('../models/user.model');
const { getTenantModels } = require('../db/tenantModels');
const { requireTenant, isPlatformAdminUser } = require('../middleware/tenantMiddleware');

const getOTRoomModel = (req) => {
    if (req.tenantDb) return getTenantModels(req.tenantDb).OTRoom || OTRoomMaster;
    return OTRoomMaster;
};

const getSurgeryPlanModel = (req) => {
    if (req.tenantDb) return getTenantModels(req.tenantDb).SurgeryPlan || SurgeryPlanMaster;
    return SurgeryPlanMaster;
};

const parseTimeMinutes = (timeStr) => {
    if (!timeStr) return null;
    const match = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
    if (!match) return null;
    let h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const mer = match[3];
    if (mer) {
        if (mer.toUpperCase() === 'PM' && h < 12) h += 12;
        if (mer.toUpperCase() === 'AM' && h === 12) h = 0;
    }
    return h * 60 + m;
};

const VALID_ANESTHESIA_TYPES = [
    'General Anesthesia (GA)',
    'Spinal Anesthesia',
    'Epidural Anesthesia',
    'Local Anesthesia',
    'Regional Anesthesia',
    'Sedation',
    'Other'
];

const VALID_ASA_CLASSES = ['', 'ASA I', 'ASA II', 'ASA III', 'ASA IV', 'ASA V', 'ASA VI'];

const buildHospitalMatchQuery = (hospitalId, isTenantScoped) => {
    if (!hospitalId || isTenantScoped) return {};
    const mongoose = require('mongoose');
    const ors = [{ hospitalId }, { hospitalId: String(hospitalId) }];
    if (mongoose.Types.ObjectId.isValid(hospitalId)) {
        ors.push({ hospitalId: new mongoose.Types.ObjectId(hospitalId) });
    }
    return { $or: ors };
};

// Helper: High-Performance Batch populate surgery plan fields using in-memory Maps
async function populateSurgeryPlans(plans, req) {
    if (!plans) return null;
    const isArray = Array.isArray(plans);
    const list = isArray ? plans : [plans];
    if (list.length === 0) return isArray ? [] : null;

    const OTRoomModel = req?.tenantDb ? (getTenantModels(req.tenantDb).OTRoom || OTRoomMaster) : OTRoomMaster;

    // 1. Collect all unique IDs across all surgery plans
    const patientIds = new Set();
    const doctorAndUserIds = new Set();
    const roomIds = new Set();

    list.forEach(doc => {
        const item = doc.toObject ? doc.toObject() : doc;
        if (item.patientId) {
            const raw = typeof item.patientId === 'object' && item.patientId._id ? item.patientId._id : item.patientId;
            if (raw) patientIds.add(String(raw));
        }
        ['surgeonId', 'doctorId', 'referringDoctorId'].forEach(field => {
            if (item[field]) {
                const raw = typeof item[field] === 'object' && item[field]._id ? item[field]._id : item[field];
                if (raw) doctorAndUserIds.add(String(raw));
            }
        });
        if (Array.isArray(item.assistantSurgeonIds)) {
            item.assistantSurgeonIds.forEach(asId => {
                const raw = typeof asId === 'object' && asId._id ? asId._id : asId;
                if (raw) doctorAndUserIds.add(String(raw));
            });
        }
        if (item.anesthesia?.anesthesiologistId) {
            const rawAn = typeof item.anesthesia.anesthesiologistId === 'object' && item.anesthesia.anesthesiologistId._id
                ? item.anesthesia.anesthesiologistId._id
                : item.anesthesia.anesthesiologistId;
            if (rawAn) doctorAndUserIds.add(String(rawAn));
        }
        if (item.anesthesia?.preAnesthesiaAssessment?.assessedBy) {
            const rawAs = typeof item.anesthesia.preAnesthesiaAssessment.assessedBy === 'object' && item.anesthesia.preAnesthesiaAssessment.assessedBy._id
                ? item.anesthesia.preAnesthesiaAssessment.assessedBy._id
                : item.anesthesia.preAnesthesiaAssessment.assessedBy;
            if (rawAs) doctorAndUserIds.add(String(rawAs));
        }
        if (item.otRoomId) {
            const raw = typeof item.otRoomId === 'object' && item.otRoomId._id ? item.otRoomId._id : item.otRoomId;
            if (raw) roomIds.add(String(raw));
        }
    });

    const allUserIds = Array.from(new Set([...patientIds, ...doctorAndUserIds]));
    const allDoctorIds = Array.from(doctorAndUserIds);
    const allRoomIds = Array.from(roomIds);

    // 2. Fetch all related documents in parallel batch queries
    let tenantPatients = [];
    if (req?.tenantDb && allUserIds.length > 0) {
        try {
            const objectIds = allUserIds.filter(id => id && id.match(/^[0-9a-fA-F]{24}$/)).map(id => new (require('mongoose')).Types.ObjectId(id));
            if (objectIds.length > 0) {
                tenantPatients = await req.tenantDb.collection('patients').find({ _id: { $in: objectIds } }).toArray();
            }
        } catch {}
    }

    const validUserIds = allUserIds.filter(id => id && /^[0-9a-fA-F]{24}$/.test(id));
    const validDoctorIds = allDoctorIds.filter(id => id && /^[0-9a-fA-F]{24}$/.test(id));
    const validRoomIds = allRoomIds.filter(id => id && /^[0-9a-fA-F]{24}$/.test(id));

    const doctorOrConditions = [];
    if (validDoctorIds.length > 0) doctorOrConditions.push({ _id: { $in: validDoctorIds } });
    if (validDoctorIds.length > 0) doctorOrConditions.push({ userId: { $in: validDoctorIds } });

    const [users, doctors, rooms] = await Promise.all([
        validUserIds.length > 0
            ? UserMaster.find({ _id: { $in: validUserIds } }).select('name email phone patientId mrn age gender dob specialization firstName lastName').lean()
            : [],
        doctorOrConditions.length > 0
            ? DoctorMaster.find({ $or: doctorOrConditions }).select('name email phone specialization firstName lastName userId').lean()
            : [],
        validRoomIds.length > 0
            ? OTRoomModel.find({ _id: { $in: validRoomIds } }).select('name roomNumber roomType department location equipment isActive status').lean()
            : []
    ]);

    // 3. Build instant Map lookups
    const userMap = new Map();
    users.forEach(u => userMap.set(String(u._id), u));
    tenantPatients.forEach(tp => {
        if (!userMap.has(String(tp._id))) {
            userMap.set(String(tp._id), {
                _id: tp._id,
                name: tp.name || `${tp.firstName || ''} ${tp.lastName || ''}`.trim() || 'Patient',
                phone: tp.phone || tp.mobile || '',
                patientId: tp.patientId || tp.patientUid || tp.mrn || '-',
                mrn: tp.mrn || tp.patientId || '-',
                age: tp.age || '',
                gender: tp.gender || ''
            });
        }
    });

    const doctorMap = new Map();
    doctors.forEach(d => {
        doctorMap.set(String(d._id), d);
        if (d.userId) doctorMap.set(String(d.userId), d);
    });

    const roomMap = new Map();
    rooms.forEach(r => roomMap.set(String(r._id), r));

    // 4. In-memory O(1) resolution
    const resolveDoctor = (rawId) => {
        if (!rawId) return null;
        const idStr = String(rawId);
        return userMap.get(idStr) || doctorMap.get(idStr) || { _id: rawId, name: 'Doctor' };
    };

    const populated = list.map(doc => {
        const item = doc.toObject ? doc.toObject() : { ...doc };

        // 1. Populate patientId
        if (item.patientId) {
            const rawP = typeof item.patientId === 'object' && item.patientId._id ? item.patientId._id : item.patientId;
            const p = userMap.get(String(rawP));
            if (p) {
                item.patientId = p;
            } else if (typeof item.patientId === 'object' && !item.patientId.name) {
                item.patientId = { _id: rawP, name: 'Patient', patientId: '-' };
            }
        }

        // 2. Populate surgeonId
        if (item.surgeonId) {
            const raw = typeof item.surgeonId === 'object' && item.surgeonId._id ? item.surgeonId._id : item.surgeonId;
            const d = resolveDoctor(raw);
            if (d) item.surgeonId = d;
        }

        // 3. Populate doctorId
        if (item.doctorId) {
            const raw = typeof item.doctorId === 'object' && item.doctorId._id ? item.doctorId._id : item.doctorId;
            const d = resolveDoctor(raw);
            if (d) item.doctorId = d;
        }

        // 4. Populate referringDoctorId
        if (item.referringDoctorId) {
            const raw = typeof item.referringDoctorId === 'object' && item.referringDoctorId._id ? item.referringDoctorId._id : item.referringDoctorId;
            const d = resolveDoctor(raw);
            if (d) item.referringDoctorId = d;
        }

        // 5. Populate assistantSurgeonIds
        if (Array.isArray(item.assistantSurgeonIds)) {
            item.assistantSurgeonIds = item.assistantSurgeonIds.map(asId => {
                const raw = typeof asId === 'object' && asId._id ? asId._id : asId;
                return resolveDoctor(raw) || { _id: raw, name: 'Doctor' };
            });
        }

        // 6. Populate otRoomId
        if (item.otRoomId) {
            const raw = typeof item.otRoomId === 'object' && item.otRoomId._id ? item.otRoomId._id : item.otRoomId;
            const r = roomMap.get(String(raw));
            if (r) item.otRoomId = r;
        }

        // 7. Populate anesthesia references
        if (item.anesthesia) {
            const an = { ...item.anesthesia };
            if (an.anesthesiologistId) {
                const rawAn = typeof an.anesthesiologistId === 'object' && an.anesthesiologistId._id ? an.anesthesiologistId._id : an.anesthesiologistId;
                const resolvedAn = resolveDoctor(rawAn);
                if (resolvedAn) {
                    an.anesthesiologist = resolvedAn;
                    if (!an.anesthesiologistName && resolvedAn.name && resolvedAn.name !== 'Doctor') {
                        an.anesthesiologistName = resolvedAn.name;
                    }
                }
            }
            if (an.preAnesthesiaAssessment?.assessedBy) {
                const rawAs = typeof an.preAnesthesiaAssessment.assessedBy === 'object' && an.preAnesthesiaAssessment.assessedBy._id
                    ? an.preAnesthesiaAssessment.assessedBy._id
                    : an.preAnesthesiaAssessment.assessedBy;
                const resolvedAs = resolveDoctor(rawAs);
                an.preAnesthesiaAssessment = {
                    ...an.preAnesthesiaAssessment,
                    assessedByUser: resolvedAs || null,
                    assessedByName: an.preAnesthesiaAssessment.assessedByName || (resolvedAs?.name && resolvedAs.name !== 'Doctor' ? resolvedAs.name : '')
                };
            }
            item.anesthesia = an;
        }

        return item;
    });

    return isArray ? populated : populated[0];
}

// Middleware for Admin / OT access
const verifyAdminAccess = async (req, res, next) => {
    try {
        await verifyToken(req, res, async () => {
            const roleName = (req.user._roleData?.name || String(req.user.role || '')).toLowerCase().replace(/\s+/g, '');
            const perms = req.user._roleData?.permissions || [];
            const allowed = [
                'hospitaladmin', 'centraladmin', 'superadmin', 'admin',
                'otmanager', 'otstaff', 'nurse', 'staffnurse', 'headnurse',
                'doctor', 'clinicdoctor', 'clinic doctor', 'surgeon', 'consultant',
                'doctorassistant', 'assistant', 'physician', 'clinicalassistant'
            ];
            if (allowed.includes(roleName) || perms.includes('ot_manage') || perms.includes('doctor_access') || perms.includes('*')) {
                if (isPlatformAdminUser(req.user)) {
                    await require('../middleware/tenantMiddleware').resolveTenant(req, res, next);
                } else {
                    await requireTenant(req, res, next);
                }
            } else {
                res.status(403).json({ success: false, message: 'Admin / OT access required for OT Dashboard' });
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal error' });
    }
};

// Middleware for Doctor or Admin access
const verifyDoctorOrAdminAccess = async (req, res, next) => {
    try {
        await verifyToken(req, res, async () => {
            const roleName = (req.user._roleData?.name || String(req.user.role || '')).toLowerCase().replace(/\s+/g, '');
            const perms = req.user._roleData?.permissions || [];
            const allowed = [
                'hospitaladmin', 'centraladmin', 'superadmin', 'admin',
                'otmanager', 'otstaff', 'nurse', 'staffnurse', 'headnurse',
                'doctor', 'clinicdoctor', 'clinic doctor', 'surgeon', 'consultant',
                'doctorassistant', 'assistant', 'physician', 'clinicalassistant'
            ];
            if (allowed.includes(roleName) || perms.includes('ot_manage') || perms.includes('doctor_access') || perms.includes('*')) {
                if (isPlatformAdminUser(req.user)) {
                    await require('../middleware/tenantMiddleware').resolveTenant(req, res, next);
                } else {
                    await requireTenant(req, res, next);
                }
            } else {
                res.status(403).json({ success: false, message: 'Access denied' });
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal error' });
    }
};

// GET /api/ot/dashboard-stats
router.get('/dashboard-stats', verifyAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);

        const roomQuery = (hospitalId && !req.tenantDb) ? {
            $or: [
                { hospitalId },
                { hospitalId: hospitalId.toString() },
                ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
            ]
        } : {};

        let allRooms = await OTRoom.find(roomQuery).lean();
        if (allRooms.length === 0 && req.tenantDb) {
            allRooms = await OTRoomMaster.find(roomQuery).lean();
        }
        
        // Find today's date bounds
        const now = new Date();
        const startOfToday = new Date(now);
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date(now);
        endOfToday.setHours(23, 59, 59, 999);

        // Active surgery statuses for today
        const activeStatuses = ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT', 'SURGERY_COMPLETED', 'POST_OP'];

        const planBaseQuery = (hospitalId && !req.tenantDb) ? {
            $or: [
                { hospitalId },
                { hospitalId: hospitalId.toString() },
                ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
            ]
        } : {};

        // 1. Counts
        let [todaySurgeries, upcomingSurgeries, plannedPatients, preOpPatients, postOpPatients, inOtSurgeries] = await Promise.all([
            SurgeryPlan.countDocuments({
                ...planBaseQuery,
                status: { $in: activeStatuses },
                surgeryDate: { $gte: startOfToday, $lte: endOfToday }
            }),
            SurgeryPlan.countDocuments({ 
                ...planBaseQuery,
                status: { $in: ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT'] },
                surgeryDate: { $gt: endOfToday }
            }),
            SurgeryPlan.countDocuments({ ...planBaseQuery, status: 'PLANNED' }),
            SurgeryPlan.countDocuments({ ...planBaseQuery, status: 'PRE_OP' }),
            SurgeryPlan.countDocuments({ ...planBaseQuery, status: 'POST_OP' }),
            SurgeryPlan.find({ ...planBaseQuery, status: 'IN_OT' }).lean()
        ]);

        // Fallback if tenant has 0 planned patients
        if (plannedPatients === 0 && req.tenantDb) {
            const masterPlanned = await SurgeryPlanMaster.countDocuments({ ...planBaseQuery, status: 'PLANNED' });
            if (masterPlanned > 0) plannedPatients = masterPlanned;
        }

        const inOtRoomIds = new Set(
            inOtSurgeries
                .filter(s => s.otRoomId)
                .map(s => s.otRoomId.toString())
        );

        const occupiedRooms = allRooms.filter(r => 
            r.status === 'Occupied' || inOtRoomIds.has(r._id.toString())
        ).length;

        const availableRooms = allRooms.filter(r => 
            r.status !== 'Maintenance' && r.status !== 'Occupied' && !inOtRoomIds.has(r._id.toString())
        ).length;

        res.json({
            success: true,
            stats: {
                todaySurgeries,
                upcomingSurgeries,
                availableRooms,
                occupiedRooms,
                preOpPatients,
                postOpPatients,
                plannedPatients
            }
        });
    } catch (err) {
        console.error('OT dashboard stats error:', err);
        res.status(500).json({ success: false, message: 'Error fetching OT dashboard stats' });
    }
});


// Middleware strictly for configuring OT Rooms (Hospital Admin / OT Manager / Central Admin)
const verifyRoomManageAccess = async (req, res, next) => {
    try {
        await verifyToken(req, res, async () => {
            const roleName = (req.user._roleData?.name || String(req.user.role || '')).toLowerCase().replace(/\s+/g, '');
            const perms = req.user._roleData?.permissions || [];
            const allowed = ['hospitaladmin', 'centraladmin', 'superadmin', 'admin'];
            if (allowed.includes(roleName) || perms.includes('*')) {
                if (isPlatformAdminUser(req.user)) {
                    await require('../middleware/tenantMiddleware').resolveTenant(req, res, next);
                } else {
                    await requireTenant(req, res, next);
                }
            } else {
                res.status(403).json({ success: false, message: 'Only Hospital Admin can add or configure OT Rooms' });
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal error' });
    }
};

// GET /api/ot/anesthesiologists — Eligible anesthesiology doctors/staff for the current hospital
router.get('/anesthesiologists', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const roleName = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(roleName);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const anesthRegex = /anesth|anaesth/i;
        const hospFilter = hospitalId ? buildHospitalMatchQuery(hospitalId, false) : {};
        const RoleMaster = require('../models/role.model');
        const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : {};
        const TenantDoctor = tenantModels.Doctor || null;
        const TenantUser = tenantModels.User || null;

        const matchingRoles = await RoleMaster.find({ name: anesthRegex }).select('_id').lean().catch(() => []);
        const anesthRoleIds = matchingRoles.map(r => r._id);

        const docQuery = {
            ...hospFilter,
            status: { $ne: 'Inactive' },
            $or: [
                { specialty: anesthRegex },
                { specialization: anesthRegex },
                { departments: anesthRegex }
            ]
        };

        const userOrs = [
            { specialization: anesthRegex },
            { specialty: anesthRegex },
            { role: anesthRegex },
            { departments: anesthRegex }
        ];
        if (anesthRoleIds.length > 0) {
            userOrs.push({ role: { $in: anesthRoleIds } });
        }
        const userQuery = {
            ...hospFilter,
            isActive: { $ne: false },
            $or: userOrs
        };

        const [masterDocs, masterUsers, tenantDocs, tenantUsers] = await Promise.all([
            DoctorMaster.find(docQuery).select('name email phone specialty departments userId hospitalId status').lean(),
            UserMaster.find(userQuery).select('name firstName lastName email phone specialization role departments hospitalId isActive').lean(),
            TenantDoctor ? TenantDoctor.find({
                status: { $ne: 'Inactive' },
                $or: [{ specialty: anesthRegex }, { specialization: anesthRegex }, { departments: anesthRegex }]
            }).select('name email phone specialty departments userId hospitalId status').lean().catch(() => []) : [],
            TenantUser ? TenantUser.find({
                isActive: { $ne: false },
                $or: userOrs
            }).select('name firstName lastName email phone specialization role departments hospitalId isActive').lean().catch(() => []) : []
        ]);

        const docProfiles = [...tenantDocs, ...masterDocs];
        const staffUsers = [...tenantUsers, ...masterUsers];

        const byId = new Map();
        docProfiles.forEach(d => {
            const canonicalId = String(d.userId || d._id);
            byId.set(canonicalId, {
                _id: canonicalId,
                doctorProfileId: String(d._id),
                name: d.name || 'Anesthesiologist',
                specialization: d.specialty || (Array.isArray(d.departments) ? d.departments[0] : '') || 'Anesthesiology',
                role: 'Anesthesiologist'
            });
        });

        staffUsers.forEach(u => {
            const uid = String(u._id);
            const fullName = u.name || `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'Anesthesiologist';
            if (!byId.has(uid)) {
                byId.set(uid, {
                    _id: uid,
                    doctorProfileId: null,
                    name: fullName,
                    specialization: u.specialization || (Array.isArray(u.departments) ? u.departments[0] : '') || 'Anesthesiology',
                    role: u.role || 'Anesthesiologist'
                });
            }
        });

        const anesthesiologists = Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
        res.json({ success: true, anesthesiologists });
    } catch (err) {
        console.error('Error fetching anesthesiologists:', err);
        res.status(500).json({ success: false, message: 'Error fetching anesthesiologists' });
    }
});

// GET /api/ot/rooms — Configured OT Rooms (never IPD Beds), with optional date/time slot availability evaluation
router.get('/rooms', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const roleName = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(roleName);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);
        const { includeInactive, date, startTime, endTime, durationMinutes, excludePlanId } = req.query;

        const roomQuery = buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb));
        if (includeInactive !== 'true') {
            roomQuery.isActive = { $ne: false };
        }

        let rooms = await OTRoom.find(roomQuery).sort({ name: 1 }).lean();
        if (rooms.length === 0 && req.tenantDb && OTRoom !== OTRoomMaster) {
            const masterQuery = buildHospitalMatchQuery(hospitalId, false);
            if (includeInactive !== 'true') masterQuery.isActive = { $ne: false };
            rooms = await OTRoomMaster.find(masterQuery).sort({ name: 1 }).lean();
        }

        const reqStartM = parseTimeMinutes(startTime);
        let reqEndM = parseTimeMinutes(endTime);
        if (reqStartM !== null && reqEndM === null && durationMinutes) {
            const dur = parseInt(durationMinutes, 10);
            if (!isNaN(dur) && dur > 0) reqEndM = reqStartM + dur;
        }

        let dateSurgeries = [];
        if (date) {
            const dStart = new Date(date);
            dStart.setHours(0, 0, 0, 0);
            const dEnd = new Date(date);
            dEnd.setHours(23, 59, 59, 999);

            const activeBookingStatuses = ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT'];
            const sQuery = {
                ...buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)),
                status: { $in: activeBookingStatuses },
                surgeryDate: { $gte: dStart, $lte: dEnd }
            };
            if (excludePlanId && require('mongoose').Types.ObjectId.isValid(excludePlanId)) {
                sQuery._id = { $ne: new (require('mongoose')).Types.ObjectId(excludePlanId) };
            }
            dateSurgeries = await SurgeryPlan.find(sQuery).select('planId surgery startTime endTime status otRoomId').lean();
            if (dateSurgeries.length === 0 && req.tenantDb && SurgeryPlan !== SurgeryPlanMaster) {
                const mQuery = {
                    ...buildHospitalMatchQuery(hospitalId, false),
                    status: { $in: activeBookingStatuses },
                    surgeryDate: { $gte: dStart, $lte: dEnd }
                };
                if (excludePlanId && require('mongoose').Types.ObjectId.isValid(excludePlanId)) {
                    mQuery._id = { $ne: new (require('mongoose')).Types.ObjectId(excludePlanId) };
                }
                dateSurgeries = await SurgeryPlanMaster.find(mQuery).select('planId surgery startTime endTime status otRoomId').lean();
            }
        }

        const enrichedRooms = rooms.map(room => {
            const rIdStr = String(room._id);
            const isInactive = room.isActive === false;
            const isMaintenance = room.status === 'Maintenance' || room.status === 'MAINTENANCE';
            const isUnavailable = room.status === 'Unavailable' || room.status === 'UNAVAILABLE';

            if (isInactive) return { ...room, slotAvailable: false, slotStatus: 'Inactive', conflictingSurgery: null };
            if (isMaintenance) return { ...room, slotAvailable: false, slotStatus: 'Maintenance', conflictingSurgery: null };
            if (isUnavailable) return { ...room, slotAvailable: false, slotStatus: 'Unavailable', conflictingSurgery: null };

            if (date && reqStartM !== null && reqEndM !== null && reqEndM > reqStartM) {
                const roomBookings = dateSurgeries.filter(s => s.otRoomId && String(s.otRoomId) === rIdStr);
                const conflict = roomBookings.find(s => {
                    const exStart = parseTimeMinutes(s.startTime);
                    const exEnd = parseTimeMinutes(s.endTime);
                    if (exStart === null || exEnd === null) return false;
                    return reqStartM < exEnd && reqEndM > exStart;
                });

                if (conflict) {
                    return {
                        ...room,
                        slotAvailable: false,
                        slotStatus: conflict.status === 'IN_OT' ? 'In OT' : 'Booked',
                        conflictingSurgery: {
                            _id: conflict._id,
                            planId: conflict.planId || '',
                            surgery: conflict.surgery,
                            startTime: conflict.startTime,
                            endTime: conflict.endTime,
                            status: conflict.status
                        }
                    };
                }
            }

            return { ...room, slotAvailable: true, slotStatus: 'Available', conflictingSurgery: null };
        });

        res.json({ success: true, rooms: enrichedRooms });
    } catch (err) {
        console.error('Error fetching OT rooms:', err);
        res.status(500).json({ success: false, message: 'Error fetching OT rooms' });
    }
});

// GET /api/ot/room-status — Live OT Room Board
router.get('/room-status', verifyAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);
        const { date } = req.query;

        const targetDate = date ? new Date(date) : new Date();
        const startOfToday = new Date(targetDate);
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date(targetDate);
        endOfToday.setHours(23, 59, 59, 999);

        const roomQuery = buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb));
        let allRooms = await OTRoom.find(roomQuery).sort({ name: 1 }).lean();
        if (allRooms.length === 0 && req.tenantDb && OTRoom !== OTRoomMaster) {
            allRooms = await OTRoomMaster.find(buildHospitalMatchQuery(hospitalId, false)).sort({ name: 1 }).lean();
        }

        const planQuery = {
            ...buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)),
            status: { $ne: 'CANCELLED' },
            surgeryDate: { $gte: startOfToday, $lte: endOfToday }
        };

        let rawTodaySurgeries = await SurgeryPlan.find(planQuery).sort({ startTime: 1, createdAt: 1 }).lean();
        if (rawTodaySurgeries.length === 0 && req.tenantDb && SurgeryPlan !== SurgeryPlanMaster) {
            rawTodaySurgeries = await SurgeryPlanMaster.find({
                ...buildHospitalMatchQuery(hospitalId, false),
                status: { $ne: 'CANCELLED' },
                surgeryDate: { $gte: startOfToday, $lte: endOfToday }
            }).sort({ startTime: 1, createdAt: 1 }).lean();
        }

        const todaySurgeries = (await populateSurgeryPlans(rawTodaySurgeries, req)) || [];

        const now = new Date();
        const isViewingToday = startOfToday.toDateString() === now.toDateString();
        const currentTimeVal = now.getHours() * 60 + now.getMinutes();

        const formatElapsed = (actualStart) => {
            if (!actualStart) return null;
            const diffMins = Math.max(0, Math.floor((now - new Date(actualStart)) / 60000));
            const hrs = Math.floor(diffMins / 60);
            return hrs > 0 ? `${hrs}h ${diffMins % 60}m` : `${diffMins}m`;
        };

        const formatCardSurgery = (s) => s ? ({
            _id: s._id,
            procedure: s.surgery,
            patientName: s.patientId?.name || 'Patient',
            surgeon: s.surgeonId?.name || 'Surgeon',
            anesthesiologist: s.anesthesia?.anesthesiologistName || s.anesthesia?.anesthesiologist?.name || '',
            anesthesiaType: s.anesthesia?.anesthesiaType || '',
            startTime: s.startTime || '',
            endTime: s.endTime || '',
            time: s.startTime ? `${s.startTime}${s.endTime ? ' - ' + s.endTime : ''}` : '--:--',
            elapsedTime: s.status === 'IN_OT' ? formatElapsed(s.actualStartTime) : null,
            rawSurgery: s
        }) : null;

        const roomCards = allRooms.map(room => {
            const baseMeta = {
                _id: room._id,
                name: room.name,
                roomNumber: room.roomNumber || '',
                roomType: room.roomType || 'General OT',
                department: room.department || 'General Surgery',
                location: room.location || '',
                equipment: Array.isArray(room.equipment) ? room.equipment : [],
                isActive: room.isActive !== false,
                rawStatus: room.status || 'Available',
                notes: room.notes || ''
            };

            const roomSurgeries = todaySurgeries.filter(s =>
                s.otRoomId && String(s.otRoomId._id || s.otRoomId) === String(room._id)
            );

            if (room.isActive === false) {
                return { ...baseMeta, status: 'INACTIVE', currentSurgery: null, nextSurgery: null };
            }
            if (room.status === 'Maintenance' || room.status === 'Unavailable') {
                return { ...baseMeta, status: room.status.toUpperCase(), currentSurgery: null, nextSurgery: null };
            }

            const currentInOt = roomSurgeries.find(s => s.status === 'IN_OT');
            if (currentInOt) {
                const nextSur = roomSurgeries.find(s =>
                    String(s._id) !== String(currentInOt._id) &&
                    !['IN_OT', 'SURGERY_COMPLETED', 'POST_OP', 'COMPLETED', 'CANCELLED'].includes(s.status)
                );
                return {
                    ...baseMeta,
                    status: 'IN_OT',
                    currentSurgery: formatCardSurgery(currentInOt),
                    nextSurgery: formatCardSurgery(nextSur)
                };
            }

            const waitingSurgeries = roomSurgeries.filter(s =>
                ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT'].includes(s.status)
            );

            const delayedSurgery = isViewingToday ? waitingSurgeries.find(s => {
                const sTime = parseTimeMinutes(s.startTime);
                return sTime !== null && currentTimeVal > sTime;
            }) : null;

            if (delayedSurgery) {
                const nextSur = waitingSurgeries.find(s => String(s._id) !== String(delayedSurgery._id));
                return {
                    ...baseMeta,
                    status: 'DELAYED',
                    currentSurgery: formatCardSurgery(delayedSurgery),
                    nextSurgery: formatCardSurgery(nextSur)
                };
            }

            const upcomingSurgery = waitingSurgeries[0];
            if (upcomingSurgery) {
                return {
                    ...baseMeta,
                    status: 'SCHEDULED',
                    currentSurgery: null,
                    nextSurgery: formatCardSurgery(upcomingSurgery)
                };
            }

            return { ...baseMeta, status: 'AVAILABLE', currentSurgery: null, nextSurgery: null };
        });

        const activeRoomCards = roomCards.filter(r => r.isActive !== false);
        const summary = {
            total: activeRoomCards.length,
            available: activeRoomCards.filter(r => r.status === 'AVAILABLE').length,
            scheduled: activeRoomCards.filter(r => r.status === 'SCHEDULED').length,
            inOt: activeRoomCards.filter(r => r.status === 'IN_OT').length,
            delayed: activeRoomCards.filter(r => r.status === 'DELAYED').length,
            maintenance: roomCards.filter(r => ['MAINTENANCE', 'UNAVAILABLE', 'INACTIVE'].includes(r.status)).length
        };

        res.json({ success: true, summary, rooms: roomCards });
    } catch (err) {
        console.error('Error fetching OT room status:', err);
        res.status(500).json({ success: false, message: 'Error fetching OT room status' });
    }
});

// GET /api/ot/workflow-alerts — Patient Workflow Pipeline & Attention Required Alerts
router.get('/workflow-alerts', verifyAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const SurgeryPlan = getSurgeryPlanModel(req);
        const { date } = req.query;

        const targetDate = date ? new Date(date) : new Date();
        const startOfToday = new Date(targetDate);
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date(targetDate);
        endOfToday.setHours(23, 59, 59, 999);

        // Fetch all today's surgeries
        const rawTodaySurgeries = await SurgeryPlan.find({
            hospitalId,
            surgeryDate: { $gte: startOfToday, $lte: endOfToday }
        })
        .sort({ startTime: 1, createdAt: 1 })
        .lean();

        const allTodaySurgeries = await populateSurgeryPlans(rawTodaySurgeries, req);

        // 1. Compute Workflow Summary Counts for active non-cancelled surgeries
        const activeSurgeries = allTodaySurgeries.filter(s => s.status !== 'CANCELLED');

        const workflowSummary = {
            total: activeSurgeries.length,
            scheduled: activeSurgeries.filter(s => s.status === 'SCHEDULED').length,
            admitted: activeSurgeries.filter(s => s.status === 'ADMITTED').length,
            preOp: activeSurgeries.filter(s => s.status === 'PRE_OP').length,
            readyForOt: activeSurgeries.filter(s => s.status === 'READY_FOR_OT').length,
            inOt: activeSurgeries.filter(s => s.status === 'IN_OT').length,
            completed: activeSurgeries.filter(s => s.status === 'SURGERY_COMPLETED' || s.status === 'COMPLETED').length,
            postOp: activeSurgeries.filter(s => s.status === 'POST_OP').length
        };

        // 2. Helper for time in minutes
        const parseTimeMinutes = (timeStr) => {
            if (!timeStr) return null;
            const match = String(timeStr).match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
            if (!match) return null;
            let h = parseInt(match[1], 10);
            const m = parseInt(match[2], 10);
            const mer = match[3];
            if (mer) {
                if (mer.toUpperCase() === 'PM' && h < 12) h += 12;
                if (mer.toUpperCase() === 'AM' && h === 12) h = 0;
            }
            return h * 60 + m;
        };

        const now = new Date();
        const currentTimeVal = now.getHours() * 60 + now.getMinutes();

        // 3. Compute Attention Required Alerts
        const alerts = [];

        // Check for Room Overlap Conflicts (Critical)
        const roomBookings = {};
        activeSurgeries.forEach(s => {
            if (s.otRoomId && s.startTime && s.endTime) {
                const rId = String(s.otRoomId._id || s.otRoomId);
                const startM = parseTimeMinutes(s.startTime);
                const endM = parseTimeMinutes(s.endTime);
                if (startM !== null && endM !== null) {
                    if (!roomBookings[rId]) roomBookings[rId] = [];
                    roomBookings[rId].push({ surgery: s, startM, endM });
                }
            }
        });

        Object.entries(roomBookings).forEach(([rId, bookings]) => {
            for (let i = 0; i < bookings.length; i++) {
                for (let j = i + 1; j < bookings.length; j++) {
                    const b1 = bookings[i];
                    const b2 = bookings[j];
                    if (b1.startM < b2.endM && b2.startM < b1.endM) {
                        alerts.push({
                            id: `conflict-room-${b1.surgery._id}-${b2.surgery._id}`,
                            type: 'OT_CONFLICT',
                            severity: 'CRITICAL',
                            priorityOrder: 1,
                            title: `OT Scheduling Conflict in ${b1.surgery.otRoomId?.name || 'OT Room'}`,
                            message: `Overlapping surgeries: "${b1.surgery.surgery}" (${b1.surgery.startTime}-${b1.surgery.endTime}) and "${b2.surgery.surgery}" (${b2.surgery.startTime}-${b2.surgery.endTime}).`,
                            surgeryId: b1.surgery._id,
                            surgeryData: b1.surgery
                        });
                    }
                }
            }
        });

        // Check for Surgeon Overlap Conflicts (Critical)
        const surgeonBookings = {};
        activeSurgeries.forEach(s => {
            if (s.surgeonId && s.startTime && s.endTime) {
                const sId = String(s.surgeonId._id || s.surgeonId);
                const startM = parseTimeMinutes(s.startTime);
                const endM = parseTimeMinutes(s.endTime);
                if (startM !== null && endM !== null) {
                    if (!surgeonBookings[sId]) surgeonBookings[sId] = [];
                    surgeonBookings[sId].push({ surgery: s, startM, endM });
                }
            }
        });

        Object.entries(surgeonBookings).forEach(([sId, bookings]) => {
            for (let i = 0; i < bookings.length; i++) {
                for (let j = i + 1; j < bookings.length; j++) {
                    const b1 = bookings[i];
                    const b2 = bookings[j];
                    if (b1.startM < b2.endM && b2.startM < b1.endM) {
                        const surgeonName = b1.surgery.surgeonId?.name || 'Surgeon';
                        alerts.push({
                            id: `conflict-surgeon-${b1.surgery._id}-${b2.surgery._id}`,
                            type: 'SURGEON_CONFLICT',
                            severity: 'CRITICAL',
                            priorityOrder: 1,
                            title: `Surgeon Conflict for Dr. ${surgeonName.replace(/^Dr\.?\s*/i, '')}`,
                            message: `Overlapping schedule across surgeries: "${b1.surgery.surgery}" and "${b2.surgery.surgery}".`,
                            surgeryId: b1.surgery._id,
                            surgeryData: b1.surgery
                        });
                    }
                }
            }
        });

        // Check per-surgery alerts
        activeSurgeries.forEach(s => {
            const startM = parseTimeMinutes(s.startTime);
            const patientName = s.patientId?.name || 'Patient';
            const roomName = s.otRoomId?.name || 'Not Assigned';

            // 1. Surgery Delayed (Critical)
            if (startM !== null && currentTimeVal > startM && ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT'].includes(s.status)) {
                alerts.push({
                    id: `delayed-${s._id}`,
                    type: 'DELAYED',
                    severity: 'CRITICAL',
                    priorityOrder: 2,
                    title: `Surgery Delayed — ${s.surgery}`,
                    message: `${patientName} was scheduled at ${s.startTime || '--:--'} in ${roomName}. Current status is still ${s.status}.`,
                    surgeryId: s._id,
                    surgeryData: s
                });
            }

            // 2. Admission Required / Missing (Action Required)
            if (s.admissionRequired && s.status === 'SCHEDULED') {
                alerts.push({
                    id: `admission-missing-${s._id}`,
                    type: 'ADMISSION_REQUIRED',
                    severity: 'ACTION_REQUIRED',
                    priorityOrder: 3,
                    title: `Admission Required — ${patientName}`,
                    message: `Surgery "${s.surgery}" scheduled at ${s.startTime || '--:--'} requires inpatient admission before proceeding to Pre-Op.`,
                    surgeryId: s._id,
                    surgeryData: s
                });
            }

            // 3. Patient Not Ready (Approaching < 30 mins or scheduled time, but not ready)
            if (startM !== null && ['ADMITTED', 'PRE_OP'].includes(s.status)) {
                if (startM - currentTimeVal <= 30) {
                    alerts.push({
                        id: `patient-not-ready-${s._id}`,
                        type: 'PATIENT_NOT_READY',
                        severity: 'ACTION_REQUIRED',
                        priorityOrder: 4,
                        title: `Patient Not Ready — ${patientName}`,
                        message: `Surgery "${s.surgery}" at ${s.startTime || '--:--'} is in ${s.status}. Needs to be marked "Ready for OT".`,
                        surgeryId: s._id,
                        surgeryData: s
                    });
                }
            }

            // 4. Missing OT Room (Informational)
            if (!s.otRoomId) {
                alerts.push({
                    id: `missing-room-${s._id}`,
                    type: 'MISSING_ROOM',
                    severity: 'INFO',
                    priorityOrder: 5,
                    title: `OT Room Not Assigned — ${s.surgery}`,
                    message: `Surgery for ${patientName} scheduled at ${s.startTime || '--:--'} has no OT Room allocated.`,
                    surgeryId: s._id,
                    surgeryData: s
                });
            }
        });

        // Sort alerts by priorityOrder (Critical first, then Action Required, then Info)
        alerts.sort((a, b) => a.priorityOrder - b.priorityOrder);

        res.json({
            success: true,
            workflowSummary,
            patients: allTodaySurgeries,
            alerts
        });
    } catch (err) {
        console.error('Error fetching OT workflow alerts:', err);
        res.status(500).json({ success: false, message: 'Error fetching OT workflow alerts' });
    }
});

// POST /api/ot/rooms — Configure a new OT Room (Hospital Admin / OT Manager)
router.post('/rooms', verifyRoomManageAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        if (!hospitalId) return res.status(403).json({ success: false, message: 'Hospital context required' });

        const { name, roomNumber, roomType, department, location, equipment, isActive, status, notes } = req.body;
        const cleanName = String(name || '').trim();
        if (!cleanName) return res.status(400).json({ success: false, message: 'OT Room Name is required' });

        const OTRoom = getOTRoomModel(req);
        const existing = await OTRoom.findOne({
            ...buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)),
            name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
        });
        if (existing) {
            return res.status(400).json({ success: false, message: 'An OT Room with this name already exists in this hospital' });
        }

        const cleanEquipment = Array.isArray(equipment)
            ? equipment.map(e => String(e).trim()).filter(Boolean)
            : String(equipment || '').split(',').map(e => e.trim()).filter(Boolean);

        const validStatuses = ['Available', 'Scheduled', 'Occupied', 'In OT', 'Maintenance', 'Unavailable'];
        const roomData = {
            hospitalId,
            name: cleanName,
            roomNumber: String(roomNumber || '').trim(),
            roomType: String(roomType || 'General OT').trim(),
            department: String(department || 'General Surgery').trim(),
            location: String(location || '').trim(),
            equipment: cleanEquipment,
            isActive: isActive !== undefined ? Boolean(isActive) : true,
            status: validStatuses.includes(status) ? status : 'Available',
            notes: String(notes || '').trim()
        };

        const room = new OTRoom(roomData);
        await room.save();

        if (req.tenantDb && OTRoom !== OTRoomMaster) {
            await OTRoomMaster.findOneAndUpdate({ _id: room._id }, { $set: room.toObject() }, { upsert: true }).catch(() => {});
        }

        const io = req.app.get('io');
        if (io) io.to(`hospital_${hospitalId}`).emit('ot_update', { type: 'room_created', roomId: room._id });

        res.status(201).json({ success: true, message: 'OT Room configured successfully', room });
    } catch (err) {
        console.error('Error creating OT room:', err);
        res.status(500).json({ success: false, message: err.message || 'Error creating OT room' });
    }
});

// PUT /api/ot/rooms/:id — Update OT Room configuration
router.put('/rooms/:id', verifyRoomManageAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const roleName = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(roleName);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);

        const findQuery = { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb))) };
        let room = await OTRoom.findOne(findQuery);
        if (!room && req.tenantDb && OTRoom !== OTRoomMaster) {
            room = await OTRoomMaster.findOne({ _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false)) });
        }
        if (!room) return res.status(404).json({ success: false, message: 'OT Room not found' });

        const { name, roomNumber, roomType, department, location, equipment, isActive, status, notes } = req.body;

        if (isActive === false || status === 'Maintenance' || status === 'Unavailable') {
            const activeInOt = await SurgeryPlan.findOne({ otRoomId: room._id, status: 'IN_OT' }).lean();
            if (activeInOt) {
                return res.status(400).json({
                    success: false,
                    message: 'Cannot deactivate or place OT Room under maintenance while an active surgery is IN OT.'
                });
            }
        }

        if (name !== undefined) {
            const cleanName = String(name).trim();
            if (!cleanName) return res.status(400).json({ success: false, message: 'OT Room Name cannot be empty' });
            const dup = await OTRoom.findOne({
                _id: { $ne: room._id },
                ...buildHospitalMatchQuery(room.hospitalId, Boolean(req.tenantDb)),
                name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
            });
            if (dup) return res.status(400).json({ success: false, message: 'Another OT Room with this name already exists' });
            room.name = cleanName;
        }
        if (roomNumber !== undefined) room.roomNumber = String(roomNumber).trim();
        if (roomType !== undefined) room.roomType = String(roomType || 'General OT').trim();
        if (department !== undefined) room.department = String(department || 'General Surgery').trim();
        if (location !== undefined) room.location = String(location).trim();
        if (equipment !== undefined) {
            room.equipment = Array.isArray(equipment)
                ? equipment.map(e => String(e).trim()).filter(Boolean)
                : String(equipment || '').split(',').map(e => e.trim()).filter(Boolean);
        }
        if (isActive !== undefined) room.isActive = Boolean(isActive);
        const validStatuses = ['Available', 'Scheduled', 'Occupied', 'In OT', 'Maintenance', 'Unavailable'];
        if (status !== undefined && validStatuses.includes(status)) room.status = status;
        if (notes !== undefined) room.notes = String(notes).trim();

        await room.save();

        if (req.tenantDb && OTRoom !== OTRoomMaster) {
            await OTRoomMaster.findOneAndUpdate({ _id: room._id }, { $set: room.toObject() }, { upsert: true }).catch(() => {});
        }

        const io = req.app.get('io');
        if (io && room.hospitalId) io.to(`hospital_${room.hospitalId}`).emit('ot_update', { type: 'room_updated', roomId: room._id });

        res.json({ success: true, message: 'OT Room updated successfully', room });
    } catch (err) {
        console.error('Error updating OT room:', err);
        res.status(500).json({ success: false, message: err.message || 'Error updating OT room' });
    }
});

// PATCH /api/ot/rooms/:id/status — Toggle Active/Inactive or Availability Status
// DELETE /api/ot/rooms/:id — Delete OT Room (Hospital Admin only, when not used by active surgeries)
router.delete('/rooms/:id', verifyRoomManageAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const roleName = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(roleName);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);

        const findQuery = { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb))) };
        let room = await OTRoom.findOne(findQuery);
        if (!room && req.tenantDb && OTRoom !== OTRoomMaster) {
            room = await OTRoomMaster.findOne({ _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false)) });
        }
        if (!room) return res.status(404).json({ success: false, message: 'OT Room not found' });

        const activeLinked = await SurgeryPlan.findOne({
            otRoomId: room._id,
            status: { $in: ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT'] }
        }).lean();

        if (activeLinked) {
            return res.status(400).json({
                success: false,
                message: 'Cannot delete OT Room with scheduled or active surgeries. Reassign surgeries or deactivate the room instead.'
            });
        }

        await OTRoom.deleteOne({ _id: room._id });
        if (req.tenantDb && OTRoom !== OTRoomMaster) {
            await OTRoomMaster.deleteOne({ _id: room._id }).catch(() => {});
        }

        const io = req.app.get('io');
        if (io && room.hospitalId) io.to(`hospital_${room.hospitalId}`).emit('ot_update', { type: 'room_deleted', roomId: room._id });

        res.json({ success: true, message: 'OT Room deleted successfully' });
    } catch (err) {
        console.error('Error deleting OT room:', err);
        res.status(500).json({ success: false, message: err.message || 'Error deleting OT room' });
    }
});

router.patch('/rooms/:id/status', verifyRoomManageAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const { isActive, status } = req.body;
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const roleName = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(roleName);

        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);

        const findQuery = { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb))) };
        let room = await OTRoom.findOne(findQuery);
        if (!room && req.tenantDb && OTRoom !== OTRoomMaster) {
            room = await OTRoomMaster.findOne({ _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false)) });
        }
        if (!room) return res.status(404).json({ success: false, message: 'OT Room not found' });

        if (isActive === false || status === 'Maintenance' || status === 'Unavailable') {
            const activeInOt = await SurgeryPlan.findOne({ otRoomId: room._id, status: 'IN_OT' }).lean();
            if (activeInOt) {
                return res.status(400).json({ success: false, message: 'Cannot deactivate or place room under maintenance while a surgery is IN OT' });
            }
        }

        if (isActive !== undefined) room.isActive = Boolean(isActive);
        const validStatuses = ['Available', 'Scheduled', 'Occupied', 'In OT', 'Maintenance', 'Unavailable'];
        if (status !== undefined && validStatuses.includes(status)) room.status = status;

        await room.save();
        if (req.tenantDb && OTRoom !== OTRoomMaster) {
            await OTRoomMaster.findOneAndUpdate({ _id: room._id }, { $set: room.toObject() }, { upsert: true }).catch(() => {});
        }

        const io = req.app.get('io');
        if (io && room.hospitalId) io.to(`hospital_${room.hospitalId}`).emit('ot_update', { type: 'room_status', roomId: room._id });

        res.json({ success: true, message: 'OT Room status updated', room });
    } catch (err) {
        console.error('Error updating OT room status:', err);
        res.status(500).json({ success: false, message: 'Error updating OT room status' });
    }
});

// Helper to generate atomic sequential plan ID (e.g. SP-2026-0001)
const generatePlanId = async (SurgeryPlan, hospitalId) => {
    const year = new Date().getFullYear();
    const prefix = `SP-${year}-`;
    const latest = await SurgeryPlan.findOne({ hospitalId, planId: new RegExp(`^${prefix}`) })
        .sort({ createdAt: -1 })
        .lean();
    let nextSeq = 1;
    if (latest && latest.planId) {
        const parts = latest.planId.split('-');
        const lastNum = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(lastNum)) {
            nextSeq = lastNum + 1;
        }
    }
    return `${prefix}${String(nextSeq).padStart(4, '0')}`;
};

// POST /api/ot/surgery-plans — Create a new clinical surgery plan
router.post('/surgery-plans', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const { patientId, appointmentId, surgeonId, surgery, diagnosis, preferredDate, preferredTime, admissionRequired, admissionDate, preOpRequired, notes, referralId, referringDoctorId } = req.body;
        let hospitalId = req.hospitalId || req.user.hospitalId || req.user.tenantId;
        const doctorId = req.user._id;

        if (!patientId || !surgeonId || !surgery || !preferredDate || !preferredTime) {
            return res.status(400).json({ success: false, message: 'Missing required fields (patientId, surgeonId, surgery, preferredDate, preferredTime)' });
        }

        // Try resolving appointment details if appointmentId is present (scoped to hospital)
        let foundAppointment = null;
        if (appointmentId && require('mongoose').Types.ObjectId.isValid(appointmentId)) {
            try {
                const MasterAppt = require('../models/appointment.model');
                const TenantAppt = req.tenantDb ? getTenantModels(req.tenantDb).Appointment : null;
                const apptScope = hospitalId ? { _id: appointmentId, hospitalId } : { _id: appointmentId };
                if (TenantAppt) foundAppointment = await TenantAppt.findOne(apptScope).lean();
                if (!foundAppointment) foundAppointment = await MasterAppt.findOne(apptScope).lean();
            } catch (apptErr) {
                console.warn('Appointment lookup warning in create surgery plan:', apptErr);
            }
        }
        if (foundAppointment) {
            if (!hospitalId && foundAppointment.hospitalId) hospitalId = foundAppointment.hospitalId;
        }

        // Resolve patientId (ObjectId or MRN / UID string)
        let resolvedPatientId = patientId;
        if (typeof patientId === 'object' && patientId._id) {
            resolvedPatientId = patientId._id;
        }
        if (!require('mongoose').Types.ObjectId.isValid(resolvedPatientId)) {
            const MasterUser = require('../models/user.model');
            const foundUser = await MasterUser.findOne({
                ...(hospitalId ? { hospitalId } : {}),
                $or: [
                    { patientId: String(patientId) },
                    { patientUid: String(patientId) },
                    { mrn: String(patientId) },
                    { phone: String(patientId) }
                ]
            }).lean();
            if (foundUser) {
                resolvedPatientId = foundUser._id;
            } else if (req.tenantDb) {
                try {
                    const tenantPt = await req.tenantDb.collection('patients').findOne({
                        $or: [
                            { patientId: String(patientId) },
                            { patientUid: String(patientId) },
                            { mrn: String(patientId) },
                            { phone: String(patientId) }
                        ]
                    });
                    if (tenantPt) resolvedPatientId = tenantPt._id;
                } catch {}
            }
        }

        // Final fallback if still invalid ObjectId
        if (!require('mongoose').Types.ObjectId.isValid(resolvedPatientId)) {
            if (foundAppointment && foundAppointment.userId && require('mongoose').Types.ObjectId.isValid(foundAppointment.userId)) {
                resolvedPatientId = foundAppointment.userId;
            } else {
                resolvedPatientId = req.user._id;
            }
        }

        let resolvedSurgeonId = surgeonId;
        if (typeof surgeonId === 'object' && surgeonId._id) {
            resolvedSurgeonId = surgeonId._id;
        }
        if (!require('mongoose').Types.ObjectId.isValid(resolvedSurgeonId)) {
            resolvedSurgeonId = req.user._id;
        }

        if (!hospitalId) {
            hospitalId = req.user._id;
        }

        const SurgeryPlan = getSurgeryPlanModel(req);
        const planId = await generatePlanId(SurgeryPlan, hospitalId);

        let finalReferringDoctorId = referringDoctorId;
        if (referralId && !finalReferringDoctorId) {
            try {
                const Referral = require('../models/referral.model');
                const ref = await Referral.findOne({ _id: referralId, ...(hospitalId ? { hospitalId } : {}) }).lean();
                if (ref) finalReferringDoctorId = ref.referringDoctorId;
            } catch (refE) { /* non-fatal */ }
        }

        const planData = {
            hospitalId,
            planId,
            patientId: resolvedPatientId,
            doctorId,
            surgeonId: resolvedSurgeonId,
            appointmentId: appointmentId && require('mongoose').Types.ObjectId.isValid(appointmentId) ? appointmentId : undefined,
            referralId: referralId || undefined,
            referringDoctorId: finalReferringDoctorId || undefined,
            surgery,
            diagnosis,
            preferredDate,
            preferredTime,
            admissionRequired: !!admissionRequired,
            admissionDate: admissionRequired ? admissionDate : null,
            preOpRequired: !!preOpRequired,
            notes,
            status: 'PLANNED',
            createdBy: req.user._id
        };

        const plan = new SurgeryPlan(planData);
        await plan.save();

        // Dual persistence: mirror to Master DB if saved to Tenant DB
        if (req.tenantDb && SurgeryPlan !== SurgeryPlanMaster) {
            try {
                await SurgeryPlanMaster.findOneAndUpdate(
                    { _id: plan._id },
                    { $set: plan.toObject() },
                    { upsert: true, new: true }
                ).catch(() => {});
            } catch (mirrorErr) {
                console.error('SurgeryPlan Master mirror error (non-fatal):', mirrorErr);
            }
        }

        // If this surgery plan came from a referral, update the referral status
        if (referralId) {
            try {
                const Referral = require('../models/referral.model');
                await Referral.findOneAndUpdate(
                    { _id: referralId, ...(hospitalId ? { hospitalId } : {}) },
                    {
                        status: 'SURGERY_PLANNED',
                        surgeryPlanId: plan._id
                    }
                );
            } catch (refErr) {
                console.error('Error updating referral status:', refErr);
            }
        }

        // Real-time Socket.IO notification to OT staff and doctor dashboards
        try {
            const io = req.app.get('io');
            if (io) {
                const eventPayload = {
                    planId: plan._id,
                    surgery: plan.surgery,
                    patientId: resolvedPatientId,
                    surgeonId: resolvedSurgeonId,
                    preferredDate,
                    status: 'PLANNED',
                    timestamp: new Date()
                };
                if (hospitalId) {
                    io.to(`hospital_${hospitalId}`).emit('surgery_plan_created', eventPayload);
                    io.to(hospitalId.toString()).emit('surgery_plan_created', eventPayload);
                    io.to(`hospital_${hospitalId}`).emit('ot_update', eventPayload);
                    io.to(hospitalId.toString()).emit('ot_update', eventPayload);
                }
                io.emit('surgery_plan_created', eventPayload);
                io.emit('ot_update', eventPayload);
                io.to('ot manager').emit('ot_update', eventPayload);
            }
        } catch (sockErr) {
            console.error('Socket broadcast error on create surgery plan:', sockErr);
        }

        const savedPlan = await SurgeryPlan.findById(plan._id).lean();
        const populated = await populateSurgeryPlans(savedPlan, req);

        res.status(201).json({ success: true, message: 'Surgery Plan created successfully', plan: populated, data: populated });
    } catch (err) {
        console.error("Error creating surgery plan:", err);
        res.status(500).json({ success: false, message: err.message || 'Error creating Surgery Plan' });
    }
});

// GET /api/ot/surgery-plans/planned — All PLANNED surgeries for OT Manager & scheduling bridge
router.get('/surgery-plans/planned', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const SurgeryPlan = getSurgeryPlanModel(req);

        const query = { status: 'PLANNED' };
        if (hospitalId && !req.tenantDb) {
            query.$or = [
                { hospitalId },
                { hospitalId: hospitalId.toString() },
                ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
            ];
        }

        let rawPlans = await SurgeryPlan.find(query)
            .sort({ preferredDate: 1, createdAt: -1 })
            .lean();

        if (rawPlans.length === 0 && req.tenantDb) {
            const masterQuery = { status: 'PLANNED' };
            if (hospitalId) {
                masterQuery.$or = [
                    { hospitalId },
                    { hospitalId: hospitalId.toString() },
                    ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
                ];
            }
            const masterPlans = await SurgeryPlanMaster.find(masterQuery).sort({ preferredDate: 1, createdAt: -1 }).lean();
            if (masterPlans.length > 0) rawPlans = masterPlans;
        }

        const plans = await populateSurgeryPlans(rawPlans, req);
        res.json({ success: true, surgeries: plans, plans, data: plans });
    } catch (err) {
        console.error('Error fetching planned surgeries:', err);
        res.status(500).json({ success: false, message: 'Error fetching planned surgeries' });
    }
});

// GET /api/ot/surgery-plans/surgeon/my — Surgery plans assigned to the logged-in operating surgeon
router.get('/surgery-plans/surgeon/my', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        if (!hospitalId && !isPlatformAdminUser(req.user)) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }
        const doctorUserId = req.user._id;
        const SurgeryPlan = getSurgeryPlanModel(req);

        const Doctor = require('../models/doctor.model');
        const doctorProfile = await Doctor.findOne({ userId: doctorUserId, ...(hospitalId ? { hospitalId } : {}) }).lean();

        const orConditions = [
            { surgeonId: doctorUserId },
            { doctorId: doctorUserId }
        ];
        if (doctorProfile) {
            orConditions.push({ surgeonId: doctorProfile._id });
        }

        const hospMatch = hospitalId ? buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)) : {};
        let rawPlans = await SurgeryPlan.find({
            ...hospMatch,
            $or: orConditions
        })
            .sort({ createdAt: -1 })
            .lean();

        if (rawPlans.length === 0 && req.tenantDb) {
            const masterHospMatch = hospitalId ? buildHospitalMatchQuery(hospitalId, false) : {};
            const masterPlans = await SurgeryPlanMaster.find({ ...masterHospMatch, $or: orConditions }).sort({ createdAt: -1 }).lean();
            if (masterPlans.length > 0) rawPlans = masterPlans;
        }

        const plans = await populateSurgeryPlans(rawPlans, req);
        res.json({ success: true, plans, data: plans });
    } catch (err) {
        console.error('Error fetching surgeon surgery plans:', err);
        res.status(500).json({ success: false, message: 'Error fetching surgeon surgery plans' });
    }
});

// GET /api/ot/surgery-plans/patient/:patientId — Surgery plans for a specific patient
router.get('/surgery-plans/patient/:patientId', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const { patientId } = req.params;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        if (!hospitalId && !isPlatformAdminUser(req.user)) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }
        const SurgeryPlan = getSurgeryPlanModel(req);

        const ptConditions = [{ patientId }];
        if (require('mongoose').Types.ObjectId.isValid(patientId)) {
            ptConditions.push({ patientId: new (require('mongoose')).Types.ObjectId(patientId) });
        }

        const query = {
            ...(hospitalId ? buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)) : {}),
            $or: ptConditions
        };

        let rawPlans = await SurgeryPlan.find(query)
            .sort({ createdAt: -1 })
            .lean();

        if (rawPlans.length === 0 && req.tenantDb) {
            const masterPlans = await SurgeryPlanMaster.find({
                ...(hospitalId ? buildHospitalMatchQuery(hospitalId, false) : {}),
                $or: ptConditions
            }).sort({ createdAt: -1 }).lean();
            if (masterPlans.length > 0) rawPlans = masterPlans;
        }

        const plans = await populateSurgeryPlans(rawPlans, req);
        res.json({ success: true, plans, data: plans });
    } catch (err) {
        console.error('Error fetching patient surgery plans:', err);
        res.status(500).json({ success: false, message: 'Error fetching patient Surgery Plans' });
    }
});

// GET /api/ot/surgery-plans/scheduled
router.get('/surgery-plans/scheduled', verifyAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        if (!hospitalId && !isPlatformAdminUser(req.user)) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }
        const SurgeryPlan = getSurgeryPlanModel(req);
        const { date } = req.query;

        const activeStatuses = ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT', 'SURGERY_COMPLETED', 'POST_OP', 'COMPLETED', 'CANCELLED'];
        let query = { status: { $in: activeStatuses } };
        if (hospitalId) {
            Object.assign(query, buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)));
        }
        if (date) {
            const startDate = new Date(date);
            startDate.setHours(0,0,0,0);
            const endDate = new Date(date);
            endDate.setHours(23,59,59,999);
            query.surgeryDate = { $gte: startDate, $lte: endDate };
        }

        let rawScheduled = await SurgeryPlan.find(query)
            .sort({ startTime: 1, createdAt: 1 })
            .lean();

        if (rawScheduled.length === 0 && req.tenantDb) {
            let masterQuery = { ...query };
            if (hospitalId) {
                masterQuery.$or = [
                    { hospitalId },
                    { hospitalId: hospitalId.toString() },
                    ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
                ];
            }
            let masterScheduled = await SurgeryPlanMaster.find(masterQuery).sort({ startTime: 1, createdAt: 1 }).lean();
            if (masterScheduled.length > 0) rawScheduled = masterScheduled;
        }

        const scheduled = await populateSurgeryPlans(rawScheduled, req);
        res.json({ success: true, schedule: scheduled, scheduled, surgeries: scheduled, data: scheduled });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Error fetching scheduled surgeries' });
    }
});

// GET /api/ot/surgery-plans/:id — Single surgery plan details
router.get('/surgery-plans/:id', verifyDoctorOrAdminAccess, async (req, res, next) => {
    try {
        const { id } = req.params;
        if (!require('mongoose').Types.ObjectId.isValid(id)) {
            return next();
        }
        const SurgeryPlan = getSurgeryPlanModel(req);

        let rawPlan = await SurgeryPlan.findById(id)
            .populate('referralId')
            .lean();

        if (!rawPlan && req.tenantDb) {
            rawPlan = await SurgeryPlanMaster.findById(id).populate('referralId').lean();
        }

        if (!rawPlan) return res.status(404).json({ success: false, message: 'Surgery Plan not found' });

        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const userRole = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(userRole);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({
                success: false,
                message: 'Hospital context required'
            });
        }

        if (!isSuperOrCentralAdmin) {
            const planHospId = rawPlan.hospitalId ? String(rawPlan.hospitalId) : null;
            if (!planHospId || planHospId !== String(hospitalId)) {
                return res.status(403).json({ success: false, message: 'Access denied: surgery plan belongs to another hospital' });
            }
        }

        const plan = await populateSurgeryPlans(rawPlan, req);
        res.json({ success: true, plan, data: plan });
    } catch (err) {
        console.error('Error fetching surgery plan details:', err);
        res.status(500).json({ success: false, message: 'Error fetching surgery plan details' });
    }
});

// GET /api/ot/today-schedule — Dedicated endpoint for Today's OT Schedule
router.get('/today-schedule', verifyAdminAccess, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const SurgeryPlan = getSurgeryPlanModel(req);
        const { date } = req.query;

        const targetDate = date ? new Date(date) : new Date();
        const startOfToday = new Date(targetDate);
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date(targetDate);
        endOfToday.setHours(23, 59, 59, 999);

        // Include all surgery plans scheduled for today
        const query = {
            status: { $ne: 'CANCELLED' },
            surgeryDate: { $gte: startOfToday, $lte: endOfToday }
        };
        if (hospitalId && !req.tenantDb) {
            query.$or = [
                { hospitalId },
                { hospitalId: hospitalId.toString() },
                ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
            ];
        }

        let rawTodaySurgeries = await SurgeryPlan.find(query)
            .sort({ startTime: 1, createdAt: 1 })
            .lean();

        if (rawTodaySurgeries.length === 0 && req.tenantDb) {
            const masterQuery = {
                status: { $ne: 'CANCELLED' },
                surgeryDate: { $gte: startOfToday, $lte: endOfToday }
            };
            if (hospitalId) {
                masterQuery.$or = [
                    { hospitalId },
                    { hospitalId: hospitalId.toString() },
                    ...(require('mongoose').Types.ObjectId.isValid(hospitalId) ? [{ hospitalId: new (require('mongoose')).Types.ObjectId(hospitalId) }] : [])
                ];
            }
            const masterSurgeries = await SurgeryPlanMaster.find(masterQuery).sort({ startTime: 1, createdAt: 1 }).lean();
            if (masterSurgeries.length > 0) rawTodaySurgeries = masterSurgeries;
        }

        const todaySurgeries = await populateSurgeryPlans(rawTodaySurgeries, req);
        res.json({ success: true, schedule: todaySurgeries, surgeries: todaySurgeries, scheduled: todaySurgeries, data: todaySurgeries });
    } catch (err) {
        console.error('Error fetching today OT schedule:', err);
        res.status(500).json({ success: false, message: 'Error fetching today OT schedule' });
    }
});

const checkConflict = async (SurgeryPlan, hospitalId, otRoomId, surgeonId, anesthesiologistId, surgeryDate, startTime, endTime, excludePlanId = null, isTenantScoped = false) => {
    const sDate = new Date(surgeryDate);
    sDate.setHours(0, 0, 0, 0);
    const eDate = new Date(surgeryDate);
    eDate.setHours(23, 59, 59, 999);

    const newStartM = parseTimeMinutes(startTime);
    const newEndM = parseTimeMinutes(endTime);
    if (newStartM === null || newEndM === null || newStartM >= newEndM) {
        return { conflict: true, message: 'End time must be after start time.' };
    }

    const activeConflictStatuses = ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT'];
    const query = {
        ...buildHospitalMatchQuery(hospitalId, isTenantScoped),
        status: { $in: activeConflictStatuses },
        surgeryDate: { $gte: sDate, $lte: eDate }
    };

    if (excludePlanId && require('mongoose').Types.ObjectId.isValid(excludePlanId)) {
        query._id = { $ne: new (require('mongoose')).Types.ObjectId(excludePlanId) };
    }

    const existingSurgeries = await SurgeryPlan.find(query).lean();

    for (const plan of existingSurgeries) {
        const exStartM = parseTimeMinutes(plan.startTime);
        const exEndM = parseTimeMinutes(plan.endTime);
        if (exStartM === null || exEndM === null) continue;

        if (newStartM < exEndM && newEndM > exStartM) {
            if (plan.otRoomId && String(plan.otRoomId) === String(otRoomId)) {
                return {
                    conflict: true,
                    message: `Selected OT Room is already booked from ${plan.startTime} to ${plan.endTime} ("${plan.surgery}").`
                };
            }
            if (plan.surgeonId && String(plan.surgeonId) === String(surgeonId)) {
                return {
                    conflict: true,
                    message: `Selected Operating Surgeon is already scheduled from ${plan.startTime} to ${plan.endTime} ("${plan.surgery}").`
                };
            }
            if (anesthesiologistId && plan.anesthesia?.anesthesiologistId && String(plan.anesthesia.anesthesiologistId) === String(anesthesiologistId)) {
                return {
                    conflict: true,
                    message: `Selected Anesthesiologist is already scheduled from ${plan.startTime} to ${plan.endTime} ("${plan.surgery}").`
                };
            }
        }
    }
    return { conflict: false };
};

const releaseOTRoomIfIdle = async (req, otRoomId) => {
    if (!otRoomId) return;
    try {
        const hospitalId = req.hospitalId || req.user?.hospitalId || null;
        const OTRoom = getOTRoomModel(req);
        const SurgeryPlan = getSurgeryPlanModel(req);
        const stillInOt = await SurgeryPlan.findOne({ otRoomId, status: 'IN_OT', ...(hospitalId ? { hospitalId } : {}) }).lean();
        if (!stillInOt) {
            const room = await OTRoom.findOne({ _id: otRoomId, ...(hospitalId ? { hospitalId } : {}) });
            if (room && !['Maintenance', 'Unavailable'].includes(room.status)) {
                room.status = 'Available';
                await room.save();
                if (req.tenantDb && OTRoom !== OTRoomMaster) {
                    await OTRoomMaster.findOneAndUpdate({ _id: otRoomId, ...(hospitalId ? { hospitalId } : {}) }, { $set: { status: 'Available' } }).catch(() => {});
                }
            }
        }
    } catch (e) {
        console.warn('releaseOTRoomIfIdle warning:', e.message);
    }
};

// POST & PUT /api/ot/surgery-plans/:id/schedule — Schedule or Edit OT Surgery + Anesthesia Details
const handleScheduleSurgery = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            otRoomId,
            surgeryDate,
            startTime,
            endTime,
            estimatedDurationMinutes,
            surgeonId,
            assistantSurgeonIds = [],
            surgeryCost,
            priority,
            notes,
            anesthesia = {},
            anesthesiaType: topLevelAnesthesiaType
        } = req.body;

        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const userRole = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(userRole);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        if (!otRoomId || !surgeryDate || !startTime || !endTime || !surgeonId) {
            return res.status(400).json({
                success: false,
                message: 'Missing required fields (OT Room, Surgery Date, Start Time, End Time, Operating Surgeon)'
            });
        }

        const startM = parseTimeMinutes(startTime);
        const endM = parseTimeMinutes(endTime);
        if (startM === null || endM === null || startM >= endM) {
            return res.status(400).json({ success: false, message: 'End time must be after start time' });
        }

        const resolvedAnesthesiaType = String(anesthesia?.anesthesiaType || topLevelAnesthesiaType || '').trim();
        if (!resolvedAnesthesiaType || !VALID_ANESTHESIA_TYPES.includes(resolvedAnesthesiaType)) {
            return res.status(400).json({
                success: false,
                message: 'Please select a valid Anesthesia Type before scheduling the surgery'
            });
        }

        const OTRoom = getOTRoomModel(req);
        const roomLookupQuery = {
            _id: otRoomId,
            ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb)))
        };
        let targetRoom = await OTRoom.findOne(roomLookupQuery).lean();
        if (!targetRoom && req.tenantDb && OTRoom !== OTRoomMaster) {
            targetRoom = await OTRoomMaster.findOne({
                _id: otRoomId,
                ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false))
            }).lean();
        }
        if (!targetRoom) {
            return res.status(400).json({
                success: false,
                message: 'Selected OT Room was not found in configured OT Rooms for this hospital.'
            });
        }
        if (targetRoom.isActive === false) {
            return res.status(400).json({
                success: false,
                message: `OT Room "${targetRoom.name}" is currently inactive and cannot be scheduled.`
            });
        }
        if (['Maintenance', 'Unavailable', 'MAINTENANCE', 'UNAVAILABLE'].includes(targetRoom.status)) {
            return res.status(400).json({
                success: false,
                message: `OT Room "${targetRoom.name}" is currently marked as ${targetRoom.status} and cannot be booked.`
            });
        }

        const primarySurgeonIdStr = String(surgeonId._id || surgeonId);
        if (!require('mongoose').Types.ObjectId.isValid(primarySurgeonIdStr)) {
            return res.status(400).json({ success: false, message: 'Invalid Operating Surgeon selected. Please re-select the surgeon.' });
        }

        const cleanAssistants = [];
        if (Array.isArray(assistantSurgeonIds)) {
            const seenAssistants = new Set();
            for (const asId of assistantSurgeonIds) {
                if (!asId) continue;
                const asIdStr = String(asId._id || asId);
                if (!require('mongoose').Types.ObjectId.isValid(asIdStr)) {
                    return res.status(400).json({ success: false, message: 'Invalid Surgical Assistant selected. Please re-select the assistant.' });
                }
                if (asIdStr === primarySurgeonIdStr) {
                    return res.status(400).json({
                        success: false,
                        message: 'The Operating Surgeon cannot also be added as a Surgical Assistant.'
                    });
                }
                if (seenAssistants.has(asIdStr)) {
                    return res.status(400).json({
                        success: false,
                        message: 'Duplicate assistant detected. The same assistant doctor cannot be added more than once.'
                    });
                }
                seenAssistants.add(asIdStr);
                cleanAssistants.push(asIdStr);
            }
        }

        const mongoose = require('mongoose');
        const rawAnesthesiologistId = anesthesia?.anesthesiologistId
            ? String(anesthesia.anesthesiologistId._id || anesthesia.anesthesiologistId)
            : '';
        const validAnesthesiologistId = mongoose.Types.ObjectId.isValid(rawAnesthesiologistId) ? rawAnesthesiologistId : null;

        const rawAssessedBy = anesthesia?.preAnesthesiaAssessment?.assessedBy
            ? String(anesthesia.preAnesthesiaAssessment.assessedBy._id || anesthesia.preAnesthesiaAssessment.assessedBy)
            : '';
        const validAssessedBy = mongoose.Types.ObjectId.isValid(rawAssessedBy) ? rawAssessedBy : null;

        const asaClass = String(anesthesia?.asaClassification || '').trim();
        if (!VALID_ASA_CLASSES.includes(asaClass)) {
            return res.status(400).json({ success: false, message: 'Invalid ASA Classification selected' });
        }

        const SurgeryPlan = getSurgeryPlanModel(req);
        const planQuery = { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb))) };
        let existingPlan = await SurgeryPlan.findOne(planQuery);
        if (!existingPlan && req.tenantDb && SurgeryPlan !== SurgeryPlanMaster) {
            existingPlan = await SurgeryPlanMaster.findOne({ _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false)) });
        }
        if (!existingPlan) return res.status(404).json({ success: false, message: 'Surgery Plan not found' });

        const effectiveHospitalId = existingPlan.hospitalId || hospitalId;

        const conflictCheck = await checkConflict(
            SurgeryPlan,
            effectiveHospitalId,
            otRoomId,
            primarySurgeonIdStr,
            validAnesthesiologistId,
            surgeryDate,
            startTime,
            endTime,
            id,
            Boolean(req.tenantDb)
        );
        if (conflictCheck.conflict) {
            return res.status(409).json({ success: false, message: conflictCheck.message });
        }

        let anesthesiologistName = String(anesthesia?.anesthesiologistName || '').trim();
        if (validAnesthesiologistId && !anesthesiologistName) {
            const uDoc = await UserMaster.findById(validAnesthesiologistId).select('name firstName lastName').lean();
            if (uDoc) anesthesiologistName = uDoc.name || `${uDoc.firstName || ''} ${uDoc.lastName || ''}`.trim();
        }

        let assessedByName = String(anesthesia?.preAnesthesiaAssessment?.assessedByName || '').trim();
        if (validAssessedBy && !assessedByName) {
            const aDoc = await UserMaster.findById(validAssessedBy).select('name firstName lastName').lean();
            if (aDoc) assessedByName = aDoc.name || `${aDoc.firstName || ''} ${aDoc.lastName || ''}`.trim();
        }

        const preStatus = anesthesia?.preAnesthesiaAssessment?.status === 'Completed' ? 'Completed' : 'Pending';
        const preAssessedAtRaw = anesthesia?.preAnesthesiaAssessment?.assessedAt;
        const preAssessedAt = preAssessedAtRaw ? new Date(preAssessedAtRaw) : null;

        const structuredAnesthesia = {
            anesthesiaType: resolvedAnesthesiaType,
            anesthesiologistId: validAnesthesiologistId,
            anesthesiologistName,
            anesthesiaNotes: String(anesthesia?.anesthesiaNotes || '').trim(),
            asaClassification: asaClass,
            specialInstructions: String(anesthesia?.specialInstructions || '').trim(),
            preAnesthesiaAssessment: {
                status: preStatus,
                notes: String(anesthesia?.preAnesthesiaAssessment?.notes || '').trim(),
                assessedAt: preAssessedAt && !isNaN(preAssessedAt.getTime()) ? preAssessedAt : null,
                assessedBy: validAssessedBy,
                assessedByName
            }
        };

        const cost = Number(surgeryCost) >= 0 ? Number(surgeryCost) : (existingPlan.surgeryCost || 0);

        let facilityChargeId = existingPlan.facilityChargeId;
        const FacilityChargeModel = req.tenantDb ? (getTenantModels(req.tenantDb).FacilityCharge || FacilityChargeMaster) : FacilityChargeMaster;

        if (cost > 0) {
            if (facilityChargeId) {
                await FacilityChargeModel.findByIdAndUpdate(facilityChargeId, {
                    totalAmount: cost,
                    pricePerDay: cost,
                    facilityName: `Surgery: ${existingPlan.surgery}`
                });
            } else {
                const newCharge = new FacilityChargeModel({
                    hospitalId: effectiveHospitalId,
                    patientId: existingPlan.patientId,
                    facilityName: `Surgery: ${existingPlan.surgery}`,
                    pricePerDay: cost,
                    days: 1,
                    daysUsed: 1,
                    totalAmount: cost,
                    paymentStatus: 'Pending',
                    addedBy: req.user._id || req.user.userId,
                    collectedBy: req.user._id || req.user.userId
                });
                await newCharge.save();
                facilityChargeId = newCharge._id;
            }
        }

        const calcDuration = Number(estimatedDurationMinutes) > 0 ? Number(estimatedDurationMinutes) : (endM - startM);
        const nextStatus = ['ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT'].includes(existingPlan.status)
            ? existingPlan.status
            : 'SCHEDULED';

        const previousSnapshot = {
            otRoomId: existingPlan.otRoomId,
            surgeryDate: existingPlan.surgeryDate,
            startTime: existingPlan.startTime,
            endTime: existingPlan.endTime,
            estimatedDurationMinutes: existingPlan.estimatedDurationMinutes,
            surgeonId: existingPlan.surgeonId,
            assistantSurgeonIds: existingPlan.assistantSurgeonIds,
            anesthesia: existingPlan.anesthesia,
            status: existingPlan.status
        };

        const updateData = {
            otRoomId,
            surgeryDate,
            startTime,
            endTime,
            estimatedDurationMinutes: calcDuration,
            surgeonId: primarySurgeonIdStr,
            assistantSurgeonIds: cleanAssistants,
            anesthesia: structuredAnesthesia,
            surgeryCost: cost,
            priority: priority || existingPlan.priority || 'Normal',
            notes: notes !== undefined ? notes : existingPlan.notes,
            facilityChargeId: facilityChargeId || undefined,
            status: nextStatus
        };

        const plan = await SurgeryPlan.findOneAndUpdate(
            { _id: id },
            { $set: updateData },
            { new: true }
        ).lean();

        const raceCheck = await checkConflict(
            SurgeryPlan,
            effectiveHospitalId,
            otRoomId,
            primarySurgeonIdStr,
            validAnesthesiologistId,
            surgeryDate,
            startTime,
            endTime,
            id,
            Boolean(req.tenantDb)
        );
        if (raceCheck.conflict) {
            await SurgeryPlan.findByIdAndUpdate(id, { $set: previousSnapshot }).catch(() => {});
            return res.status(409).json({
                success: false,
                message: 'Concurrent booking conflict: ' + raceCheck.message
            });
        }

        if (req.tenantDb && SurgeryPlan !== SurgeryPlanMaster && plan) {
            await SurgeryPlanMaster.findByIdAndUpdate(id, { $set: updateData }).catch(() => {});
        }

        if (previousSnapshot.otRoomId && String(previousSnapshot.otRoomId) !== String(otRoomId)) {
            await releaseOTRoomIfIdle(req, previousSnapshot.otRoomId);
        }

        try {
            const io = req.app.get('io');
            if (io && plan) {
                const eventPayload = {
                    planId: plan._id,
                    surgery: plan.surgery,
                    status: plan.status,
                    otRoomId,
                    surgeryDate,
                    startTime,
                    endTime,
                    anesthesiaType: structuredAnesthesia.anesthesiaType
                };
                if (effectiveHospitalId) {
                    io.to(`hospital_${effectiveHospitalId}`).emit('ot_surgery_scheduled', eventPayload);
                    io.to(String(effectiveHospitalId)).emit('ot_surgery_scheduled', eventPayload);
                    io.to(`hospital_${effectiveHospitalId}`).emit('ot_update', eventPayload);
                    io.to(String(effectiveHospitalId)).emit('ot_update', eventPayload);
                }
                io.emit('ot_surgery_scheduled', eventPayload);
                io.emit('ot_update', eventPayload);
                io.to('ot manager').emit('ot_surgery_scheduled', eventPayload);
            }
        } catch (sockErr) {
            console.error('Socket broadcast error:', sockErr);
        }

        const populated = await populateSurgeryPlans(plan, req);
        res.json({ success: true, message: 'Surgery scheduled successfully', plan: populated, data: populated });
    } catch (err) {
        console.error('Error scheduling surgery:', err);
        res.status(500).json({ success: false, message: err.message || 'Error scheduling surgery' });
    }
};

router.post('/surgery-plans/:id/schedule', verifyDoctorOrAdminAccess, handleScheduleSurgery);
router.put('/surgery-plans/:id/schedule', verifyDoctorOrAdminAccess, handleScheduleSurgery);

// PUT /api/ot/surgery-plans/:id/cancel
router.put('/surgery-plans/:id/cancel', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const userRole = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(userRole);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const SurgeryPlan = getSurgeryPlanModel(req);
        const cancelQuery = { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb))) };

        let plan = await SurgeryPlan.findOneAndUpdate(
            cancelQuery,
            { $set: { status: 'CANCELLED' } },
            { new: true }
        ).lean();

        if (!plan && req.tenantDb) {
            plan = await SurgeryPlanMaster.findOneAndUpdate(
                { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false)) },
                { $set: { status: 'CANCELLED' } },
                { new: true }
            ).lean();
        } else if (req.tenantDb && SurgeryPlan !== SurgeryPlanMaster && plan) {
            await SurgeryPlanMaster.findByIdAndUpdate(id, { $set: { status: 'CANCELLED' } }).catch(() => {});
        }

        if (!plan) return res.status(404).json({ success: false, message: 'Surgery Plan not found' });

        if (plan.otRoomId) {
            await releaseOTRoomIfIdle(req, plan.otRoomId);
        }

        try {
            const io = req.app.get('io');
            if (io) {
                const eventPayload = { planId: plan._id, surgery: plan.surgery, status: 'CANCELLED' };
                if (hospitalId) {
                    io.to(`hospital_${hospitalId}`).emit('ot_update', eventPayload);
                    io.to(String(hospitalId)).emit('ot_update', eventPayload);
                }
                io.emit('ot_update', eventPayload);
            }
        } catch (sockErr) {
            console.error('Socket broadcast error on cancel:', sockErr);
        }

        const populated = await populateSurgeryPlans(plan, req);
        res.json({ success: true, message: 'Surgery cancelled successfully', plan: populated, data: populated });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Error cancelling surgery' });
    }
});

// PUT /api/ot/surgery-plans/:id/workflow
router.put('/surgery-plans/:id/workflow', verifyDoctorOrAdminAccess, async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;
        const hospitalId = req.hospitalId || req.user?.hospitalId;
        const userRole = (req.user?._roleData?.name || String(req.user?.role || '')).toLowerCase().replace(/\s+/g, '');
        const isSuperOrCentralAdmin = ['superadmin', 'centraladmin'].includes(userRole);

        if (!isSuperOrCentralAdmin && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const validStatuses = ['ADMITTED', 'PRE_OP', 'READY_FOR_OT', 'IN_OT', 'SURGERY_COMPLETED', 'POST_OP', 'COMPLETED'];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid workflow status' });
        }

        const SurgeryPlan = getSurgeryPlanModel(req);
        const OTRoom = getOTRoomModel(req);
        const planQuery = { _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, Boolean(req.tenantDb))) };

        let plan = await SurgeryPlan.findOne(planQuery);
        if (!plan && req.tenantDb) {
            plan = await SurgeryPlanMaster.findOne({ _id: id, ...(isSuperOrCentralAdmin ? {} : buildHospitalMatchQuery(hospitalId, false)) });
        }
        if (!plan) return res.status(404).json({ success: false, message: 'Surgery Plan not found' });

        const currentStatus = plan.status;
        let valid = false;

        switch (status) {
            case 'ADMITTED':
                valid = currentStatus === 'SCHEDULED';
                break;
            case 'PRE_OP':
                valid = currentStatus === 'ADMITTED' || currentStatus === 'SCHEDULED';
                break;
            case 'READY_FOR_OT':
                valid = currentStatus === 'PRE_OP';
                break;
            case 'IN_OT':
                valid = currentStatus === 'READY_FOR_OT';
                break;
            case 'SURGERY_COMPLETED':
                valid = currentStatus === 'IN_OT';
                break;
            case 'POST_OP':
                valid = currentStatus === 'SURGERY_COMPLETED';
                break;
            case 'COMPLETED':
                valid = currentStatus === 'POST_OP' || currentStatus === 'SURGERY_COMPLETED';
                break;
        }

        if (!valid) {
            return res.status(400).json({ success: false, message: `Invalid transition from ${currentStatus} to ${status}` });
        }

        plan.status = status;

        if (status === 'IN_OT') {
            plan.actualStartTime = new Date();
            if (plan.otRoomId) {
                await OTRoom.findByIdAndUpdate(plan.otRoomId, { $set: { status: 'In OT' } }).catch(() => {});
                if (req.tenantDb && OTRoom !== OTRoomMaster) {
                    await OTRoomMaster.findByIdAndUpdate(plan.otRoomId, { $set: { status: 'In OT' } }).catch(() => {});
                }
            }
        } else if (status === 'SURGERY_COMPLETED') {
            plan.actualEndTime = new Date();
        }

        await plan.save();

        if (['SURGERY_COMPLETED', 'POST_OP', 'COMPLETED'].includes(status) && plan.otRoomId) {
            await releaseOTRoomIfIdle(req, plan.otRoomId);
        }

        if (req.tenantDb && SurgeryPlan !== SurgeryPlanMaster) {
            await SurgeryPlanMaster.findByIdAndUpdate(id, {
                $set: {
                    status: plan.status,
                    actualStartTime: plan.actualStartTime,
                    actualEndTime: plan.actualEndTime
                }
            }).catch(() => {});
        }

        try {
            const io = req.app.get('io');
            if (io) {
                const eventPayload = { planId: plan._id, surgery: plan.surgery, status };
                if (hospitalId) {
                    io.to(`hospital_${hospitalId}`).emit('ot_update', eventPayload);
                    io.to(String(hospitalId)).emit('ot_update', eventPayload);
                }
                io.emit('ot_update', eventPayload);
            }
        } catch (sockErr) {
            console.error('Socket broadcast error on workflow update:', sockErr);
        }

        const updated = await SurgeryPlan.findById(plan._id).lean() || await SurgeryPlanMaster.findById(plan._id).lean();
        const populated = await populateSurgeryPlans(updated, req);
        res.json({ success: true, message: `Surgery status updated to ${status}`, plan: populated, data: populated });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Error updating workflow status' });
    }
});

module.exports = router;
