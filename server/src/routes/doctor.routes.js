const express = require('express');
const router = express.Router();
const multer = require('multer');
const Appointment = require('../models/appointment.model');
const Doctor = require('../models/doctor.model');
const User = require('../models/user.model'); // Need User model to update profile
const Lab = require('../models/lab.model');
const LabReport = require('../models/labReport.model');
const {
    syncPrescribedTestsToLmsOrder,
    resolveHospitalTestPrice,
    sortCatalogTestsForTenant,
    matchCatalogTest
} = require('../services/lmsOrderSync.service');
const Inventory = require('../models/inventory.model');
const PharmacyOrder = require('../models/pharmacyOrder.model');
const Notification = require('../models/notification.model');
const { verifyToken } = require('../middleware/auth.middleware');
const { requireTenant } = require('../middleware/tenantMiddleware');
const { getTenantModels } = require('../db/tenantModels');
const validateFileType = require('../utils/validateFileType');
const imagekit = require('../utils/imagekit');
const ClinicPatient = require('../models/clinicPatient.model');
const doctorOpdCtrl = require('../controllers/doctorOpd.controller');
const appointmentQuotaService = require('../services/appointmentQuota.service');
const { PACIFIC_DEMO_HOSPITAL_ID } = require('../config/pacificDemoConfig');
const hipAutoHook = require('../modules/abdmHip/hipAutoHook.service');
const {
    getClinicalActorContext,
    hasVitalsKeys,
    stripVitalsKeys,
    hasActualVitalsChange,
} = require('../utils/clinicalAuthorization');
const {
    VaccinationRecord: MasterVaccinationRecord,
    computeDueDateFromStart,
    computeNextDueDateFromInterval
} = require('../models/vaccinationRecord.model');
const { toIstDayNumber } = require('../services/vaccinationCron.service');

const normalizeVaccineKey = (name) => String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();

const ALLOWED_MIMES = ['image/jpeg', 'image/png', 'application/pdf'];
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (ALLOWED_MIMES.includes(file.mimetype)) cb(null, true);
        else cb(new Error('Only JPEG, PNG and PDF allowed'), false);
    },
});

// --- HELPER ---
const requireClinicalStaff = (req, res, next) => {
    requireTenant(req, res, () => {
        const roleStr = (req.user?._roleData?.name || req.user?.role || '').toString().toLowerCase();
        if (roleStr === 'patient') {
            return res.status(403).json({ success: false, message: 'Access denied: Clinical staff authorization required.' });
        }
        next();
    });
};

const getDoctorQuery = async (userId, hospitalId) => {
    if (!hospitalId) return { _id: null };
    try {
        let doctorProfile = await Doctor.findOne({ userId, hospitalId });

        if (!doctorProfile) {
            const docUser = await User.findOne({ _id: userId, hospitalId }).select('email').lean();
            if (docUser?.email) {
                doctorProfile = await Doctor.findOne({
                    hospitalId,
                    email: docUser.email.toLowerCase().trim()
                });
            }
        }

        const query = { $or: [{ doctorUserId: userId }], hospitalId };
        if (doctorProfile) {
            query.$or.push({ doctorId: doctorProfile._id });
        }
        return query;
    } catch (error) {
        return { doctorUserId: userId, hospitalId };
    }
};

// 1. GET Unique Patients
// (Moved below)

// 0. GET ALL DOCTORS (Public)
router.get('/', async (req, res) => {
    try {
        const { serviceId, department } = req.query;
        let query = {};

        // If serviceId filter is provided
        if (serviceId) {
            query.services = serviceId;
        }

        // If department filter is provided (case-insensitive trimmed match)
        if (department && String(department).trim()) {
            const escapedDept = String(department).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            query.departments = { $regex: new RegExp(`^\\s*${escapedDept}\\s*$`, 'i') };
        }

        let hospitalIdFilter = req.query.hospitalId || null;

        // Force hospitalIdFilter to match user token's hospitalId if authenticated (staff/patient)
        if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
            try {
                const token = req.headers.authorization.split(' ')[1];
                const jwt = require('jsonwebtoken');
                const { JWT_SECRET: _jwtSecret } = require('../config/jwt');
                const decoded = jwt.verify(token, _jwtSecret);
                if (decoded.hospitalId) {
                    hospitalIdFilter = decoded.hospitalId;
                }
            } catch (err) {
                // Ignore gracefully for public guests
            }
        }

        // Fall back to middleware-resolved custom domain / subdomain tenant if still unset
        if (!hospitalIdFilter && req.tenant?._id) {
            hospitalIdFilter = req.tenant._id;
        }

        // Apply absolute hospital isolation filter if requested or inferred
        if (hospitalIdFilter) {
            query.hospitalId = hospitalIdFilter;
        }

        // Filter by Active status (matches true/Active and undefined fields in pre-existing records)
        query.status = { $ne: 'Inactive' };
        // Filter by availability (matches true/available and undefined fields in pre-existing records)
        query.isAvailable = { $ne: false };

        const doctors = await Doctor.find(query)
            .populate('userId', 'name email phone role')
            .select('name specialty services availability consultationFee image bio userId departments status isAvailable')
            .sort({ name: 1 })
            .lean();

        res.json({ success: true, doctors });
    } catch (error) {
        console.error('Get doctors error:', error);
        res.status(500).json({ success: false, message: 'Error fetching doctors' });
    }
});

// 1. GET Unique Patients (Optimized Lean Projection)
router.get('/patients', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        if (req.query.search || req.query.query || req.query.q || req.query.page || req.query.limit || req.query.all === 'true') {
            return doctorOpdCtrl.searchPatients(req, res);
        }
        const doctorUserId = req.user.id || req.user.userId;
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const query = await getDoctorQuery(doctorUserId, hospitalId);
        const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;

        let appointments = await Appointment.find(query)
            .select('userId patientId appointmentDate')
            .populate('userId', 'name email phone patientId fertilityProfile')
            .sort({ appointmentDate: -1 })
            .lean();
        if (appointments.length === 0 && tenantModels?.Appointment) {
            appointments = await tenantModels.Appointment.find(query)
                .select('userId patientId appointmentDate')
                .populate('userId', 'name email phone patientId fertilityProfile')
                .sort({ appointmentDate: -1 })
                .lean();
        }

        const uniquePatients = {};
        for (let i = 0; i < appointments.length; i++) {
            const app = appointments[i];
            if (app.userId && app.userId._id) {
                const pid = String(app.userId._id);
                if (!uniquePatients[pid]) {
                    uniquePatients[pid] = {
                        _id: pid,
                        patientId: app.userId.patientId || app.patientId,
                        name: app.userId.name,
                        phone: app.userId.phone,
                        lastVisit: app.appointmentDate,
                        profile: app.userId.fertilityProfile
                    };
                }
            }
        }
        res.json({ success: true, patients: Object.values(uniquePatients) });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching patients' });
    }
});

