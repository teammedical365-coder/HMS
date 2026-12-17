const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { verifyToken } = require('../middleware/auth.middleware');
const { resolveTenant, isPlatformAdminUser } = require('../middleware/tenantMiddleware');
const auditLog = require('../middleware/audit.middleware');
const MasterUser = require('../models/user.model');

// Serve patient report files with strict authentication, path containment, and tenant isolation (FINDING-02)
router.get('/reports/:filename', async (req, res) => {
    try {
        const path = require('path');
        const fs = require('fs');
        const rawFilename = req.params.filename;

        if (!rawFilename || typeof rawFilename !== 'string') {
            return res.status(400).json({ success: false, message: 'Filename parameter is required.' });
        }

        // 1. Boundary & Path Traversal Prevention
        const safeFilename = path.basename(rawFilename);
        const baseDir = path.resolve(__dirname, '../../uploads/patient-reports');
        const resolvedPath = path.resolve(baseDir, safeFilename);

        if (!resolvedPath.startsWith(baseDir) || rawFilename.includes('..') || safeFilename !== rawFilename) {
            return res.status(403).json({ success: false, message: 'Access denied: Invalid or unsafe file path.' });
        }

        // 2. Authentication Verification (Header Bearer token or URL token parameter)
        let token = null;
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            token = authHeader.split(' ')[1];
        } else if (req.query.token) {
            token = req.query.token;
        }

        if (!token) {
            return res.status(401).json({ success: false, message: 'Authentication required to access confidential medical reports.' });
        }

        const jwt = require('jsonwebtoken');
        const { JWT_SECRET } = require('../config/jwt');
        let decoded;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (jwtErr) {
            return res.status(401).json({ success: false, message: 'Invalid or expired authorization token.' });
        }

        // 3. Record-Level Tenant & Patient Ownership Verification
        const Report = require('../models/report.model');
        const LabReport = require('../models/labReport.model');
        const ClinicPatient = require('../models/clinicPatient.model');
        const PatientInsurancePolicy = require('../models/patientInsurancePolicy.model');

        const safeRegex = new RegExp(`^${safeFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
        const safeSubstringRegex = new RegExp(safeFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

        const [reportDoc, labReportDoc, clinicPatientDoc, policyCardDoc] = await Promise.all([
            Report.findOne({
                $or: [
                    { fileName: safeRegex },
                    { fileId: safeRegex },
                    { url: safeSubstringRegex }
                ]
            }).lean(),
            LabReport.findOne({
                $or: [
                    { 'reportFile.name': safeRegex },
                    { 'reportFile.fileId': safeRegex },
                    { 'reportFile.url': safeSubstringRegex }
                ]
            }).lean(),
            ClinicPatient.findOne({
                'reports.filename': safeRegex
            }).lean(),
            PatientInsurancePolicy.findOne({
                isActive: true,
                $or: [
                    { 'cardDocument.fileName': safeRegex },
                    { 'cardDocument.fileId': safeRegex },
                    { 'cardDocument.url': safeSubstringRegex }
                ]
            }).lean()
        ]);

        if (!reportDoc && !labReportDoc && !clinicPatientDoc && !policyCardDoc) {
            return res.status(404).json({ success: false, message: 'Medical report record not found or unassociated with any authorized clinical record.' });
        }

        let docHospitalId = null;
        let docPatientId = null;

        if (reportDoc) {
            docHospitalId = reportDoc.hospitalId ? String(reportDoc.hospitalId) : null;
            docPatientId = reportDoc.patientId ? String(reportDoc.patientId) : null;
        } else if (labReportDoc) {
            docHospitalId = labReportDoc.hospitalId ? String(labReportDoc.hospitalId) : null;
            docPatientId = labReportDoc.patientId ? String(labReportDoc.patientId) : (labReportDoc.userId ? String(labReportDoc.userId) : null);
        } else if (clinicPatientDoc) {
            docHospitalId = clinicPatientDoc.clinicId ? String(clinicPatientDoc.clinicId) : null;
            docPatientId = clinicPatientDoc._id ? String(clinicPatientDoc._id) : null;
        } else if (policyCardDoc) {
            docHospitalId = policyCardDoc.hospitalId ? String(policyCardDoc.hospitalId) : null;
            docPatientId = policyCardDoc.patientId ? String(policyCardDoc.patientId) : null;
        }

        const isCentralAdmin = decoded.role === 'centraladmin' || decoded.role === 'superadmin';

        if (!isCentralAdmin) {
            if (decoded.patientId) {
                // Patient token: caller must be the owner patient
                const callerPatientId = String(decoded.patientId);
                if (docPatientId && docPatientId !== callerPatientId) {
                    return res.status(403).json({ success: false, message: 'Access denied. You are only authorized to access your own medical reports.' });
                }
                if (docHospitalId && decoded.hospitalId && docHospitalId !== String(decoded.hospitalId)) {
                    return res.status(403).json({ success: false, message: 'Access denied. Tenant hospital mismatch.' });
                }
            } else if (decoded.userId) {
                // Staff/Doctor/Admin token: verify hospital tenant scoping
                const callerHospitalId = decoded.hospitalId ? String(decoded.hospitalId) : null;
                const callerUser = await MasterUser.findById(decoded.userId).select('role hospitalId').lean();
                if (!callerUser) {
                    return res.status(401).json({ success: false, message: 'Authenticated user account not found.' });
                }

                const effectiveHospitalId = callerHospitalId || (callerUser.hospitalId ? String(callerUser.hospitalId) : null);

                if (callerUser.role === 'patient') {
                    const callerUserId = String(callerUser._id);
                    if (docPatientId && docPatientId !== callerUserId) {
                        return res.status(403).json({ success: false, message: 'Access denied. You are only authorized to access your own medical reports.' });
                    }
                } else {
                    if (docHospitalId && effectiveHospitalId && docHospitalId !== effectiveHospitalId) {
                        return res.status(403).json({ success: false, message: 'Access denied. Report belongs to a different hospital facility.' });
                    }
                }
            } else {
                return res.status(401).json({ success: false, message: 'Invalid token identity payload.' });
            }
        }

        // 4. File Delivery
        if (fs.existsSync(resolvedPath)) {
            return res.sendFile(resolvedPath);
        } else {
            return res.status(404).json({ success: false, message: 'Report file not found on storage server.' });
        }
    } catch (error) {
        console.error('Error serving report file:', error);
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// SEARCH API: Identifies patient by Phone or Name — scoped to hospital tenant
router.get('/search', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { term } = req.query;
        const safeTerm = (typeof term === 'string' ? term.trim() : '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regexTerm = safeTerm ? { $regex: safeTerm, $options: 'i' } : null;

        const hid = req.hospitalId || req.user.hospitalId;
        if (!isPlatformAdminUser(req.user) && !hid) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        let hFilter = {};
        if (hid) {
            const hIdStr = String(hid);
            const hIdObj = mongoose.Types.ObjectId.isValid(hIdStr) ? new mongoose.Types.ObjectId(hIdStr) : null;
            hFilter = {
                $or: [
                    { hospitalId: hIdStr },
                    ...(hIdObj ? [{ hospitalId: hIdObj }] : [])
                ]
            };
        }

        const Role = require('../models/role.model');
        const patientRoles = await Role.find({ name: { $regex: /^patient$/i } }).select('_id').lean();
        const patientRoleIds = ['patient', 'Patient', ...patientRoles.map(r => r._id), ...patientRoles.map(r => r._id.toString())];

        const patientRoleFilter = {
            $or: [
                { role: { $in: patientRoleIds } },
                { patientId: { $exists: true, $ne: null, $ne: '' } },
                { mrn: { $exists: true, $ne: null, $ne: '' } }
            ]
        };

        const queryAnd = [hFilter, patientRoleFilter];
        if (regexTerm) {
            queryAnd.push({
                $or: [
                    { phone: regexTerm },
                    { patientId: regexTerm },
                    { mrn: regexTerm },
                    { name: regexTerm }
                ]
            });
        }

        const patients = await MasterUser.find({ $and: queryAnd })
            .select('name phone patientId mrn uhid dob age gender city avatar')
            .sort({ createdAt: -1 })
            .limit(20)
            .lean();

        res.json({ success: true, data: patients });
    } catch (error) {
        console.error('[patient-search]', error.message);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// FULL HISTORY API: Chronological Timeline — scoped to hospital tenant
router.get('/:id/full-history', verifyToken, resolveTenant, auditLog('VIEW_PATIENT', (req) => ({ model: 'User', id: req.params.id })), async (req, res) => {
    try {
        const userId = req.params.id;
        const roleData = req.user._roleData;

        const allowedRoles = ['doctor', 'clinic doctor', 'nurse', 'superadmin', 'admin', 'reception', 'receptionist', 'lab', 'pharmacy', 'centraladmin', 'hospitaladmin'];
        const userRole = (req.user.role ? String(req.user.role) : '').toLowerCase();
        const dynRole = (roleData?.name || '').toLowerCase();
        
        // Ensure that explicit permissions are checked instead of just strictly hardcoded names
        const hasPermission = (req.user.permissions || []).includes('patient_view') || 
                              (req.user.permissions || []).includes('visit_diagnose') ||
                              (req.user._roleData?.permissions || []).includes('patient_view') ||
                              (req.user._roleData?.permissions || []).includes('visit_diagnose');

        const hasAccess = allowedRoles.includes(userRole) || allowedRoles.includes(dynRole) || hasPermission;

        if (!hasAccess && userRole !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'Unauthorized access to patient history' });
        }

        const isRestrictedRole = ['pharmacy', 'lab'].includes((roleData?.name || '').toLowerCase());

        // All clinical data is stored in master DB — hospitalId filter provides hospital isolation
        const ClinicalVisit = require('../models/clinicalVisit.model');
        const LabReport = require('../models/labReport.model');
        const PharmacyOrder = require('../models/pharmacyOrder.model');
        const Appointment = require('../models/appointment.model');

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && userId.length === 24;

        // Reject obviously invalid IDs early — prevents arbitrary string lookups
        if (!isObjectId && (!/^[A-Za-z0-9_-]{3,30}$/.test(userId))) {
            return res.status(400).json({ success: false, message: 'Invalid patient identifier' });
        }

        const idQuery = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        const effHid = req.hospitalId || req.user.hospitalId;
        if (!isPlatformAdminUser(req.user) && !effHid) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }
        let userQuery = idQuery;
        if (effHid) {
            userQuery = {
                $and: [
                    idQuery,
                    { hospitalId: effHid }
                ]
            };
        }
        
        let user = await MasterUser.findOne(userQuery).lean();
        let isClinicPatient = false;

        if (!user) {
            // Check if it's a ClinicPatient
            const ClinicPatient = require('../models/clinicPatient.model');
            const clinicIdQuery = isObjectId ? { _id: userId } : { $or: [{ patientUid: userId }, { patientId: userId }] };
            let clinicQuery = clinicIdQuery;
            if (req.user.hospitalId) {
                clinicQuery = {
                    $and: [
                        clinicIdQuery,
                        {
                            $or: [
                                { clinicId: req.user.hospitalId },
                                { clinicId: { $exists: false } },
                                { clinicId: null }
                            ]
                        }
                    ]
                };
            }
            
            const cp = await ClinicPatient.findOne(clinicQuery).lean();
            if (cp) {
                user = cp;
                isClinicPatient = true;
            }
        }

        if (!user) {
            return res.status(404).json({ success: false, message: 'Patient not found' });
        }

        // Ensure the endpoint works only with Clinic APIs when accessed by Clinic Doctor
        if (dynRole === 'clinic doctor' && !isClinicPatient) {
            return res.status(403).json({ success: false, message: 'Clinic Doctors can only access Clinic Patient history.' });
        }

        const realUserId = user._id;
        const patientIdStr = user.patientId || user.patientUid || userId;

        let department = req.query.department;

        // HARD ISOLATION: Scope all data to the staff's hospital
        const hid = req.user.hospitalId;
        const hFilter = hid ? { hospitalId: hid } : {};

        let visits = [];
        let labs = [];
        let pharmacies = [];
        let appointments = [];
        let plans = [];

        const idList = [realUserId];
        if (patientIdStr && String(patientIdStr) !== String(realUserId)) {
            idList.push(patientIdStr);
        }

        // Filter valid ObjectIds for ObjectId Mongoose fields to prevent CastErrors
        const objectIdList = idList.filter(id => mongoose.Types.ObjectId.isValid(id));

        if (isClinicPatient) {
            const TreatmentPlan = require('../models/treatmentPlan.model');
            // Clinic patients store appointments with clinicPatientId field
            let clinicApptQuery = { 
                $or: [
                    { clinicPatientId: { $in: objectIdList } }, 
                    { userId: { $in: objectIdList } }, 
                    { patientId: { $in: idList } }
                ], 
                ...hFilter 
            };
            // Removed department filtering to fetch all appointments across the hospital
            appointments = await Appointment.find(clinicApptQuery).lean();
            // Clinic treatment plans
            plans = await TreatmentPlan.find({ clinicPatientId: { $in: objectIdList }, ...hFilter }).lean();

            // Populate latest vitals fallback if patient document vitals are empty
            if (!user.vitals || !Object.values(user.vitals || {}).some(v => v !== '' && v !== null && v !== undefined)) {
                const latestApptWithVitals = appointments
                    .filter(a => a.vitals && (a.vitals.weight || a.vitals.height || a.vitals.bp || a.vitals.temperature || a.vitals.pulse))
                    .sort((a, b) => new Date(b.appointmentDate) - new Date(a.appointmentDate))[0];
                if (latestApptWithVitals) {
                    user.vitals = {
                        weight:          latestApptWithVitals.vitals.weight || '',
                        height:          latestApptWithVitals.vitals.height || '',
                        bmi:             latestApptWithVitals.vitals.bmi || '',
                        bloodPressure:   latestApptWithVitals.vitals.bp || latestApptWithVitals.vitals.bloodPressure || '',
                        pulse:           latestApptWithVitals.vitals.pulse || '',
                        temperature:     latestApptWithVitals.vitals.temperature || '',
                        spo2:            latestApptWithVitals.vitals.spo2 || '',
                        respiratoryRate: latestApptWithVitals.vitals.rr || latestApptWithVitals.vitals.respiratoryRate || '',
                        lastRecorded:    latestApptWithVitals.appointmentDate
                    };
                }
            }

            // Map ClinicPatient fields to look like User/fertilityProfile structure for frontend compatibility
            user.fertilityProfile = {
                address: user.address || '',
                bloodGroup: user.bloodGroup || '',
                allergies: user.allergies || '',
                chronicConditions: user.chronicConditions || '',
                medicalNotes: user.medicalNotes || '',
                vitals: {
                    weight:          user.vitals?.weight || '',
                    height:          user.vitals?.height || '',
                    bmi:             user.vitals?.bmi || '',
                    bloodPressure:   user.vitals?.bloodPressure || '',
                    pulse:           user.vitals?.pulse || '',
                    temperature:     user.vitals?.temperature || '',
                    spo2:            user.vitals?.spo2 || '',
                    respiratoryRate: user.vitals?.respiratoryRate || '',
                    lastRecorded:    user.vitals?.lastRecorded || null
                }
            };
        } else {
            // Hospital queries — Execute all 4 queries in parallel
            let visitQuery = { $or: [{ patientId: { $in: idList } }], ...hFilter };
            let labQuery = { $or: [{ userId: { $in: objectIdList } }, { patientId: { $in: idList } }], ...hFilter };
            let pharmaQuery = { $or: [{ userId: { $in: objectIdList } }, { patientId: { $in: idList } }], ...hFilter };
            let apptQuery = { $or: [{ userId: { $in: objectIdList } }, { patientId: { $in: idList } }], ...hFilter };

            [appointments, visits, labs, pharmacies] = await Promise.all([
                Appointment.find(apptQuery).lean(),
                ClinicalVisit.find(visitQuery).lean(),
                LabReport.find(labQuery).lean(),
                PharmacyOrder.find(pharmaQuery).lean()
            ]);
        }

        let timeline = [];

        visits.forEach(v => {
            let summary = {
                primaryComplaint: v.intake?.chiefComplaint || 'No complaint recorded',
                doctorSeen: v.doctorConsultation?.doctorId || 'Pending',
                outcome: Array.isArray(v.doctorConsultation?.diagnosis) ? v.doctorConsultation.diagnosis.join(', ') : (v.doctorConsultation?.diagnosis || 'Processing')
            };
            let item = { type: 'clinicalVisit', date: v.visitDate || v.createdAt, data: v, summary };
            if (isRestrictedRole && item.data.doctorConsultation) {
                delete item.data.doctorConsultation.clinicalNotes;
            }
            timeline.push(item);
        });

        labs.forEach(l => timeline.push({ type: 'labReport', date: l.createdAt, data: l }));
        pharmacies.forEach(p => timeline.push({ type: 'pharmacyOrder', date: p.createdAt, data: p }));
        appointments.forEach(a => timeline.push({ type: 'appointment', date: a.appointmentDate, data: a }));

        (plans || []).forEach(tp => {
            timeline.push({
                type: 'treatmentPlan',
                date: tp.createdAt || new Date(),
                data: {
                    title: tp.title || 'Untitled Plan',
                    description: tp.description || '',
                    totalAmount: tp.totalAmount || 0,
                    totalPaid: tp.totalPaid || 0,
                    pendingBalance: tp.pendingBalance || 0,
                    status: tp.status || 'Draft',
                    visits: tp.visits || []
                }
            });
        });

        timeline.sort((a, b) => new Date(b.date) - new Date(a.date));

        let insurancePolicies = [];
        if (!isClinicPatient && user?._id) {
            try {
                const PatientInsurancePolicy = require('../models/patientInsurancePolicy.model');
                const policyHospitalId = req.user.hospitalId || user.hospitalId;
                if (policyHospitalId) {
                    insurancePolicies = await PatientInsurancePolicy.find({
                        hospitalId: policyHospitalId,
                        patientId: user._id,
                        isActive: true
                    }).sort({ isPrimary: -1, updatedAt: -1 }).lean();
                }
            } catch (pErr) {
                console.warn('[full-history-policies]', pErr.message);
            }
        }

        res.json({ success: true, user, timeline, insurancePolicies });
    } catch (error) {
        console.error("CRITICAL PROFILE ROUTE TRACE:", error.message);
        return res.status(500).json({ success: false, message: 'Failed to retrieve patient profile' });
    }
});

// ─── CONSENT FORM MANAGEMENT ─────────────────────────────────────────────────
const multer = require('multer');
const consentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
            cb(null, true);
        } else {
            cb(new Error('Only images and PDFs are allowed'), false);
        }
    }
});

// POST /api/patients/:id/consent — Upload a consent form
router.post('/:id/consent', verifyToken, resolveTenant, consentUpload.single('consentFile'), async (req, res) => {
    try {
        const userId = req.params.id;
        const hid = req.hospitalId || req.user.hospitalId;
        if (!isPlatformAdminUser(req.user) && !hid) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;
        const idFilter = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        const userQuery = hid ? { $and: [idFilter, { hospitalId: hid }] } : idFilter;

        const user = await MasterUser.findOne(userQuery);
        if (!user) return res.status(404).json({ success: false, message: 'Patient not found' });

        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        const validateFileType = require('../utils/validateFileType');
        const typeErr = await validateFileType(req.file, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
        if (typeErr) {
            return res.status(400).json({ success: false, message: typeErr });
        }

        const safeOriginalName = path.basename(req.file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
        const imagekit = require('../utils/imagekit');
        const result = await imagekit.upload({
            file: req.file.buffer,
            fileName: `consent_${userId}_${Date.now()}_${safeOriginalName}`,
            folder: '/consent-forms',
            hospitalId: req.hospitalId || req.user?.hospitalId || user.hospitalId,
            category: 'consent-forms',
            contentType: req.file.mimetype,
            tags: ['consent', req.file.mimetype]
        });

        const consentEntry = {
            fileName: safeOriginalName,
            title: req.body.procedureName || req.body.title || req.file.originalname,
            consentType: req.body.consentType || 'GENERAL_ADMISSION',
            procedureName: req.body.procedureName || '',
            doctorName: req.body.doctorName || '',
            witnessName: req.body.witnessName || '',
            witnessRelation: req.body.witnessRelation || 'Self',
            witnessPhone: req.body.witnessPhone || '',
            notes: req.body.notes || '',
            url: result.url,
            fileId: result.fileId,
            storageKey: result.storageKey,
            storageProvider: result.storageProvider,
            mimeType: req.file.mimetype,
            uploadedAt: new Date(),
            uploadedBy: req.user.name || req.user.username || 'Nurse Staff',
            uploadedByRole: req.user.role || 'Nurse'
        };

        if (!user.fertilityProfile) user.fertilityProfile = {};
        if (!Array.isArray(user.fertilityProfile.consentForms)) {
            user.fertilityProfile.consentForms = [];
        }
        user.fertilityProfile.consentForms.push(consentEntry);
        user.markModified('fertilityProfile');
        await user.save();

        res.json({ success: true, message: 'Consent form uploaded successfully', consent: consentEntry });
    } catch (error) {
        console.error('[consent-upload]', error.message);
        res.status(500).json({ success: false, message: 'Upload failed' });
    }
});

// GET /api/patients/:id/consent — Fetch consent forms
router.get('/:id/consent', verifyToken, resolveTenant, async (req, res) => {
    try {
        const userId = req.params.id;
        const hid = req.hospitalId || req.user.hospitalId;
        if (!isPlatformAdminUser(req.user) && !hid) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;
        const idFilter = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        const userQuery = hid ? { $and: [idFilter, { hospitalId: hid }] } : idFilter;

        const user = await MasterUser.findOne(userQuery).lean();
        if (!user) return res.status(404).json({ success: false, message: 'Patient not found' });

        const consentForms = user.fertilityProfile?.consentForms || [];
        res.json({ success: true, consentForms });
    } catch (error) {
        console.error('[consent-fetch]', error.message);
        res.status(500).json({ success: false, message: 'Failed to fetch consent forms' });
    }
});

// DELETE /api/patients/:id/consent/:index — Delete a consent form (FINDING-07 Remediation)
router.delete('/:id/consent/:index', verifyToken, resolveTenant, async (req, res) => {
    try {
        const userId = req.params.id;
        const index = parseInt(req.params.index, 10);
        const { fileId } = req.body || {};

        const effectiveHospitalId = req.hospitalId || req.user?.hospitalId;
        const isCentral = req.user?.role === 'centraladmin' || req.user?.role === 'superadmin';

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;
        const userQuery = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        const user = await MasterUser.findOne(userQuery);
        if (!user) return res.status(404).json({ success: false, message: 'Patient not found' });

        // Security Control (FINDING-07): Enforce tenant boundary
        if (!isCentral && effectiveHospitalId && user.hospitalId && String(user.hospitalId) !== String(effectiveHospitalId)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Patient belongs to another hospital facility.'
            });
        }

        if (!user.fertilityProfile || !Array.isArray(user.fertilityProfile.consentForms)) {
            return res.status(404).json({ success: false, message: 'No consent forms found' });
        }

        let removed = null;
        if (!isNaN(index) && index >= 0 && index < user.fertilityProfile.consentForms.length) {
            removed = user.fertilityProfile.consentForms.splice(index, 1)[0];
        } else if (fileId) {
            const idx = user.fertilityProfile.consentForms.findIndex(c => c.fileId === fileId || c._id?.toString() === fileId);
            if (idx !== -1) removed = user.fertilityProfile.consentForms.splice(idx, 1)[0];
        }

        if (!removed) {
            return res.status(404).json({ success: false, message: 'Consent form not found' });
        }

        user.markModified('fertilityProfile');
        await user.save();

        if (removed.storageKey || removed.fileId) {
            try {
                const imagekit = require('../utils/imagekit');
                await imagekit.deleteFile(removed.storageKey || removed.fileId);
            } catch (ikErr) {
                console.warn('[consent-ik-delete]', ikErr.message);
            }
        }

        res.json({ success: true, message: 'Consent form deleted successfully', consentForms: user.fertilityProfile.consentForms });
    } catch (error) {
        console.error('[consent-delete]', error.message);
        res.status(500).json({ success: false, message: 'Failed to delete consent form' });
    }
});

// POST /api/patients/:id/documents — Upload a general document (lab report, scan, etc.)
router.post('/:id/documents', verifyToken, resolveTenant, consentUpload.single('document'), async (req, res) => {
    try {
        const userId = req.params.id;
        const hid = req.user.hospitalId;

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;
        const userQuery = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        if (hid) userQuery.hospitalId = hid;

        const user = await MasterUser.findOne(userQuery);
        if (!user) return res.status(404).json({ success: false, message: 'Patient not found' });

        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        const imagekit = require('../utils/imagekit');
        const result = await imagekit.upload({
            file: req.file.buffer,
            fileName: `doc_${userId}_${Date.now()}_${req.file.originalname}`,
            folder: '/patient-documents',
            hospitalId: hid || req.hospitalId || user.hospitalId,
            category: 'patient-documents',
            contentType: req.file.mimetype,
            tags: ['patient-document', req.file.mimetype]
        });

        let extractedText = '';
        if (req.file.mimetype === 'application/pdf' || /\.pdf$/i.test(req.file.originalname || '')) {
            try {
                const pdfParse = require('pdf-parse');
                let pageNum = 0;
                const parsed = await pdfParse(req.file.buffer, {
                    pagerender: (pageData) => pageData.getTextContent().then((tc) => {
                        pageNum += 1;
                        let lastY;
                        let text = '';
                        for (const item of tc.items) {
                            if (lastY === item.transform[5] || !lastY) {
                                text += item.str + ' ';
                            } else {
                                text += '\n' + item.str + ' ';
                            }
                            lastY = item.transform[5];
                        }
                        return `\n<<<PAGE:${pageNum}>>>\n` + text;
                    })
                });
                extractedText = String(parsed?.text || '').trim();
            } catch (pdfErr) {
                console.warn('[document-upload PDF extract warning]:', pdfErr.message);
            }
        }

        const docEntry = {
            fileName: req.file.originalname,
            docType: req.body.docType || 'General',
            url: result.url,
            fileId: result.fileId,
            storageKey: result.storageKey,
            storageProvider: result.storageProvider,
            mimeType: req.file.mimetype,
            uploadedAt: new Date(),
            uploadedBy: req.user.name || req.user._id,
            extractedText
        };

        if (!user.fertilityProfile) user.fertilityProfile = {};
        if (!Array.isArray(user.fertilityProfile.documents)) {
            user.fertilityProfile.documents = [];
        }
        user.fertilityProfile.documents.push(docEntry);
        user.markModified('fertilityProfile');
        await user.save();

        res.json({ success: true, message: 'Document uploaded', document: docEntry });
    } catch (error) {
        console.error('[document-upload] ERROR:', error.message);
        res.status(500).json({ success: false, message: 'Upload failed' });
    }
});

// GET /api/patients/:id/documents — Fetch all uploaded documents (audited)
router.get('/:id/documents', verifyToken, resolveTenant, auditLog('VIEW_PATIENT', (req) => ({ model: 'User', id: req.params.id })), async (req, res) => {
    try {
        const userId = req.params.id;
        const hid = req.hospitalId || req.user.hospitalId;
        if (!isPlatformAdminUser(req.user) && !hid) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;
        const idFilter = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        const userQuery = hid ? { $and: [idFilter, { hospitalId: hid }] } : idFilter;

        const user = await MasterUser.findOne(userQuery).lean();
        if (!user) return res.status(404).json({ success: false, message: 'Patient not found' });

        const fp = user.fertilityProfile || {};
        const baseDocs = Array.isArray(fp.documents) ? fp.documents : [];
        const prevReports = Array.isArray(fp.previousReports) ? fp.previousReports.map(r => ({
            fileName: r.fileName || r.name || 'Medical Report',
            docType: r.docType || 'Medical Report',
            url: r.url || r.fileUrl || r.filename,
            uploadedAt: r.date || r.uploadedAt || user.updatedAt || new Date(),
            fileId: r.fileId || r._id || null,
            uploadedBy: r.uploadedBy || 'Doctor'
        })) : [];
        const doctorReports = Array.isArray(fp.reports) ? fp.reports.map(r => ({
            fileName: r.name || r.fileName || 'Medical Report',
            docType: r.docType || 'Medical Report',
            url: r.url || r.fileUrl || (r.filename ? ((r.filename || '').startsWith('http') ? r.filename : `/api/patients/reports/${encodeURIComponent(r.filename)}`) : null),
            uploadedAt: r.uploadedAt || r.date || new Date(),
            fileId: r.fileId || r._id || null,
            uploadedBy: r.uploadedBy || 'Doctor'
        })) : [];

        let department = req.query.department;

        let deptApptIds = [];
        const Appointment = require('../models/appointment.model');
        let apptQuery = { $or: [{ userId: userId }, { patientId: userId }], hospitalId: hid };
        
        // Removed department filtering to fetch all appointments across the hospital
        
        const appts = await Appointment.find(apptQuery).lean();
        deptApptIds = appts.map(a => a._id);

        // Also check if any LabReports exist with fileUrl
        const LabReport = require('../models/labReport.model');
        let labQuery = { $or: [{ userId: userId }, { patientId: userId }] };
        if (hid) labQuery.hospitalId = hid;
        // Removed labQuery.appointmentId filtering to fetch all lab reports
        const labReports = await LabReport.find({ ...labQuery, 'data.fileUrl': { $ne: null } }).lean();
        const labDocs = labReports.map(l => ({
            fileName: l.data?.reportName || l.data?.testName || 'Lab Investigation Report',
            docType: 'Lab Report',
            url: l.data.fileUrl,
            uploadedAt: l.createdAt,
            fileId: l._id,
            uploadedBy: 'Lab'
        }));

        const allCombined = [...baseDocs, ...prevReports, ...doctorReports, ...labDocs];
        
        // Strictly isolate documents by department if requested - removed to fetch all documents
        const filteredCombined = allCombined.filter(doc => {
            return true;
        });

        const seen = new Set();
        const documents = [];
        for (const doc of filteredCombined) {
            const key = doc.url || doc.fileName;
            if (key && !seen.has(key)) {
                seen.add(key);
                documents.push(doc);
            }
        }

        documents.sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));

        res.json({ success: true, documents });
    } catch (error) {
        console.error('[documents-fetch]', error.message);
        res.status(500).json({ success: false, message: 'Failed to fetch documents' });
    }
});

// DELETE /api/patients/:id/documents/:index — Delete a general document
router.delete('/:id/documents/:index', verifyToken, resolveTenant, async (req, res) => {
    try {
        const userId = req.params.id;
        const index = parseInt(req.params.index, 10);
        const { fileId, url, fileName } = req.body || {};

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;
        const userQuery = isObjectId ? { _id: userId } : { $or: [{ patientId: userId }, { mrn: userId }] };
        const user = await MasterUser.findOne(userQuery);
        if (!user) return res.status(404).json({ success: false, message: 'Patient not found' });

        if (!user.fertilityProfile) user.fertilityProfile = {};
        const fp = user.fertilityProfile;
        let removed = null;
        let modified = false;

        // Helper to match an item against fileId, url, or fileName
        const isMatch = (item) => {
            if (!item) return false;
            if (fileId && (item.fileId === fileId || item._id?.toString() === fileId)) return true;
            if (url && (item.url === url || item.fileUrl === url || item.filename === url)) return true;
            if (fileName && (item.fileName === fileName || item.name === fileName)) return true;
            return false;
        };

        // 1. Check fertilityProfile.documents
        if (Array.isArray(fp.documents)) {
            if (!isNaN(index) && index >= 0 && index < fp.documents.length && (!fileId && !url)) {
                removed = fp.documents.splice(index, 1)[0];
                modified = true;
            } else {
                const idx = fp.documents.findIndex(isMatch);
                if (idx !== -1) {
                    removed = fp.documents.splice(idx, 1)[0];
                    modified = true;
                }
            }
        }

        // 2. Check fertilityProfile.previousReports
        if (Array.isArray(fp.previousReports)) {
            const idx = fp.previousReports.findIndex(isMatch);
            if (idx !== -1) {
                if (!removed) removed = fp.previousReports[idx];
                fp.previousReports.splice(idx, 1);
                modified = true;
            }
        }

        // 3. Check fertilityProfile.reports
        if (Array.isArray(fp.reports)) {
            const idx = fp.reports.findIndex(isMatch);
            if (idx !== -1) {
                if (!removed) removed = fp.reports[idx];
                fp.reports.splice(idx, 1);
                modified = true;
            }
        }

        // 4. Check LabReport (scoped to hospital)
        const LabReport = require('../models/labReport.model');
        const delHospId = req.hospitalId || req.user?.hospitalId || user?.hospitalId || null;
        const delHospScope = delHospId ? { hospitalId: delHospId } : {};
        if (fileId && fileId.length === 24) {
            const lab = await LabReport.findOne({ _id: fileId, ...delHospScope });
            if (lab) {
                if (!removed) removed = { fileId: lab._id, url: lab.data?.fileUrl };
                await LabReport.findOneAndDelete({ _id: fileId, ...delHospScope });
                modified = true;
            }
        } else if (url) {
            const lab = await LabReport.findOne({ 'data.fileUrl': url, ...delHospScope });
            if (lab) {
                if (!removed) removed = { fileId: lab._id, url: lab.data?.fileUrl };
                await LabReport.findOneAndDelete({ _id: lab._id, ...delHospScope });
                modified = true;
            }
        }

        if (!modified && !removed) {
            return res.status(404).json({ success: false, message: 'Document not found' });
        }

        if (modified) {
            user.markModified('fertilityProfile');
            await user.save();
        }

        if (removed && (removed.storageKey || removed.fileId)) {
            try {
                const imagekit = require('../utils/imagekit');
                await imagekit.deleteFile(removed.storageKey || removed.fileId);
            } catch (ikErr) {
                console.warn('[document-ik-delete]', ikErr.message);
            }
        }

        // Return updated unified documents
        const baseDocs = Array.isArray(fp.documents) ? fp.documents : [];
        const prevReports = Array.isArray(fp.previousReports) ? fp.previousReports.map(r => ({
            fileName: r.fileName || r.name || 'Medical Report',
            docType: r.docType || 'Medical Report',
            url: r.url || r.fileUrl || r.filename,
            uploadedAt: r.date || r.uploadedAt || user.updatedAt || new Date(),
            fileId: r.fileId || r._id || null,
            uploadedBy: r.uploadedBy || 'Doctor'
        })) : [];
        const doctorReports = Array.isArray(fp.reports) ? fp.reports.map(r => ({
            fileName: r.name || r.fileName || 'Medical Report',
            docType: r.docType || 'Medical Report',
            url: r.url || r.fileUrl || (r.filename ? ((r.filename || '').startsWith('http') ? r.filename : `/api/patients/reports/${encodeURIComponent(r.filename)}`) : null),
            uploadedAt: r.uploadedAt || r.date || new Date(),
            fileId: r.fileId || r._id || null,
            uploadedBy: r.uploadedBy || 'Doctor'
        })) : [];

        const hid = req.user.hospitalId;
        const labQuery = { $or: [{ userId: userId }, { patientId: userId }] };
        if (hid) labQuery.hospitalId = hid;
        const labReports = await LabReport.find({ ...labQuery, 'data.fileUrl': { $ne: null } }).lean();
        const labDocs = labReports.map(l => ({
            fileName: l.data?.reportName || l.data?.testName || 'Lab Investigation Report',
            docType: 'Lab Report',
            url: l.data.fileUrl,
            uploadedAt: l.createdAt,
            fileId: l._id,
            uploadedBy: 'Lab'
        }));

        const allCombined = [...baseDocs, ...prevReports, ...doctorReports, ...labDocs];
        
        // Strictly isolate documents by department if requested (optional for DELETE response but consistent) - removed
        const department = req.query.department || '';
        const deptApptIdsStr = req.query.deptApptIds ? req.query.deptApptIds.split(',') : [];

        const filteredCombined = allCombined.filter(doc => {
            return true;
        });

        const seen = new Set();
        const documents = [];
        for (const doc of filteredCombined) {
            const key = doc.url || doc.fileName;
            if (key && !seen.has(key)) {
                seen.add(key);
                documents.push(doc);
            }
        }
        documents.sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));

        res.json({ success: true, message: 'Document deleted successfully', documents });
    } catch (error) {
        console.error('[document-delete]', error.message);
        res.status(500).json({ success: false, message: 'Failed to delete document' });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// FAMILY HEALTH TREE — CRUD ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════
const FamilyMember = require('../models/familyMember.model');

// GET /:id/family — Get all family members for a patient
router.get('/:id/family', verifyToken, resolveTenant, async (req, res) => {
    try {
        const patientId = req.params.id;
        const hospitalId = req.hospitalId || req.user.hospitalId || req.user.clinicId;
        if (!isPlatformAdminUser(req.user) && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const idList = [patientId];
        const user = await MasterUser.findOne({
            $or: [{ _id: patientId }, { patientId }, { mrn: patientId }],
            ...(hospitalId ? { hospitalId } : {})
        }).select('_id patientId').lean().catch(() => null);
        if (user) {
            idList.push(String(user._id));
            if (user.patientId) idList.push(user.patientId);
        }

        const members = await FamilyMember.find({
            patientId: { $in: idList },
            ...(hospitalId ? { hospitalId } : {})
        }).sort({ generation: 1, name: 1 }).lean();

        res.json({ success: true, data: members });
    } catch (error) {
        console.error('[family-get]', error.message);
        res.status(500).json({ success: false, message: 'Failed to fetch family members' });
    }
});

// POST /:id/family — Add a new family member
router.post('/:id/family', verifyToken, resolveTenant, async (req, res) => {
    try {
        const patientId = req.params.id;
        let hospitalId = req.hospitalId || req.user.hospitalId || req.user.clinicId;
        if (!isPlatformAdminUser(req.user) && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        if (!hospitalId) {
            const user = await MasterUser.findOne({ $or: [{ _id: patientId }, { patientId }, { mrn: patientId }] }).select('hospitalId clinicId').lean().catch(() => null);
            if (user) {
                hospitalId = user.hospitalId || user.clinicId;
            }
        }

        const {
            name, relationship, generation, gender, dob, age, bloodGroup,
            isAlive, medicalConditions, lifestyle, phone, address, occupation,
            notes, linkedPatientId
        } = req.body;

        if (!name || !relationship) {
            return res.status(400).json({ success: false, message: 'Name and relationship are required' });
        }

        // Auto-compute isAffected from medical conditions
        const isAffected = Array.isArray(medicalConditions) && medicalConditions.length > 0;

        const member = await FamilyMember.create({
            patientId,
            hospitalId: hospitalId || null,
            linkedPatientId: linkedPatientId || null,
            name,
            relationship,
            generation: generation ?? 0,
            gender: gender || 'Male',
            dob: dob || null,
            age: age || null,
            bloodGroup: bloodGroup || '',
            isAlive: isAlive !== false,
            isAffected,
            medicalConditions: medicalConditions || [],
            lifestyle: lifestyle || {},
            phone: phone || '',
            address: address || '',
            occupation: occupation || '',
            notes: notes || ''
        });

        res.status(201).json({ success: true, data: member });
    } catch (error) {
        console.error('[family-add]', error.message);
        if (error.name === 'ValidationError') {
            return res.status(400).json({ success: false, message: error.message });
        }
        res.status(500).json({ success: false, message: 'Failed to add family member' });
    }
});

// PUT /:id/family/:memberId — Update a family member
router.put('/:id/family/:memberId', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { id: patientId, memberId } = req.params;
        const hospitalId = req.hospitalId || req.user.hospitalId || req.user.clinicId;
        if (!isPlatformAdminUser(req.user) && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const updateData = { ...req.body };
        // Auto-compute isAffected
        if (Array.isArray(updateData.medicalConditions)) {
            updateData.isAffected = updateData.medicalConditions.length > 0;
        }

        const idList = [patientId];
        const user = await MasterUser.findOne({
            $or: [{ _id: patientId }, { patientId }, { mrn: patientId }],
            ...(hospitalId ? { hospitalId } : {})
        }).select('_id patientId').lean().catch(() => null);
        if (user) {
            idList.push(String(user._id));
            if (user.patientId) idList.push(user.patientId);
        }

        const member = await FamilyMember.findOneAndUpdate(
            {
                _id: memberId,
                patientId: { $in: idList },
                ...(hospitalId ? { hospitalId } : {})
            },
            { $set: updateData },
            { new: true, runValidators: true }
        );

        if (!member) {
            return res.status(404).json({ success: false, message: 'Family member not found' });
        }

        res.json({ success: true, data: member });
    } catch (error) {
        console.error('[family-update]', error.message);
        if (error.name === 'ValidationError') {
            return res.status(400).json({ success: false, message: error.message });
        }
        res.status(500).json({ success: false, message: 'Failed to update family member' });
    }
});

// DELETE /:id/family/:memberId — Delete a family member
router.delete('/:id/family/:memberId', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { id: patientId, memberId } = req.params;
        const hospitalId = req.hospitalId || req.user.hospitalId || req.user.clinicId;
        if (!isPlatformAdminUser(req.user) && !hospitalId) {
            return res.status(403).json({ success: false, message: 'Hospital context required' });
        }

        const idList = [patientId];
        const user = await MasterUser.findOne({
            $or: [{ _id: patientId }, { patientId }, { mrn: patientId }],
            ...(hospitalId ? { hospitalId } : {})
        }).select('_id patientId').lean().catch(() => null);
        if (user) {
            idList.push(String(user._id));
            if (user.patientId) idList.push(user.patientId);
        }

        const result = await FamilyMember.findOneAndDelete({
            _id: memberId,
            patientId: { $in: idList },
            ...(hospitalId ? { hospitalId } : {})
        });

        if (!result) {
            return res.status(404).json({ success: false, message: 'Family member not found' });
        }

        res.json({ success: true, message: 'Family member deleted successfully' });
    } catch (error) {
        console.error('[family-delete]', error.message);
        res.status(500).json({ success: false, message: 'Failed to delete family member' });
    }
});

module.exports = router;