const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { verifyToken } = require('../middleware/auth.middleware');
const { resolveTenant } = require('../middleware/tenantMiddleware');
const { getTenantModels } = require('../db/tenantModels');
const MasterUser = require('../models/user.model');
const ClinicPatient = require('../models/clinicPatient.model');
const Hospital = require('../models/hospital.model');
const MasterInventory = require('../models/inventory.model');
const {
    VaccinationRecord: MasterVaccinationRecord,
    UIP_POLIO_SCHEDULE,
    computeDueDateFromStart,
    computeNextDueDateFromInterval
} = require('../models/vaccinationRecord.model');
const { sendVaccinationConfirmationEmail } = require('../services/vaccinationEmail.service');
const { toIstDayNumber, runDailyVaccinationReminders } = require('../services/vaccinationCron.service');

const normalizeVaccineKey = (name) => String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();

const CLINICAL_ROLES = new Set([
    'doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor', 'residentdoctor',
    'doctor_assistant', 'doctor assistant', 'doctorassistant', 'assistant', 'clinical assistant', 'clinicalassistant',
    'nurse', 'staffnurse', 'headnurse',
    'reception', 'receptionist', 'frontdesk',
    'hospitaladmin', 'hospital administrator', 'clinicadmin', 'clinic administrator',
    'admin', 'superadmin', 'centraladmin'
]);

function getNormalizedRoles(user = {}) {
    const baseRole = String(user.role || '').toLowerCase().trim();
    const dynRole = String(user._roleData?.name || '').toLowerCase().trim();
    const permissions = Array.isArray(user._roleData?.permissions) ? user._roleData.permissions : [];
    const isStaff = CLINICAL_ROLES.has(baseRole) ||
        CLINICAL_ROLES.has(dynRole) ||
        baseRole.includes('doctor') ||
        baseRole.includes('assistant') ||
        baseRole.includes('nurse') ||
        dynRole.includes('doctor') ||
        dynRole.includes('assistant') ||
        dynRole.includes('nurse') ||
        permissions.includes('*');
    const isPatient = baseRole === 'patient' || dynRole === 'patient';
    return { baseRole, dynRole, isStaff, isPatient };
}

function getScopedModels(req) {
    if (req.tenantDb) {
        const tenantModels = getTenantModels(req.tenantDb);
        return {
            VaccinationRecord: tenantModels.VaccinationRecord,
            User: tenantModels.User,
            Inventory: tenantModels.Inventory || MasterInventory
        };
    }
    return {
        VaccinationRecord: MasterVaccinationRecord,
        User: MasterUser,
        Inventory: MasterInventory
    };
}

async function resolvePatientSummary(UserModel, hospitalId, patientIdInput) {
    if (!patientIdInput) return null;
    const isObjId = mongoose.Types.ObjectId.isValid(patientIdInput) && String(patientIdInput).length === 24;
    const idQuery = isObjId ? { _id: patientIdInput } : { $or: [{ patientId: patientIdInput }, { mrn: patientIdInput }] };
    const scopedQuery = hospitalId ? { ...idQuery, hospitalId } : idQuery;

    let patient = await UserModel.findOne(scopedQuery)
        .select('_id name email phone patientId mrn dob age gender hospitalId')
        .lean();

    if (!patient) {
        patient = await MasterUser.findOne(scopedQuery)
            .select('_id name email phone patientId mrn dob age gender hospitalId')
            .lean();
    }
    if (!patient) {
        patient = await ClinicPatient.findOne(scopedQuery)
            .select('_id name email phone patientId mrn dob age gender hospitalId')
            .lean();
    }
    return patient;
}

// 1. GET /api/vaccinations/schedule-template
router.get('/schedule-template', verifyToken, (req, res) => {
    res.json({
        success: true,
        scheduleName: 'India UIP Polio Schedule',
        doses: UIP_POLIO_SCHEDULE
    });
});