// 1b. GET Full Patient Profile (comprehensive data)
router.get('/patients/:patientId/full-profile', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        const { patientId } = req.params;
        const hid = req.hospitalId || req.user.hospitalId;

        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(patientId) && patientId.length === 24;

        // Get patient info — scope to hospital
        const patientQuery = isObjectId ? { _id: patientId } : { patientId: patientId };
        if (hid) patientQuery.hospitalId = hid;
        let patient = await User.findOne(patientQuery).lean();

        let isClinicPatient = false;
        if (!patient) {
            // Check if it's a ClinicPatient
            const ClinicPatient = require('../models/clinicPatient.model');
            const clinicQuery = isObjectId ? { _id: patientId } : { patientUid: patientId };
            if (hid) clinicQuery.clinicId = hid;
            patient = await ClinicPatient.findOne(clinicQuery).lean();
            if (patient) isClinicPatient = true;
        }

        if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });

        let appointments = [];
        let labReports = [];
        let pharmacyOrders = [];

        if (isClinicPatient) {
            // Clinic patient queries
            const Appointment = require('../models/appointment.model');
            appointments = await Appointment.find({ clinicPatientId: patient._id, ...(hid ? { hospitalId: hid } : {}) })
                .populate('doctorId', 'name specialty')
                .sort({ appointmentDate: -1 })
                .lean();
        } else {
            // Scope all sub-queries to hospital
            const apptQ = { userId: patientId };
            const labQ = { userId: patientId };
            const rxQ = { $or: [{ userId: patientId }, { patientId: patientId }] };
            if (hid) {
                apptQ.hospitalId = hid;
                labQ.hospitalId = hid;
                rxQ.hospitalId = hid;
            }

            [appointments, labReports, pharmacyOrders] = await Promise.all([
                Appointment.find(apptQ).populate('doctorId', 'name specialty').sort({ appointmentDate: -1 }).lean(),
                LabReport.find(labQ).sort({ createdAt: -1 }).lean(),
                PharmacyOrder.find(rxQ).sort({ createdAt: -1 }).lean()
            ]);
        }

        res.json({
            success: true,
            patient: {
                _id: patient._id,
                name: patient.name,
                email: patient.email,
                phone: patient.phone,
                patientId: patient.patientId,
                dob: patient.dob,
                gender: patient.gender,
                bloodGroup: patient.bloodGroup,
                address: patient.address,
                city: patient.city,
                avatar: patient.avatar,
                aadhaarNumber: patient.aadhaarNumber,
                isAadhaarVerified: patient.isAadhaarVerified,
                fertilityProfile: patient.fertilityProfile || {},
                createdAt: patient.createdAt
            },
            appointments,
            labReports,
            pharmacyOrders
        });
    } catch (error) {
        console.error('Full profile error:', error);
        res.status(500).json({ success: false, message: 'Error fetching patient profile' });
    }
});

// 2. NEW: Update Patient Profile (Intake Data) — enforces Nurse-Only Vitals recording
router.put('/patients/:patientId/profile', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        const { patientId } = req.params;
        const rawUpdates = req.body || {};
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const actor = getClinicalActorContext(req.user);

        if (!actor.isClinicalProfileEditor) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Clinical staff authorization required.'
            });
        }
        if (!hospitalId && !actor.isSuperAdmin) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Facility context missing.'
            });
        }

        const mongoose = require('mongoose');
        const Appointment = require('../models/appointment.model');
        const isObjectId = mongoose.Types.ObjectId.isValid(patientId) && patientId.length === 24;

        // Verify patient belongs to same hospital
        let user = null;
        if (isObjectId) {
            const findQuery = { _id: patientId };
            if (hospitalId) findQuery.hospitalId = hospitalId;
            user = await User.findOne(findQuery);
        } else {
            const findQuery = { patientId };
            if (hospitalId) findQuery.hospitalId = hospitalId;
            user = await User.findOne(findQuery);
        }

        const incomingHasVitals = hasVitalsKeys(rawUpdates);

        if (user) {
            let updates = rawUpdates;
            let hasVitalsMutation = actor.isNurse && incomingHasVitals;

            if (!actor.isNurse && incomingHasVitals) {
                const apptQuery = { userId: user._id };
                if (hospitalId || user.hospitalId) apptQuery.hospitalId = hospitalId || user.hospitalId;
                const latestApptForCheck = await Appointment.findOne(apptQuery)
                    .sort({ appointmentDate: -1, createdAt: -1 })
                    .select('vitals')
                    .lean();
                if (hasActualVitalsChange(rawUpdates, user.fertilityProfile || {}, latestApptForCheck || {})) {
                    return res.status(403).json({
                        success: false,
                        message: 'Access denied: Only authorized nursing staff can record or update patient vitals.'
                    });
                }
                updates = stripVitalsKeys(rawUpdates);
                hasVitalsMutation = false;
            }

            // Merge existing profile with updates (attach Nurse identity on vitals updates)
            if (hasVitalsMutation && updates.vitals && typeof updates.vitals === 'object') {
                updates.vitals.recordedBy = req.user._id || req.user.userId || null;
                updates.vitals.recordedByName = req.user.name || 'Nurse';
                updates.vitals.recordedByRole = req.user._roleData?.name || req.user.role || 'Nurse';
                updates.vitals.lastRecorded = updates.vitals.lastRecorded || new Date().toISOString();
            }
            user.fertilityProfile = { ...user.fertilityProfile, ...updates };
            if (hasVitalsMutation && updates.vitals && typeof updates.vitals === 'object') {
                const existingVitalsHist = Array.isArray(user.fertilityProfile.vitalsHistory)
                    ? user.fertilityProfile.vitalsHistory
                    : [];
                user.fertilityProfile.vitalsHistory = [
                    {
                        ...updates.vitals,
                        recordedBy: req.user._id || req.user.userId || null,
                        recordedByName: req.user.name || 'Nurse',
                        recordedByRole: req.user._roleData?.name || req.user.role || 'Nurse',
                        recordedAt: updates.vitals.lastRecorded || new Date().toISOString()
                    },
                    ...existingVitalsHist
                ].slice(0, 50);
            }

            // Ensure Doctor uploaded reports also sync directly into fertilityProfile.documents
            if (!Array.isArray(user.fertilityProfile.documents)) {
                user.fertilityProfile.documents = [];
            }
            const docUrls = new Set(user.fertilityProfile.documents.map(d => d.url || d.fileName));
            const reportsToSync = [
                ...(Array.isArray(user.fertilityProfile.previousReports) ? user.fertilityProfile.previousReports : []),
                ...(Array.isArray(user.fertilityProfile.reports) ? user.fertilityProfile.reports : [])
            ];
            for (const r of reportsToSync) {
                const rUrl = r.url || r.fileUrl || r.filename;
                const rName = r.fileName || r.name || 'Medical Report';
                if (rUrl && !docUrls.has(rUrl)) {
                    docUrls.add(rUrl);
                    user.fertilityProfile.documents.push({
                        fileName: rName,
                        docType: 'Medical Report',
                        url: rUrl,
                        uploadedAt: r.date || r.uploadedAt || new Date(),
                        uploadedBy: 'Doctor'
                    });
                }
            }
            user.markModified('fertilityProfile');
            await user.save();

            // Sync to latest hospital appointment (only when authorized vitals mutation occurred)
            if (hasVitalsMutation && (updates.vitals || updates.height || updates.weight || updates.bmi || updates.historyBp || updates.historyPulse)) {
                const latestAppt = await Appointment.findOne({
                    userId: user._id,
                    hospitalId: hospitalId || user.hospitalId
                }).sort({ appointmentDate: -1, createdAt: -1 });

                if (latestAppt) {
                    latestAppt.vitals = {
                        weight: updates.weight || updates.vitals?.weight || latestAppt.vitals?.weight || '',
                        height: updates.height || updates.vitals?.height || latestAppt.vitals?.height || '',
                        bmi: updates.bmi || updates.vitals?.bmi || latestAppt.vitals?.bmi || '',
                        bp: updates.historyBp || updates.bp || updates.bloodPressure || updates.vitals?.bloodPressure || updates.vitals?.bp || latestAppt.vitals?.bp || '',
                        pulse: updates.historyPulse || updates.pulse || updates.pulseRate || updates.vitals?.pulse || latestAppt.vitals?.pulse || '',
                        temperature: updates.temperature || updates.temp || updates.vitals?.temperature || latestAppt.vitals?.temperature || '',
                        spo2: updates.spo2 || updates.vitals?.spo2 || latestAppt.vitals?.spo2 || '',
                        rr: updates.respiratoryRate || updates.rr || updates.vitals?.respiratoryRate || updates.vitals?.rr || latestAppt.vitals?.rr || ''
                    };
                    await latestAppt.save();
                }
            }

            return res.json({ success: true, message: 'Patient history updated successfully', profile: user.fertilityProfile });
        }

        // Fallback to ClinicPatient model for clinics
        const ClinicPatient = require('../models/clinicPatient.model');
        const clinicQuery = isObjectId ? { _id: patientId } : { patientUid: patientId };
        if (hospitalId) clinicQuery.clinicId = hospitalId;
        const clinicPatient = await ClinicPatient.findOne(clinicQuery);

        if (clinicPatient) {
            let updates = rawUpdates;
            let hasClinicVitalsMutation = actor.isNurse && incomingHasVitals;

            if (!actor.isNurse && incomingHasVitals) {
                const apptQuery = { clinicPatientId: clinicPatient._id };
                if (hospitalId || clinicPatient.clinicId) apptQuery.hospitalId = hospitalId || clinicPatient.clinicId;
                const latestClinicAppt = await Appointment.findOne(apptQuery)
                    .sort({ appointmentDate: -1, createdAt: -1 })
                    .select('vitals')
                    .lean();
                if (hasActualVitalsChange(rawUpdates, clinicPatient, latestClinicAppt || {})) {
                    return res.status(403).json({
                        success: false,
                        message: 'Access denied: Only authorized nursing staff can record or update patient vitals.'
                    });
                }
                updates = stripVitalsKeys(rawUpdates);
                hasClinicVitalsMutation = false;
            }

            if (updates.previousReports) {
                // Map frontend previousReports structure to ClinicPatient.reports array
                const mappedReports = updates.previousReports.map(r => {
                    const isRemote = (r.url || '').startsWith('http://') || (r.url || '').startsWith('https://');
                    const fname = isRemote ? r.url : (r.url || '').split('/').pop() || r.fileName;
                    const isPdf = (r.url || '').toLowerCase().includes('.pdf') || (r.fileName || '').toLowerCase().includes('.pdf');
                    return {
                        name: r.fileName || r.name || 'Report',
                        filename: decodeURIComponent(fname),
                        mimetype: isPdf ? 'application/pdf' : 'image/jpeg',
                        uploadedAt: r.date || new Date()
                    };
                });
                clinicPatient.reports = mappedReports;
            }

            const allowedFields = ['name', 'phone', 'email', 'gender', 'dob', 'bloodGroup', 'address', 'allergies', 'chronicConditions'];
            allowedFields.forEach(field => {
                if (updates[field] !== undefined) {
                    clinicPatient[field] = updates[field];
                }
            });

            // Save and Sync Vitals (strictly authorized nurse/vitals_write actors)
            if (hasClinicVitalsMutation && updates.vitals !== undefined) {
                clinicPatient.vitals = {
                    weight: updates.vitals.weight || '',
                    height: updates.vitals.height || '',
                    bmi: updates.vitals.bmi || '',
                    bloodPressure: updates.vitals.bloodPressure || '',
                    pulse: updates.vitals.pulse || '',
                    temperature: updates.vitals.temperature || '',
                    spo2: updates.vitals.spo2 || '',
                    respiratoryRate: updates.vitals.respiratoryRate || '',
                    lastRecorded: updates.vitals.lastRecorded || new Date()
                };

                // Sync to latest clinic appointment
                const latestAppt = await Appointment.findOne({
                    clinicPatientId: clinicPatient._id,
                    hospitalId: hospitalId || clinicPatient.clinicId
                }).sort({ appointmentDate: -1, createdAt: -1 });

                if (latestAppt) {
                    latestAppt.vitals = {
                        weight: updates.vitals.weight || '',
                        height: updates.vitals.height || '',
                        bmi: updates.vitals.bmi || '',
                        bp: updates.vitals.bloodPressure || '',
                        temperature: updates.vitals.temperature || '',
                        pulse: updates.vitals.pulse || '',
                        spo2: updates.vitals.spo2 || '',
                        rr: updates.vitals.respiratoryRate || ''
                    };
                    await latestAppt.save();
                }
            }

            await clinicPatient.save();
            return res.json({ success: true, message: 'Patient profile updated successfully', profile: clinicPatient });
        }

        return res.status(404).json({ message: 'Patient not found' });
    } catch (error) {
        console.error("Update Profile Error:", error);
        res.status(500).json({ success: false, message: 'Error updating patient profile' });
    }
});