// 1b. GET /api/vaccinations/patients/search — role-safe patient search for immunization assignment
router.get('/patients/search', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff } = getNormalizedRoles(req.user);
        if (!isStaff) {
            return res.status(403).json({ success: false, message: 'Clinical staff access required.' });
        }
        const hospitalId = req.hospitalId || req.user?.hospitalId || null;
        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required.' });
        }

        const q = String(req.query.q || '').trim();
        const { User } = getScopedModels(req);
        const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const filter = { hospitalId };
        if (q) {
            const rx = new RegExp(escapeRx(q), 'i');
            filter.$or = [{ name: rx }, { patientId: rx }, { mrn: rx }, { phone: rx }, { email: rx }];
        }

        let patients = await User.find({ ...filter, role: 'patient' })
            .select('_id name email phone patientId mrn dob age gender')
            .sort({ updatedAt: -1 })
            .limit(20)
            .lean();

        if (patients.length === 0) {
            patients = await MasterUser.find({ ...filter, role: 'patient' })
                .select('_id name email phone patientId mrn dob age gender')
                .sort({ updatedAt: -1 })
                .limit(20)
                .lean();
        }

        res.json({ success: true, patients });
    } catch (error) {
        console.error('[Vaccinations Patient Search] Error:', error);
        res.status(500).json({ success: false, message: 'Failed to search patients.' });
    }
});

// 2. GET /api/vaccinations/patient/:patientId — patient's complete immunization timeline
router.get('/patient/:patientId', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff, isPatient } = getNormalizedRoles(req.user);
        const hospitalId = req.hospitalId || req.user?.hospitalId || null;

        if (!isStaff && !isPatient) {
            return res.status(403).json({ success: false, message: 'Not authorized to view vaccination records.' });
        }
        if (isPatient && String(req.user?._id || req.user?.patientId) !== String(req.params.patientId)) {
            return res.status(403).json({ success: false, message: 'Patients can only view their own vaccination records.' });
        }
        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required.' });
        }

        const { VaccinationRecord, User } = getScopedModels(req);
        const patient = await resolvePatientSummary(User, hospitalId, req.params.patientId);
        const targetPatientId = patient?._id || req.params.patientId;

        if (!mongoose.Types.ObjectId.isValid(targetPatientId)) {
            return res.status(404).json({ success: false, message: 'Patient not found.' });
        }

        const records = await VaccinationRecord.find({
            hospitalId,
            patientId: targetPatientId
        })
            .sort({ dueDate: 1, doseNumber: 1, createdAt: 1 })
            .lean();

        const todayNum = toIstDayNumber(new Date());
        const enriched = records.map((rec) => {
            const dueNum = toIstDayNumber(rec.dueDate);
            const isOverdue = rec.status === 'pending' && dueNum !== null && todayNum !== null && dueNum < todayNum;
            const isDueToday = rec.status === 'pending' && dueNum !== null && todayNum !== null && dueNum === todayNum;
            return {
                ...rec,
                isOverdue,
                isDueToday
            };
        });

        const completedCount = enriched.filter(r => r.status === 'completed').length;
        const overdueCount = enriched.filter(r => r.isOverdue || r.status === 'missed').length;
        const pendingList = enriched.filter(r => r.status === 'pending');
        const nextDose = pendingList.length > 0 ? pendingList[0] : null;

        res.json({
            success: true,
            patient: patient || null,
            records: enriched,
            summary: {
                total: enriched.length,
                completed: completedCount,
                pending: pendingList.length,
                overdue: overdueCount,
                nextDose
            }
        });
    } catch (error) {
        console.error('[Vaccinations Patient Timeline] Error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to fetch vaccination timeline.' });
    }
});