// 3. START SESSION
router.post('/session/start', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        let { patientId } = req.body;
        const doctorUserId = req.user.id || req.user.userId;
        const sessionHospitalId = req.hospitalId || req.user.hospitalId;
        const doctor = await Doctor.findOne({ userId: doctorUserId, hospitalId: sessionHospitalId });

        if (!doctor) return res.status(404).json({ message: 'Doctor profile not found' });

        const mongoose = require('mongoose');
        if (patientId && !mongoose.Types.ObjectId.isValid(patientId)) {
            const MasterUser = require('../models/user.model');
            const ptUser = await MasterUser.findOne({
                hospitalId: sessionHospitalId,
                $or: [{ patientId }, { mrn: patientId }, { customId: patientId }]
            }).select('_id').lean();
            if (ptUser) {
                patientId = ptUser._id;
            }
        }
        const quotaResult = await appointmentQuotaService.reserveAppointmentSlot({
            hospitalId: sessionHospitalId,
            doctorId: doctor._id,
            appointmentDate: new Date(),
            AppointmentModel: Appointment
        });
        if (!quotaResult.allowed) {
            return res.status(403).json({ success: false, message: quotaResult.message || 'Daily appointment quota exceeded' });
        }

        const newSession = new Appointment({
            userId: patientId,
            hospitalId: sessionHospitalId,
            doctorId: doctor._id,
            doctorUserId: doctorUserId,
            doctorName: doctor.name,
            serviceName: 'Counseling / Follow-up',
            appointmentDate: new Date(),
            appointmentTime: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }),
            status: 'confirmed',
            amount: doctor.consultationFee,
            paymentStatus: 'pending'
        });

        try {
            await newSession.save();
        } catch (saveErr) {
            if (quotaResult.reserved) {
                await appointmentQuotaService.releaseAppointmentSlot({
                    hospitalId: sessionHospitalId,
                    doctorId: doctor._id,
                    appointmentDate: new Date()
                }).catch(() => { });
            }
            throw saveErr;
        }
        res.json({ success: true, appointment: newSession });
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 4. GET Appointment Details
router.get('/appointments/:id', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const apptQuery = { _id: req.params.id, hospitalId };
        const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
        let appointment = await Appointment.findOne(apptQuery)
            .populate('userId')
            .populate('clinicPatientId')
            .populate('labId', 'name')
            .lean();
        if (!appointment && tenantModels?.Appointment) {
            appointment = await tenantModels.Appointment.findOne(apptQuery)
                .populate('userId')
                .populate('clinicPatientId')
                .populate('labId', 'name')
                .lean();
        }

        if (!appointment) return res.status(404).json({ success: false, message: 'Not found or unauthorized' });

        // Fetch doctor's specific departments (User.departments -> Doctor profile specialty/departments -> hospital fallback)
        const doctorUser = await User.findOne({ _id: req.user.id || req.user.userId, hospitalId }).populate('hospitalId');
        const doctorProfile = doctorUser
            ? await Doctor.findOne({
                hospitalId,
                $or: [{ userId: doctorUser._id }, ...(doctorUser.email ? [{ email: doctorUser.email }] : [])]
            }).select('specialty departments').lean()
            : null;
        let departments = [];
        if (doctorUser && Array.isArray(doctorUser.departments) && doctorUser.departments.length > 0) {
            departments = doctorUser.departments;
        } else if (doctorProfile && Array.isArray(doctorProfile.departments) && doctorProfile.departments.length > 0) {
            departments = doctorProfile.departments;
        } else if (doctorProfile && doctorProfile.specialty) {
            departments = [doctorProfile.specialty];
        } else if (doctorUser && doctorUser.specialty) {
            departments = [doctorUser.specialty];
        } else if (doctorUser && doctorUser.hospitalId && Array.isArray(doctorUser.hospitalId.departments) && doctorUser.hospitalId.departments.length > 0) {
            departments = doctorUser.hospitalId.departments;
        } else if (doctorUser && doctorUser.hospitalId && doctorUser.hospitalId.clinicType === 'clinic') {
            departments = ['General'];
        }

        const assistantPreparation = await require('../models/doctorAssistantPreparation.model')
            .findOne({ appointmentId: appointment._id })
            .populate('preparedBy', 'name email phone')
            .lean();

        if (assistantPreparation) {
            // Log doctor review event if not already completed
            const AuditLog = require('../models/auditLog.model');
            new AuditLog({
                clinicId: req.user.hospitalId || appointment.hospitalId,
                userId: req.user.id || req.user.userId,
                userName: req.user.name || 'Doctor',
                role: 'Doctor',
                action: 'DOCTOR_REVIEW_STARTED',
                targetModel: 'DoctorAssistantPreparation',
                targetId: assistantPreparation._id,
                targetLabel: `Doctor reviewing assistant prep for Appt #${appointment._id}`,
                ip: req.ip || '',
                userAgent: req.headers['user-agent'] || ''
            }).save().catch(() => { });
        }

        res.json({ success: true, appointment, departments, assistantPreparation });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching details' });
    }
});

// 5. GET Appointments List (for this doctor)
router.get('/appointments', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        if (req.query.date || req.query.patientId || req.query.status || req.query.page || req.query.limit) {
            return doctorOpdCtrl.listDoctorAppointments(req, res);
        }
        const doctorUserId = req.user.id || req.user.userId;
        const query = await getDoctorQuery(doctorUserId, req.hospitalId || req.user.hospitalId);

        // Safe pagination / bounded limits to prevent Node OOM on large datasets
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const defaultLimit = req.user?.isPacificDemo ? 250 : 100;
        const limit = Math.min(Math.max(1, parseInt(req.query.limit) || defaultLimit), 500);
        const skip = (page - 1) * limit;

        const sortOrder = req.user?.isPacificDemo
            ? { appointmentDate: -1, createdAt: -1 }
            : { appointmentDate: 1, appointmentTime: 1 };

        const appointments = await Appointment.find(query)
            .populate('userId', 'name email phone patientId fertilityProfile')
            .populate('clinicPatientId')
            .populate('doctorId', 'name specialty departments')
            .sort(sortOrder)
            .skip(skip)
            .limit(limit)
            .lean();
        res.json({ success: true, appointments });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Error fetching appointments' });
    }
});

// 5b. GET ALL Appointments (for nurse/staff - all doctors)
// DEPARTMENT ISOLATION: If the requesting user has departments assigned,
// only show appointments where the doctor belongs to one of those departments.
router.get('/all-appointments', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        let query = { hospitalId };

        // Check if the requesting user has department restrictions
        const requestingUser = await User.findOne({ _id: req.user.id || req.user.userId, hospitalId }).lean();
        const userDepts = requestingUser?.departments || [];

        let departmentDoctorIds = null;
        if (userDepts.length > 0) {
            // Find all doctors in those departments within this hospital
            const deptFilter = { departments: { $in: userDepts }, hospitalId };
            const deptDoctors = await Doctor.find(deptFilter).select('_id userId').lean();
            departmentDoctorIds = {
                docIds: deptDoctors.map(d => d._id),
                userIds: deptDoctors.filter(d => d.userId).map(d => d.userId)
            };
            // Scope appointments to only those doctors
            query.$or = [
                { doctorId: { $in: departmentDoctorIds.docIds } },
                { doctorUserId: { $in: departmentDoctorIds.userIds } }
            ];
        }

        // Safe pagination / bounded limits to prevent Node OOM on large datasets
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(Math.max(1, parseInt(req.query.limit) || 100), 500);
        const skip = (page - 1) * limit;

        const appointments = await Appointment.find(query)
            .populate('userId', 'name email phone patientId fertilityProfile')
            .populate('clinicPatientId')
            .populate('doctorId', 'name specialty departments')
            .populate('doctorUserId', 'name')
            .sort({ appointmentDate: -1, appointmentTime: 1 })
            .skip(skip)
            .limit(limit)
            .lean();

        // Attach doctor name from whichever field is available
        const enriched = appointments.map(a => ({
            ...a,
            doctorName: a.doctorId?.name || a.doctorUserId?.name || a.doctorName || 'Not Assigned'
        }));

        res.json({ success: true, appointments: enriched });
    } catch (error) {
        console.error('All appointments error:', error);
        res.status(500).json({ success: false, message: 'Error fetching all appointments' });
    }
});


// 6. UPDATE Session (Notes & Prescriptions)
router.patch('/appointments/:id/prescription', verifyToken, requireClinicalStaff, upload.single('prescriptionFile'), async (req, res) => {
    try {
        const actor = getClinicalActorContext(req.user);
        if (!req.user?.hospitalId && !actor.isSuperAdmin) {
            return res.status(403).json({ success: false, message: 'Access denied: Facility context missing.' });
        }

        const hasClinicalPrescriptionPayload = Boolean(
            req.file ||
            req.body?.pharmacy !== undefined ||
            req.body?.vaccines !== undefined ||
            req.body?.diagnosis !== undefined ||
            req.body?.labTests !== undefined ||
            req.body?.dietPlan !== undefined ||
            String(req.body?.status || '').toLowerCase() === 'completed'
        );
        const hasOnlyNotesOrProgress = !hasClinicalPrescriptionPayload && (
            req.body?.notes !== undefined || req.body?.status !== undefined
        );

        if (!actor.isDoctorOrPrescriber && !(actor.isNurse && hasOnlyNotesOrProgress)) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Only authorized doctors can prescribe medicines or update consultation prescriptions.'
            });
        }

        if (hasVitalsKeys(req.body) && !actor.isNurse) {
            return res.status(403).json({
                success: false,
                message: 'Access denied: Only authorized nursing staff can record or update patient vitals.'
            });
        }

        let uploadedFileEntry = null;
        if (req.file) {
            const typeErr = await validateFileType(req.file, ['image/jpeg', 'image/png', 'application/pdf']);
            if (typeErr) return res.status(400).json({ success: false, message: typeErr });
            try {
                const result = await imagekit.upload({
                    file: req.file.buffer,
                    fileName: `prescription_${req.params.id}_${Date.now()}`,
                    folder: '/crm/prescriptions',
                    hospitalId: req.hospitalId || req.user?.hospitalId,
                    category: 'prescriptions',
                    contentType: req.file.mimetype
                });
                uploadedFileEntry = {
                    url: result.url,
                    fileId: result.fileId,
                    storageKey: result.storageKey,
                    storageProvider: result.storageProvider,
                    name: req.file.originalname,
                    mimetype: req.file.mimetype,
                    uploadedAt: new Date(),
                };
            } catch (uploadErr) {
                console.error('[doctor] prescription file upload failed', uploadErr.message);
                return res.status(500).json({ success: false, message: 'File upload failed. Save prescription without file or try again.' });
            }
        }
        const { status, diagnosis, labTests, dietPlan, pharmacy, vaccines, notes, labId } = req.body;
        const findQuery = { _id: req.params.id };
        if (req.user.hospitalId) findQuery.hospitalId = req.user.hospitalId;
        const appointment = await Appointment.findOne(findQuery);
        if (!appointment) return res.status(404).json({ message: 'Not found' });

        // Persist uploaded file URL to both legacy field and prescriptions array
        if (uploadedFileEntry) {
            appointment.prescription = uploadedFileEntry.url;
            if (!appointment.prescriptions) appointment.prescriptions = [];
            appointment.prescriptions.push({ type: 'prescription', ...uploadedFileEntry });
        }

        if (labId) appointment.labId = labId;
        if (status) appointment.status = status;
        if (diagnosis) appointment.diagnosis = diagnosis;
        if (notes) appointment.doctorNotes = notes;

        if (labTests) {
            if (typeof labTests === 'string') {
                try {
                    appointment.labTests = JSON.parse(labTests);
                } catch (e) {
                    appointment.labTests = labTests.split(',').map(t => t.trim()).filter(Boolean);
                }
            } else {
                appointment.labTests = labTests;
            }
        }

        if (dietPlan) appointment.dietPlan = typeof dietPlan === 'string' ? JSON.parse(dietPlan) : dietPlan;

        if (pharmacy) {
            const p = typeof pharmacy === 'string' ? JSON.parse(pharmacy) : pharmacy;
            if (Array.isArray(p)) {
                appointment.pharmacy = p.map(item => ({
                    medicineName: item.medicineName || item.name,
                    saltName: item.saltName || '',
                    dosage: item.dosage || '',
                    frequency: item.frequency || '',
                    duration: item.duration || '',
                    quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
                    instructions: item.instructions || ''
                }));
            }
        }

        await appointment.save();

        void hipAutoHook.onOpdConsultationCompleted({
            hospitalId: req.user.hospitalId || appointment.hospitalId,
            appointmentId: appointment._id,
            patientId: appointment.clinicPatientId || appointment.userId,
            patientModel: appointment.clinicPatientId ? 'ClinicPatient' : 'User',
            recordDate: appointment.appointmentDate || new Date(),
            hasConsultation: Boolean(appointment.diagnosis || appointment.doctorNotes || appointment.status === 'completed'),
            hasPrescription: Boolean(appointment.pharmacy?.length || appointment.prescriptions?.length || appointment.prescription),
        }).catch(() => {});

        const Hospital = require('../models/hospital.model');
        const h = await Hospital.findById(req.user.hospitalId || appointment.hospitalId).select('clinicType').lean();
        const isClinic = h && h.clinicType === 'clinic';

        if (!isClinic) {
            if (appointment.labTests && appointment.labTests.length > 0) {
                const existingReport = await LabReport.findOne({ appointmentId: appointment._id });

                let pId = appointment.patientId;
                let pName = 'Patient';
                if (appointment.clinicPatientId) {
                    const ClinicPatient = require('../models/clinicPatient.model');
                    const cp = await ClinicPatient.findOne({ _id: appointment.clinicPatientId, clinicId: req.hospitalId || req.user.hospitalId || appointment.hospitalId });
                    if (cp) {
                        pId = cp.patientUid;
                        pName = cp.name;
                    }
                } else {
                    if (!pId || !appointment.userId || !appointment.userId.name) {
                        if (appointment.userId) {
                            const pUser = await User.findOne({ _id: appointment.userId, hospitalId: req.hospitalId || req.user.hospitalId || appointment.hospitalId });
                            if (pUser) {
                                pId = pUser.patientId;
                                pName = pUser.name;
                            }
                        }
                    } else {
                        pName = appointment.userId.name || pName;
                    }
                }

                let reportId;

                // Dynamically calculate total amount for these lab tests using tenant-prioritized catalog pricing
                const LabTest = require('../models/labTest.model');
                const hidStr = (req.hospitalId || req.user.hospitalId || appointment.hospitalId || '').toString();
                const allTests = await LabTest.find({
                    ...(hidStr ? { $or: [{ hospitalId: hidStr }, { hospitalId: null }, { hospitalId: { $exists: false } }] } : {}),
                    isActive: { $ne: false }
                }).lean();
                const orderedCatalog = sortCatalogTestsForTenant(allTests, hidStr);
                let totalAmount = 0;
                (appointment.labTests || []).forEach(testName => {
                    const testObj = matchCatalogTest({ rawName: testName }, orderedCatalog);
                    if (testObj) {
                        totalAmount += resolveHospitalTestPrice(testObj, hidStr);
                    }
                });

                if (!existingReport) {
                    const newReport = await LabReport.create({
                        appointmentId: appointment._id,
                        patientId: pId || 'N/A',
                        userId: appointment.userId,
                        doctorId: req.user.id,
                        hospitalId: req.user.hospitalId || appointment.hospitalId,
                        labId: labId || null,
                        testNames: appointment.labTests,
                        testStatus: 'PENDING',
                        reportStatus: 'PENDING',
                        paymentStatus: 'PENDING',
                        amount: totalAmount
                    });
                    reportId = newReport._id;
                } else {
                    existingReport.testNames = appointment.labTests;
                    existingReport.labId = labId || existingReport.labId;
                    existingReport.amount = totalAmount; // Update price in case tests were added/removed
                    await existingReport.save();
                    reportId = existingReport._id;
                }

                // Synchronize prescribed investigations into Phase 4 LMS LabOrder + Sample Collection Queue
                try {
                    await syncPrescribedTestsToLmsOrder({
                        hospitalId: req.user.hospitalId || appointment.hospitalId,
                        appointmentId: appointment._id,
                        legacyLabReportId: reportId,
                        userId: appointment.userId?._id || appointment.userId,
                        patientId: pId,
                        clinicPatientId: appointment.clinicPatientId || null,
                        doctorId: req.user.id || req.user._id || appointment.doctorId,
                        doctorName: req.user.name || appointment.doctorName || '',
                        labTests: appointment.labTests,
                        sourceModule: 'HMS_DOCTOR',
                        notes: appointment.diagnosis ? `Diagnosis: ${appointment.diagnosis}` : '',
                        actorId: req.user.id || req.user._id
                    });
                } catch (lmsSyncErr) {
                    console.error('[doctor -> LMS sync error]:', lmsSyncErr.message);
                }

                // --- Dispatch Lab Notification ---
                await Notification.create({
                    senderId: req.user.id,
                    recipientRole: 'lab',
                    message: `New lab tests prescribed for ${pName} (${pId || 'N/A'})`,
                    referenceType: 'LabReport',
                    referenceId: reportId,
                    patientId: pId || 'N/A'
                });

                const io = req.app.get('io');
                if (io) {
                    io.to('lab').emit('newNotification', { message: `New lab tests prescribed for ${pName}` });
                }

            } else {
                // Remove pending reports & cancel uncollected LMS order if no tests prescribed anymore
                await LabReport.deleteOne({ appointmentId: appointment._id, testStatus: 'PENDING' });
                await syncPrescribedTestsToLmsOrder({
                    hospitalId: req.user.hospitalId || appointment.hospitalId,
                    appointmentId: appointment._id,
                    labTests: [],
                    actorId: req.user.id || req.user._id
                }).catch(() => {});
            }

            // --- NEW: Create or sync Pharmacy Order ---
            if (appointment.pharmacy && appointment.pharmacy.length > 0) {
                const existingOrder = await PharmacyOrder.findOne({ appointmentId: appointment._id });
                if (!existingOrder || existingOrder.orderStatus === 'Upcoming') {
                    const Inventory = require('../models/inventory.model');
                    const itemsWithPrice = await Promise.all(appointment.pharmacy.map(async p => {
                        let baseUnitPrice = 0;
                        let rawName = p.medicineName.trim();
                        let actualName = rawName.includes(' - ') ? rawName.substring(0, rawName.lastIndexOf(' - ')).trim() : rawName;
                        actualName = actualName.toLowerCase().trim();
                        // Replace multiple spaces with flexible whitespace regex
                        const flexNamePattern = actualName.replace(/\s+/g, '\\s*');

                        const invQuery = { name: { $regex: new RegExp(`^${flexNamePattern}$`, 'i') } };
                        if (req.user.hospitalId || appointment.hospitalId) invQuery.hospitalId = req.user.hospitalId || appointment.hospitalId;

                        let invItem = await Inventory.findOne(invQuery);
                        if (!invItem) {
                            const fallbackQuery = { name: { $regex: new RegExp(flexNamePattern, 'i') } };
                            if (req.user.hospitalId || appointment.hospitalId) fallbackQuery.hospitalId = req.user.hospitalId || appointment.hospitalId;
                            invItem = await Inventory.findOne(fallbackQuery);
                        }

                        if (invItem) {
                            const s2b = invItem.unitConfig?.saleToBaseMultiplier || 1;
                            const sp = invItem.pricingConfig?.sellingPrice || invItem.sellingPrice || 0;
                            baseUnitPrice = sp / s2b;
                        }

                        return {
                            inventoryId: invItem?._id || null,
                            medicineName: p.medicineName,
                            frequency: p.frequency,
                            duration: p.duration,
                            quantity: Math.max(1, Math.round(Number(p.quantity) || 1)),
                            price: baseUnitPrice
                        };
                    }));

                    if (!existingOrder) {
                        await PharmacyOrder.create({
                            appointmentId: appointment._id,
                            patientId: appointment.patientId || 'N/A',
                            userId: appointment.userId,
                            doctorId: req.user.id,
                            hospitalId: req.user.hospitalId || appointment.hospitalId,
                            items: itemsWithPrice,
                            orderStatus: 'Upcoming',
                            paymentStatus: 'Pending'
                        });
                    } else {
                        existingOrder.items = itemsWithPrice;
                        await existingOrder.save();
                    }
                }
            }
        }

        // Auto-create pending VaccinationRecord entries whenever vaccines are prescribed during consultation
        let vaccinationRecordsCreated = 0;
        let parsedVaccines = vaccines;
        if (typeof parsedVaccines === 'string') {
            try { parsedVaccines = JSON.parse(parsedVaccines); } catch { parsedVaccines = []; }
        }
        if (Array.isArray(parsedVaccines) && parsedVaccines.length > 0) {
            try {
                const effectiveHospitalId = req.hospitalId || req.user.hospitalId || appointment.hospitalId;
                const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
                const TenantVaxModel = tenantModels?.VaccinationRecord || MasterVaccinationRecord;
                const TenantUserModel = tenantModels?.User || User;

                const targetPatientObjId = appointment.clinicPatientId || appointment.userId;
                let pName = appointment.patientName || 'Patient';
                let pMrn = appointment.patientId || '';
                let pEmail = appointment.patientEmail || '';
                let pPhone = appointment.patientPhone || '';

                if (appointment.clinicPatientId) {
                    const cp = await ClinicPatient.findOne({ _id: appointment.clinicPatientId }).select('name email phone patientUid').lean();
                    if (cp) {
                        pName = cp.name || pName;
                        pEmail = cp.email || pEmail;
                        pPhone = cp.phone || pPhone;
                        pMrn = cp.patientUid || pMrn;
                    }
                } else if (appointment.userId) {
                    const pu = await TenantUserModel.findOne({ _id: appointment.userId }).select('name email phone patientId mrn').lean()
                        || await User.findOne({ _id: appointment.userId }).select('name email phone patientId mrn').lean();
                    if (pu) {
                        pName = pu.name || pName;
                        pEmail = pu.email || pEmail;
                        pPhone = pu.phone || pPhone;
                        pMrn = pu.patientId || pu.mrn || pMrn;
                    }
                }

                if (effectiveHospitalId && targetPatientObjId) {
                    const todayAnchor = computeDueDateFromStart(new Date());
                    const existingPendingRecords = await TenantVaxModel.find({
                        hospitalId: effectiveHospitalId,
                        patientId: targetPatientObjId,
                        status: { $ne: 'completed' }
                    }).select('_id appointmentId vaccineName doseNumber dueDate').lean();

                    for (const vItem of parsedVaccines) {
                        const vName = String(vItem?.vaccineName || vItem?.name || '').trim();
                        if (!vName) continue;
                        const vKey = normalizeVaccineKey(vName);
                        const vCategory = String(vItem?.category || '').trim();
                        const doseNum = Math.max(1, Number(vItem.doseNumber) || 1);

                        const rawDueInput = vItem.scheduledDate || vItem.dueDate;
                        let dueDt = rawDueInput ? computeDueDateFromStart(rawDueInput) : todayAnchor;
                        if (dueDt < todayAnchor) {
                            dueDt = todayAnchor;
                        }
                        const targetDueDay = toIstDayNumber(dueDt);

                        // Prevent duplicate pending records for the same patient, normalized vaccine name & date (or same appointment/dose)
                        const alreadyExists = existingPendingRecords.some((existing) => {
                            if (normalizeVaccineKey(existing.vaccineName) !== vKey) return false;
                            const sameDueDay = targetDueDay !== null && toIstDayNumber(existing.dueDate) === targetDueDay;
                            const sameApptDose = String(existing.appointmentId || '') === String(appointment._id)
                                && Number(existing.doseNumber) === doseNum;
                            return sameDueDay || sameApptDose;
                        });
                        if (alreadyExists) continue;

                        const { nextDate, intervalDays, intervalLabel } = computeNextDueDateFromInterval(
                            dueDt,
                            vItem.nextInterval || vItem.interval || '',
                            vItem.customNextDate || null
                        );

                        const createdVax = await TenantVaxModel.create({
                            hospitalId: effectiveHospitalId,
                            patientId: targetPatientObjId,
                            patientName: pName,
                            patientMrn: pMrn,
                            parentEmail: String(pEmail || '').trim().toLowerCase(),
                            patientPhone: pPhone,
                            category: vCategory,
                            vaccineName: vName,
                            doseNumber: doseNum,
                            scheduleTemplate: 'OPD_PRESCRIBED',
                            status: 'pending',
                            dueDate: dueDt,
                            nextDoseDate: nextDate,
                            intervalDays,
                            intervalLabel,
                            inventoryItemId: vItem.inventoryItemId || null,
                            appointmentId: appointment._id,
                            prescribedBy: {
                                userId: req.user?._id || req.user?.id || null,
                                name: req.user?.name || appointment.doctorName || 'Doctor'
                            },
                            notes: String(vItem.notes || '').trim()
                        });
                        existingPendingRecords.push(createdVax.toObject ? createdVax.toObject() : createdVax);
                        vaccinationRecordsCreated += 1;
                    }
                }
            } catch (vaxErr) {
                console.error('[Doctor Consultation -> Vaccination Auto-Queue Error]:', vaxErr.message);
            }
        }

        res.json({ success: true, message: 'Saved', appointment, vaccinationRecordsCreated });
    } catch (error) {
        console.error('Prescription Save Error:', error);
        res.status(500).json({ success: false, message: 'Update failed', error: error.message });
    }
});