// 3. GET /api/vaccinations/dashboard — Due Today, Upcoming, Overdue, Completed for hospital
router.get('/dashboard', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff } = getNormalizedRoles(req.user);
        if (!isStaff) {
            return res.status(403).json({ success: false, message: 'Clinical staff access required.' });
        }
        const hospitalId = req.hospitalId || req.user?.hospitalId || null;
        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required.' });
        }

        const { VaccinationRecord, User, Inventory } = getScopedModels(req);
        const searchQ = String(req.query.search || '').trim().toLowerCase();

        let inventoryItems = [];
        try {
            const rawInv = await Inventory.find({ hospitalId })
                .select('_id name salt category stock')
                .sort({ name: 1 })
                .lean();
            inventoryItems = rawInv.map(m => ({
                _id: m._id,
                name: m.name,
                genericName: m.salt || '',
                category: m.category || '',
                stock: m.stock ?? 0
            }));
        } catch {
            inventoryItems = [];
        }

        const records = await VaccinationRecord.find({ hospitalId })
            .sort({ dueDate: 1, doseNumber: 1 })
            .lean();

        // Backfill missing patient names/emails from tenant User collection cleanly
        const missingIds = [...new Set(
            records
                .filter(r => (!r.patientName || !r.patientMrn) && r.patientId)
                .map(r => String(r.patientId))
        )];
        const patientMap = new Map();
        if (missingIds.length > 0 && User) {
            const users = await User.find({ _id: { $in: missingIds }, hospitalId })
                .select('_id name email phone patientId mrn dob')
                .lean();
            users.forEach(u => patientMap.set(String(u._id), u));
        }

        const todayNum = toIstDayNumber(new Date());
        const dueToday = [];
        const upcoming = [];
        const overdue = [];
        const completed = [];
        const seenPendingKeys = new Set();

        for (const rawRec of records) {
            const p = patientMap.get(String(rawRec.patientId));
            const rec = {
                ...rawRec,
                patientName: rawRec.patientName || p?.name || 'Patient',
                patientMrn: rawRec.patientMrn || p?.patientId || p?.mrn || '',
                parentEmail: rawRec.parentEmail || p?.email || '',
                patientPhone: rawRec.patientPhone || p?.phone || ''
            };

            if (searchQ) {
                const docName = typeof rec.prescribedBy === 'string' ? rec.prescribedBy : (rec.prescribedBy?.name || '');
                const hay = `${rec.patientName} ${rec.patientMrn} ${rec.vaccineName} ${rec.category || ''} ${docName} ${rec.parentEmail}`.toLowerCase();
                if (!hay.includes(searchQ)) continue;
            }

            if (rec.status === 'completed') {
                completed.push(rec);
                continue;
            }

            const dueNum = toIstDayNumber(rec.dueDate);
            const dedupeKey = `${String(rec.patientId || rec.patientMrn || rec._id)}|${normalizeVaccineKey(rec.vaccineName)}|${dueNum ?? 'nodate'}`;
            if (seenPendingKeys.has(dedupeKey)) {
                continue;
            }
            seenPendingKeys.add(dedupeKey);

            if (rec.status === 'missed' || (dueNum !== null && todayNum !== null && dueNum < todayNum)) {
                overdue.push({ ...rec, isOverdue: true, daysOverdue: todayNum && dueNum ? todayNum - dueNum : 0 });
            } else if (dueNum !== null && todayNum !== null && dueNum === todayNum) {
                dueToday.push({ ...rec, isDueToday: true });
            } else {
                upcoming.push({ ...rec, daysUntilDue: todayNum && dueNum ? dueNum - todayNum : null });
            }
        }

        // Most recently given doses first for Completed list
        completed.sort((a, b) => new Date(b.administeredDate || b.updatedAt) - new Date(a.administeredDate || a.updatedAt));

        res.json({
            success: true,
            dueToday,
            upcoming,
            overdue,
            completed,
            counts: {
                dueToday: dueToday.length,
                upcoming: upcoming.length,
                overdue: overdue.length,
                completed: completed.length,
                total: dueToday.length + upcoming.length + overdue.length + completed.length
            },
            inventoryItems,
            template: UIP_POLIO_SCHEDULE
        });
    } catch (error) {
        console.error('[Vaccinations Dashboard] Error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to load vaccination dashboard.' });
    }
});