// 7. GET Patient History
router.get('/patients/:patientId/history', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const histQuery = {
            hospitalId,
            $or: [
                { userId: req.params.patientId },
                { clinicPatientId: req.params.patientId }
            ]
        };

        const department = req.query.department;
        if (department && department !== 'Unassigned') {
            histQuery.$and = [{
                $or: [
                    { department: { $regex: new RegExp(`^${department}$`, 'i') } },
                    { serviceName: { $regex: new RegExp(`^${department}$`, 'i') } }
                ]
            }];
        } else if (department === 'Unassigned') {
            histQuery.$and = [{
                $or: [
                    { department: { $exists: false } },
                    { department: '' },
                    { serviceName: { $exists: false } },
                    { serviceName: '' }
                ]
            }];
        }

        const history = await Appointment.find(histQuery).sort({ appointmentDate: -1 });
        res.json({ success: true, history });
    } catch (error) { res.status(500).json({ success: false }); }
});

// Utils
router.get('/labs-list', verifyToken, requireClinicalStaff, async (req, res) => {
    const labQuery = { hospitalId: req.hospitalId || req.user.hospitalId };
    const labs = await Lab.find(labQuery).select('name _id');
    res.json({ success: true, labs });
});
router.get('/medicines-list', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        let medicines = [];
        const Hospital = require('../models/hospital.model');
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const h = await Hospital.findById(hospitalId).select('clinicType').lean();

        const mapInventory = (m) => ({
            _id: m._id,
            name: m.name,
            genericName: m.salt || '',
            category: m.category || 'Medicine',
            stock: m.stock || 0
        });

        if (h && h.clinicType === 'clinic') {
            const list = await Inventory.find({ hospitalId: req.user.hospitalId }).sort({ name: 1 }).lean();
            medicines = list.map(mapInventory);
        } else {
            const medQuery = {};
            if (req.user.hospitalId) medQuery.hospitalId = req.user.hospitalId;
            const list = await Inventory.find(medQuery).sort({ name: 1 }).lean();

            if (list.length > 0) {
                medicines = list.map(mapInventory);
            } else {
                const Medicine = require('../models/medicine.model');
                const list2 = await Medicine.find({}).sort({ name: 1 }).lean();
                medicines = list2.map(m => ({
                    _id: m._id,
                    name: m.name,
                    genericName: m.genericName || m.salt || '',
                    category: m.category || 'Medicine',
                    stock: 999
                }));
            }
        }
        res.json({ success: true, medicines });
    } catch (err) {
        console.error('Error fetching medicines-list:', err);
        res.status(500).json({ success: false, message: 'Error fetching medicines' });
    }
});
router.get('/:doctorId/booked-slots', async (req, res) => {
    try {
        const mongoose = require('mongoose');
        const isObjectId = mongoose.Types.ObjectId.isValid(req.params.doctorId);
        let doctor = null;

        if (isObjectId) {
            doctor = await Doctor.findOne({
                $or: [
                    { _id: req.params.doctorId },
                    { userId: req.params.doctorId }
                ]
            });
        } else {
            doctor = await Doctor.findOne({ doctorId: req.params.doctorId });
        }

        if (!doctor) {
            return res.status(404).json({ success: false, message: 'Doctor not found' });
        }

        let hospitalIdFilter = req.query.hospitalId || null;

        // Force hospitalIdFilter to match user token's hospitalId if authenticated (staff/patient)
        if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
            try {
                const token = req.headers.authorization.split(' ')[1];
                const jwt = require('jsonwebtoken');
                const { JWT_SECRET: _jwtSecret } = require('../config/jwt');
                const decoded = jwt.verify(token, _jwtSecret);
                if (decoded.hospitalId) {
                    hospitalIdFilter = decoded.hospitalId;
                }
            } catch (err) {
                // Ignore gracefully for public guests
            }
        }

        if (hospitalIdFilter && String(doctor.hospitalId) !== String(hospitalIdFilter)) {
            return res.status(403).json({ success: false, message: 'Unauthorized: Doctor belongs to another hospital.' });
        }

        const parseDateRobust = (dateStr) => {
            if (!dateStr) return new Date();
            if (dateStr instanceof Date) return isNaN(dateStr.getTime()) ? new Date() : dateStr;
            const str = String(dateStr).trim();
            const dmyMatch = str.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
            if (dmyMatch) {
                const [_, d, m, y] = dmyMatch;
                return new Date(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T12:00:00Z`);
            }
            const ymdMatch = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
            if (ymdMatch) {
                const [_, y, m, d] = ymdMatch;
                return new Date(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T12:00:00Z`);
            }
            const parsed = new Date(str);
            if (isNaN(parsed.getTime())) return new Date();
            return parsed;
        };

        const targetDate = parseDateRobust(req.query.date);
        const startOfDay = new Date(targetDate);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(targetDate);
        endOfDay.setUTCHours(23, 59, 59, 999);

        // Determine day of the week in English lowercase (e.g. 'monday', 'tuesday')
        const dayName = targetDate.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }).toLowerCase();
        const dayConfig = doctor.availability?.[dayName] || { available: true, startTime: '09:00', endTime: '17:30' };

        const isAvailableToday = dayConfig.available !== false;
        const startTime = dayConfig.startTime || '09:00';
        const endTime = dayConfig.endTime || '17:30';

        // Helper to generate dynamic 30-min time slots between startTime and endTime
        const generateTimeSlots = (startStr, endStr, intervalMins = 30) => {
            const slots = [];
            const [sH, sM] = startStr.split(':').map(Number);
            const [eH, eM] = endStr.split(':').map(Number);
            let current = (sH || 0) * 60 + (sM || 0);
            const end = (eH || 0) * 60 + (eM || 0);

            while (current < end) {
                const h = Math.floor(current / 60);
                const m = current % 60;
                slots.push(`${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`);
                current += intervalMins;
            }
            return slots;
        };

        const timeSlots = isAvailableToday ? generateTimeSlots(startTime, endTime, 30) : [];

        const orConditions = [];
        if (doctor._id && mongoose.Types.ObjectId.isValid(String(doctor._id))) {
            orConditions.push({ doctorId: doctor._id });
        }
        if (doctor.userId && mongoose.Types.ObjectId.isValid(String(doctor.userId))) {
            orConditions.push({ doctorUserId: doctor.userId });
        }
        if (mongoose.Types.ObjectId.isValid(String(req.params.doctorId))) {
            orConditions.push({ doctorId: req.params.doctorId });
        }

        let bookedSlots = [];
        if (orConditions.length > 0) {
            const query = {
                $or: orConditions,
                appointmentDate: { $gte: startOfDay, $lte: endOfDay },
                status: { $ne: 'cancelled' }
            };

            const effectiveHospFilter = hospitalIdFilter || doctor.hospitalId;
            if (effectiveHospFilter) {
                query.hospitalId = effectiveHospFilter;
            }

            const appointments = await Appointment.find(query);
            bookedSlots = appointments.map(app => app.appointmentTime).filter(Boolean);
        }

        res.json({
            success: true,
            bookedSlots,
            available: isAvailableToday,
            dayName,
            startTime,
            endTime,
            timeSlots,
            doctor: {
                _id: doctor._id,
                name: doctor.name,
                availability: doctor.availability
            }
        });
    } catch (error) {
        console.error('Error fetching booked slots:', error);
        res.status(500).json({ success: false, message: 'Error fetching booked slots' });
    }
});

// ─── Clinic Patient Reports — GET /api/doctor/clinic-patients/:clinicPatientId/reports
// Allows doctors to view uploaded reports for a clinic patient
router.get('/clinic-patients/:clinicPatientId/reports', verifyToken, requireClinicalStaff, async (req, res) => {
    try {
        const patient = await ClinicPatient.findOne({
            _id: req.params.clinicPatientId,
            clinicId: req.hospitalId || req.user.hospitalId,
        }).select('name patientUid reports').lean();
        if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });
        res.json({ success: true, reports: patient.reports || [], patientName: patient.name, patientUid: patient.patientUid });
    } catch (err) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});


// ============================================================================
// FREE DOCTOR OPD PLAN (PHASE 3) ROUTES
// ============================================================================

// Module 1: Patient Monitoring
router.post('/patients/register', verifyToken, requireClinicalStaff, doctorOpdCtrl.registerPatient);
router.get('/patients/search', verifyToken, requireClinicalStaff, doctorOpdCtrl.searchPatients);
router.get('/patients/:patientId/overview', verifyToken, requireClinicalStaff, doctorOpdCtrl.getPatientOverview);

// Module 2: Doctor Patient Tray
router.get('/tray/today', verifyToken, requireClinicalStaff, doctorOpdCtrl.getTodayTray);
router.get('/tray', verifyToken, requireClinicalStaff, doctorOpdCtrl.getTodayTray);
router.patch('/tray/:appointmentId/start', verifyToken, requireClinicalStaff, doctorOpdCtrl.startConsultation);
router.patch('/tray/:appointmentId/complete', verifyToken, requireClinicalStaff, doctorOpdCtrl.completeConsultation);
router.patch('/tray/:appointmentId/status', verifyToken, requireClinicalStaff, doctorOpdCtrl.updateConsultationStatus);