// 4. POST /api/vaccinations/assign-schedule — auto-generate India UIP Polio schedule or add custom vaccines
router.post('/assign-schedule', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff } = getNormalizedRoles(req.user);
        if (!isStaff) {
            return res.status(403).json({ success: false, message: 'Clinical staff access required.' });
        }

        const hospitalId = req.hospitalId || req.user?.hospitalId || null;
        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required.' });
        }

        const {
            patientId,
            dob,
            startDate,
            scheduleType = 'INDIA_UIP_POLIO',
            parentEmail = '',
            customVaccines = [],
            vaccineName,
            doseNumber,
            dueDate,
            notes
        } = req.body || {};

        if (!patientId) {
            return res.status(400).json({ success: false, message: 'patientId is required.' });
        }

        const { VaccinationRecord, User } = getScopedModels(req);
        const patient = await resolvePatientSummary(User, hospitalId, patientId);
        if (!patient) {
            return res.status(404).json({ success: false, message: 'Patient not found in this hospital.' });
        }

        const resolvedEmail = (parentEmail || patient.email || '').trim().toLowerCase();
        const anchorDate = startDate || dob || patient.dob || new Date();

        // Build list of candidate doses to create
        const plannedDoses = [];

        if (scheduleType === 'INDIA_UIP_POLIO') {
            for (const step of UIP_POLIO_SCHEDULE) {
                plannedDoses.push({
                    vaccineName: step.vaccineName,
                    doseNumber: step.doseNumber,
                    scheduleTemplate: 'INDIA_UIP_POLIO',
                    dueDate: computeDueDateFromStart(anchorDate, { offsetDays: step.offsetDays, offsetMonths: step.offsetMonths }),
                    notes: step.notes
                });
            }
        }

        const customList = Array.isArray(customVaccines) ? [...customVaccines] : [];
        if (vaccineName && String(vaccineName).trim()) {
            customList.push({ vaccineName, doseNumber: doseNumber || 1, dueDate: dueDate || anchorDate, notes: notes || '' });
        }

        for (const item of customList) {
            if (!item || !String(item.vaccineName || '').trim()) continue;
            plannedDoses.push({
                vaccineName: String(item.vaccineName).trim(),
                doseNumber: Math.max(1, Number(item.doseNumber) || 1),
                scheduleTemplate: 'CUSTOM',
                dueDate: computeDueDateFromStart(item.dueDate || anchorDate),
                notes: String(item.notes || '').trim()
            });
        }

        if (plannedDoses.length === 0) {
            return res.status(400).json({ success: false, message: 'No vaccine schedule or custom dose provided.' });
        }

        // Prevent duplicates for the exact same patient + vaccineName + doseNumber
        const existing = await VaccinationRecord.find({
            hospitalId,
            patientId: patient._id
        }).select('vaccineName doseNumber').lean();

        const existingKeys = new Set(
            existing.map(e => `${String(e.vaccineName || '').toLowerCase()}#${Number(e.doseNumber) || 1}`)
        );

        const toInsert = [];
        let skippedCount = 0;

        for (let i = 0; i < plannedDoses.length; i++) {
            const d = plannedDoses[i];
            const key = `${d.vaccineName.toLowerCase()}#${d.doseNumber}`;
            if (existingKeys.has(key)) {
                skippedCount += 1;
                continue;
            }
            existingKeys.add(key);

            const nextPlanned = plannedDoses[i + 1] || null;
            toInsert.push({
                hospitalId,
                patientId: patient._id,
                patientName: patient.name || '',
                patientMrn: patient.patientId || patient.mrn || '',
                parentEmail: resolvedEmail,
                patientPhone: patient.phone || '',
                vaccineName: d.vaccineName,
                doseNumber: d.doseNumber,
                scheduleTemplate: d.scheduleTemplate,
                status: 'pending',
                dueDate: d.dueDate,
                nextDoseDate: nextPlanned ? nextPlanned.dueDate : null,
                notes: d.notes || ''
            });
        }

        const inserted = toInsert.length > 0 ? await VaccinationRecord.insertMany(toInsert) : [];

        res.status(201).json({
            success: true,
            message: inserted.length > 0
                ? `Assigned ${inserted.length} vaccination dose(s) cleanly${skippedCount > 0 ? ` (${skippedCount} existing skipped)` : ''}.`
                : 'All selected vaccine doses are already assigned to this patient.',
            createdCount: inserted.length,
            skippedCount,
            records: inserted
        });
    } catch (error) {
        console.error('[Vaccinations Assign Schedule] Error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to assign vaccination schedule.' });
    }
});

// 5. POST /api/vaccinations/:id/complete — mark dose as given & immediately send confirmation email
router.post('/:id/complete', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff } = getNormalizedRoles(req.user);
        if (!isStaff) {
            return res.status(403).json({ success: false, message: 'Clinical staff access required.' });
        }
        const hospitalId = req.hospitalId || req.user?.hospitalId || null;
        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required.' });
        }

        const { VaccinationRecord, User } = getScopedModels(req);
        const record = await VaccinationRecord.findOne({
            _id: req.params.id,
            hospitalId
        });

        if (!record) {
            return res.status(404).json({ success: false, message: 'Vaccination record not found.' });
        }

        const {
            administeredDate,
            batchNumber = '',
            notes = '',
            nextDoseDate,
            nextVaccineName = '',
            nextVaccineCategory = '',
            scheduleNext,
            parentEmail,
            additionalRecordIds = []
        } = req.body || {};

        const trimmedNextName = String(nextVaccineName || '').trim();
        const isCourseCompleted = scheduleNext === false || trimmedNextName.toUpperCase() === 'NONE';

        if (!isCourseCompleted && trimmedNextName && nextDoseDate) {
            const explicitCheck = computeDueDateFromStart(nextDoseDate);
            const todayIst = toIstDayNumber(new Date());
            const nextIst = toIstDayNumber(explicitCheck);
            if (todayIst !== null && nextIst !== null && nextIst < todayIst) {
                return res.status(400).json({
                    success: false,
                    message: 'Next dose due date cannot be in the past.'
                });
            }
        }

        const givenDateObj = administeredDate ? computeDueDateFromStart(administeredDate) : new Date();
        const givenByActor = {
            userId: req.user?._id || null,
            name: req.user?.name || req.user?.username || 'Clinical Staff',
            role: req.user?._roleData?.name || req.user?.role || 'Staff'
        };
        record.status = 'completed';
        record.administeredDate = givenDateObj;
        if (batchNumber !== undefined) record.batchNumber = String(batchNumber).trim();
        if (notes !== undefined && String(notes).trim() !== '') record.notes = String(notes).trim();
        record.givenBy = givenByActor;

        // Also fetch any additional selected patient records for batch administration in one visit
        const cleanExtraIds = Array.isArray(additionalRecordIds)
            ? additionalRecordIds
                .filter(extraId => extraId && String(extraId) !== String(record._id) && mongoose.Types.ObjectId.isValid(extraId))
            : [];
        const extraRecords = cleanExtraIds.length > 0
            ? await VaccinationRecord.find({
                _id: { $in: cleanExtraIds },
                hospitalId,
                patientId: record.patientId,
                status: { $ne: 'completed' }
            })
            : [];

        // Resolve patient & parent email
        const patient = await resolvePatientSummary(User, hospitalId, record.patientId);
        const effectiveEmail = (parentEmail || record.parentEmail || patient?.email || '').trim().toLowerCase();
        if (effectiveEmail && parentEmail !== undefined) {
            record.parentEmail = effectiveEmail;
        } else if (effectiveEmail && !record.parentEmail) {
            record.parentEmail = effectiveEmail;
        }
        if (patient?.name && !record.patientName) record.patientName = patient.name;
        if ((patient?.patientId || patient?.mrn) && !record.patientMrn) {
            record.patientMrn = patient.patientId || patient.mrn;
        }

        let nextPendingDose = null;
        let effectiveNextDate = null;
        let effectiveNextVaccine = '';
        let nextVaccineLabel = null;

        if (!isCourseCompleted) {
            if (trimmedNextName && nextDoseDate) {
                // Assistant explicitly picked next vaccine (same or different) and next due date
                const explicitNext = computeDueDateFromStart(nextDoseDate);
                const explicitNextDay = toIstDayNumber(explicitNext);
                const targetKey = normalizeVaccineKey(trimmedNextName);
                effectiveNextDate = explicitNext;
                effectiveNextVaccine = trimmedNextName;
                const sameVaccine = targetKey === normalizeVaccineKey(record.vaccineName);
                const nextDoseNum = sameVaccine ? (Number(record.doseNumber) || 1) + 1 : 1;

                // Reuse any existing pending record for the same patient & normalized vaccine (on the same due date or appointment)
                const pendingForPatient = await VaccinationRecord.find({
                    hospitalId,
                    patientId: record.patientId,
                    _id: { $ne: record._id },
                    status: 'pending'
                }).sort({ dueDate: 1, doseNumber: 1 }).lean();

                const matchingPending = pendingForPatient.find((cand) => {
                    if (normalizeVaccineKey(cand.vaccineName) !== targetKey) return false;
                    const candDay = toIstDayNumber(cand.dueDate);
                    const sameDate = explicitNextDay !== null && candDay === explicitNextDay;
                    const sameAppt = record.appointmentId && cand.appointmentId && String(cand.appointmentId) === String(record.appointmentId);
                    return sameDate || sameAppt;
                });

                if (matchingPending) {
                    const updatedFields = {
                        dueDate: explicitNext,
                        ...(effectiveEmail ? { parentEmail: effectiveEmail } : {}),
                        ...(nextVaccineCategory ? { category: String(nextVaccineCategory).trim() } : {})
                    };
                    await VaccinationRecord.updateOne(
                        { _id: matchingPending._id },
                        { $set: updatedFields }
                    );
                    nextPendingDose = { ...matchingPending, ...updatedFields };
                    nextVaccineLabel = matchingPending.vaccineName;
                } else {
                    const createdNext = await VaccinationRecord.create({
                        hospitalId,
                        patientId: record.patientId,
                        patientName: record.patientName || patient?.name || '',
                        patientMrn: record.patientMrn || patient?.patientId || patient?.mrn || '',
                        parentEmail: effectiveEmail,
                        patientPhone: record.patientPhone || patient?.phone || '',
                        category: String(nextVaccineCategory || record.category || '').trim(),
                        vaccineName: trimmedNextName,
                        doseNumber: nextDoseNum,
                        scheduleTemplate: 'ASSISTANT_FOLLOWUP',
                        status: 'pending',
                        dueDate: explicitNext,
                        prescribedBy: record.prescribedBy || undefined,
                        appointmentId: record.appointmentId || null,
                        notes: `Follow-up scheduled after ${record.vaccineName} (Dose #${record.doseNumber})`
                    });
                    nextPendingDose = createdNext.toObject();
                    nextVaccineLabel = createdNext.vaccineName;
                }
            } else if (scheduleNext === undefined) {
                // Backward compatibility (e.g., PatientVaccinationCard quick-complete or pre-scheduled UIP series)
                let existingPending = await VaccinationRecord.findOne({
                    hospitalId,
                    patientId: record.patientId,
                    _id: { $ne: record._id },
                    status: 'pending'
                })
                    .sort({ dueDate: 1, doseNumber: 1 })
                    .lean();

                if (nextDoseDate) {
                    const explicitNext = computeDueDateFromStart(nextDoseDate);
                    effectiveNextDate = explicitNext;
                    if (existingPending) {
                        effectiveNextVaccine = existingPending.vaccineName;
                        nextVaccineLabel = `${existingPending.vaccineName} (Dose #${existingPending.doseNumber})`;
                        await VaccinationRecord.updateOne(
                            { _id: existingPending._id },
                            {
                                $set: {
                                    dueDate: explicitNext,
                                    ...(effectiveEmail ? { parentEmail: effectiveEmail } : {})
                                }
                            }
                        );
                        nextPendingDose = { ...existingPending, dueDate: explicitNext };
                    } else {
                        const nextDoseNum = (Number(record.doseNumber) || 1) + 1;
                        const createdNext = await VaccinationRecord.create({
                            hospitalId,
                            patientId: record.patientId,
                            patientName: record.patientName || patient?.name || '',
                            patientMrn: record.patientMrn || patient?.patientId || patient?.mrn || '',
                            parentEmail: effectiveEmail,
                            patientPhone: record.patientPhone || patient?.phone || '',
                            category: record.category || '',
                            vaccineName: record.vaccineName,
                            doseNumber: nextDoseNum,
                            scheduleTemplate: record.scheduleTemplate || 'OPD_PRESCRIBED',
                            status: 'pending',
                            dueDate: explicitNext,
                            intervalDays: record.intervalDays || null,
                            intervalLabel: record.intervalLabel || '',
                            prescribedBy: record.prescribedBy || undefined,
                            appointmentId: record.appointmentId || null,
                            inventoryItemId: record.inventoryItemId || null,
                            notes: `Follow-up dose scheduled after Dose #${record.doseNumber}`
                        });
                        nextPendingDose = createdNext.toObject();
                        effectiveNextVaccine = createdNext.vaccineName;
                        nextVaccineLabel = `${createdNext.vaccineName} (Dose #${createdNext.doseNumber})`;
                    }
                } else if (existingPending) {
                    nextPendingDose = existingPending;
                    effectiveNextDate = existingPending.dueDate;
                    effectiveNextVaccine = existingPending.vaccineName;
                    nextVaccineLabel = `${existingPending.vaccineName} (Dose #${existingPending.doseNumber})`;
                } else if (record.nextDoseDate || record.intervalDays) {
                    const calculated = record.nextDoseDate
                        ? computeDueDateFromStart(record.nextDoseDate)
                        : computeNextDueDateFromInterval(givenDateObj, record.intervalDays).nextDate;
                    if (calculated) {
                        effectiveNextDate = calculated;
                        const nextDoseNum = (Number(record.doseNumber) || 1) + 1;
                        const createdNext = await VaccinationRecord.create({
                            hospitalId,
                            patientId: record.patientId,
                            patientName: record.patientName || patient?.name || '',
                            patientMrn: record.patientMrn || patient?.patientId || patient?.mrn || '',
                            parentEmail: effectiveEmail,
                            patientPhone: record.patientPhone || patient?.phone || '',
                            category: record.category || '',
                            vaccineName: record.vaccineName,
                            doseNumber: nextDoseNum,
                            scheduleTemplate: record.scheduleTemplate || 'OPD_PRESCRIBED',
                            status: 'pending',
                            dueDate: calculated,
                            intervalDays: record.intervalDays || null,
                            intervalLabel: record.intervalLabel || '',
                            prescribedBy: record.prescribedBy || undefined,
                            appointmentId: record.appointmentId || null,
                            inventoryItemId: record.inventoryItemId || null,
                            notes: `Follow-up dose (${record.intervalLabel || 'Scheduled'}) after Dose #${record.doseNumber}`
                        });
                        nextPendingDose = createdNext.toObject();
                        effectiveNextVaccine = createdNext.vaccineName;
                        nextVaccineLabel = `${createdNext.vaccineName} (Dose #${createdNext.doseNumber})`;
                    }
                }
            }
        }

        record.nextVaccineName = effectiveNextVaccine;
        record.nextDoseDate = effectiveNextDate;
        await record.save();

        // Apply identical completion metadata to any additional batch-administered vaccines for this patient
        for (const extraRec of extraRecords) {
            extraRec.status = 'completed';
            extraRec.administeredDate = givenDateObj;
            if (batchNumber !== undefined) extraRec.batchNumber = String(batchNumber).trim();
            if (notes !== undefined && String(notes).trim() !== '') extraRec.notes = String(notes).trim();
            extraRec.givenBy = givenByActor;
            if (effectiveEmail) extraRec.parentEmail = effectiveEmail;
            extraRec.nextVaccineName = effectiveNextVaccine;
            extraRec.nextDoseDate = effectiveNextDate;
            await extraRec.save();
        }

        const allCompletedRecords = [record, ...extraRecords];
        const allVaccineNamesStr = allCompletedRecords.map(r => r.vaccineName).filter(Boolean).join(', ');

        // Fetch hospital details & immediately dispatch a single confirmation HTML email
        const hospital = await Hospital.findById(hospitalId)
            .select('name address city state phone')
            .lean();

        const emailStatus = await sendVaccinationConfirmationEmail({
            hospitalId,
            childName: record.patientName || patient?.name || 'Child',
            parentEmail: effectiveEmail,
            mrn: record.patientMrn || patient?.patientId || patient?.mrn || '',
            vaccineName: allVaccineNamesStr || record.vaccineName,
            doseNumber: record.doseNumber,
            administeredDate: record.administeredDate,
            batchNumber: record.batchNumber,
            givenByName: record.givenBy?.name,
            nextVaccineName: nextVaccineLabel,
            nextDoseDate: effectiveNextDate,
            hospitalName: hospital?.name,
            hospitalAddress: hospital ? [hospital.address, hospital.city, hospital.state].filter(Boolean).join(', ') : '',
            hospitalPhone: hospital?.phone
        });

        if (emailStatus?.sent) {
            const completedIds = allCompletedRecords.map(r => r._id);
            record.remindersSent = {
                ...(record.remindersSent || {}),
                confirmation: true
            };
            await VaccinationRecord.updateMany(
                { _id: { $in: completedIds } },
                { $set: { 'remindersSent.confirmation': true } }
            );
        }

        const emailSent = Boolean(emailStatus?.sent);
        const emailError = emailSent
            ? null
            : (emailStatus?.error || emailStatus?.reason || 'Failed to send confirmation email.');

        res.json({
            success: true,
            message: allCompletedRecords.length > 1
                ? `${allCompletedRecords.length} vaccines (${allVaccineNamesStr}) marked as given.`
                : `${record.vaccineName} (Dose #${record.doseNumber}) marked as given.`,
            completedCount: allCompletedRecords.length,
            record,
            completedRecords: allCompletedRecords,
            nextDose: nextPendingDose ? { ...nextPendingDose, dueDate: effectiveNextDate } : null,
            emailSent,
            emailError,
            emailStatus
        });
    } catch (error) {
        console.error('[Vaccinations Complete Dose] Error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to mark vaccination as completed.' });
    }
});