// Module 3: Appointment Management
router.post('/appointments', verifyToken, requireClinicalStaff, doctorOpdCtrl.createDoctorAppointment);
router.patch('/appointments/:id/reschedule', verifyToken, requireClinicalStaff, doctorOpdCtrl.rescheduleDoctorAppointment);
router.patch('/appointments/:id/cancel', verifyToken, requireClinicalStaff, doctorOpdCtrl.cancelDoctorAppointment);
router.patch('/appointments/:id/start-consultation', verifyToken, requireClinicalStaff, doctorOpdCtrl.startConsultation);
router.patch('/appointments/:id/complete-consultation', verifyToken, requireClinicalStaff, doctorOpdCtrl.completeConsultation);
router.patch('/appointments/:id/status', verifyToken, requireClinicalStaff, doctorOpdCtrl.updateConsultationStatus);

// Module 4: Money Tracker
router.post('/money-tracker/record-fee', verifyToken, requireClinicalStaff, doctorOpdCtrl.recordPayment);
router.post('/appointments/:id/record-payment', verifyToken, requireClinicalStaff, doctorOpdCtrl.recordPayment);
router.get('/money-tracker/summary', verifyToken, requireClinicalStaff, doctorOpdCtrl.getMoneySummary);
router.get('/money-tracker/transactions', verifyToken, requireClinicalStaff, doctorOpdCtrl.getTransactions);

// Module 5: Revisit Schedule
router.post('/revisits/schedule', verifyToken, requireClinicalStaff, doctorOpdCtrl.saveFollowUpDate);
router.patch('/appointments/:id/follow-up', verifyToken, requireClinicalStaff, doctorOpdCtrl.saveFollowUpDate);
router.get('/revisits', verifyToken, requireClinicalStaff, doctorOpdCtrl.getRevisits);
router.post('/revisits/:appointmentId/book-appointment', verifyToken, requireClinicalStaff, doctorOpdCtrl.bookRevisitAppointment);

// Module 6: Prescriptions
router.post('/prescriptions', verifyToken, requireClinicalStaff, doctorOpdCtrl.savePrescription);
router.get('/prescriptions/patient/:patientId', verifyToken, requireClinicalStaff, doctorOpdCtrl.getPatientPrescriptions);

// Module 7: Basic OPD Reports
router.get('/reports/opd-summary', verifyToken, requireClinicalStaff, doctorOpdCtrl.getOpdSummaryReport);

module.exports = router;