// 6. DELETE /api/vaccinations/:id — delete a pending dose if needed
router.delete('/:id', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff } = getNormalizedRoles(req.user);
        if (!isStaff) {
            return res.status(403).json({ success: false, message: 'Clinical staff access required.' });
        }
        const hospitalId = req.hospitalId || req.user?.hospitalId || null;
        if (!hospitalId) {
            return res.status(400).json({ success: false, message: 'Hospital context is required.' });
        }

        const { VaccinationRecord } = getScopedModels(req);
        const deleted = await VaccinationRecord.findOneAndDelete({
            _id: req.params.id,
            hospitalId
        });

        if (!deleted) {
            return res.status(404).json({ success: false, message: 'Vaccination record not found.' });
        }

        res.json({ success: true, message: 'Vaccination dose removed.' });
    } catch (error) {
        console.error('[Vaccinations Delete] Error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to remove vaccination dose.' });
    }
});

// 7. POST /api/vaccinations/trigger-reminders — manual trigger for admins/staff testing
router.post('/trigger-reminders', verifyToken, resolveTenant, async (req, res) => {
    try {
        const { isStaff } = getNormalizedRoles(req.user);
        if (!isStaff) {
            return res.status(403).json({ success: false, message: 'Staff access required.' });
        }
        const summary = await runDailyVaccinationReminders();
        res.json({ success: true, summary });
    } catch (error) {
        console.error('[Vaccinations Manual Reminder Trigger] Error:', error);
        res.status(500).json({ success: false, message: error.message || 'Failed to run reminder check.' });
    }
});

module.exports = router;
