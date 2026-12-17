const express = require('express');
const router = express.Router();
const ClinicalVisit = require('../models/clinicalVisit.model');
const { verifyToken } = require('../middleware/auth.middleware');
const { requireTenant } = require('../middleware/tenantMiddleware');
const { getTenantModels } = require('../db/tenantModels');
const auditLog = require('../middleware/audit.middleware');
const MasterLabReport = require('../models/labReport.model');
const MasterPharmacyOrder = require('../models/pharmacyOrder.model');
const hipAutoHook = require('../modules/abdmHip/hipAutoHook.service');

const verifyClinicalStaff = (req, res, next) => {
    const roleName = String(req.user?._roleData?.name || req.user?.role || '').toLowerCase().replace(/\s+/g, '');
    if (roleName === 'patient') {
        return res.status(403).json({ success: false, message: 'Clinical staff access required' });
    }
    return next();
};

const getClinicalModels = (req) => {
    if (req.tenantDb) {
        const t = getTenantModels(req.tenantDb);
        return {
            LabReport: t.LabReport || MasterLabReport,
            PharmacyOrder: t.PharmacyOrder || MasterPharmacyOrder,
        };
    }
    return { LabReport: MasterLabReport, PharmacyOrder: MasterPharmacyOrder };
};

router.use(verifyToken, verifyClinicalStaff, requireTenant);

// 1. NURSE: Create Visit & Add Vitals
router.post('/intake', async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const { patientId, vitals, intervalHistory, chiefComplaint } = req.body;

        const visit = new ClinicalVisit({
            patientId,
            hospitalId,   // RLS: scope to hospital
            intake: {
                filledBy: req.user.id,
                timestamp: new Date(),
                vitals,
                intervalHistory,
                chiefComplaint,
                completed: true
            },
            status: 'ready_for_doctor'
        });

        await visit.save();

        res.json({ success: true, data: visit });
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 2. DOCTOR: Get Patient History (Audited for DPDP & ABDM Milestone 2 Compliance)
router.get('/history/:patientId', auditLog('VIEW_CLINICAL_HISTORY', (req) => ({ model: 'ClinicalVisit', id: req.params.patientId })), async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const filter = { patientId: req.params.patientId, hospitalId };

        const history = await ClinicalVisit.find(filter)
            .sort({ visitDate: -1 })
            .populate('intake.filledBy', 'name')
            .populate('doctorConsultation.doctorId', 'name');

        res.json({ success: true, history });   // key: history (was: data)
    } catch (error) {
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

// 3. DOCTOR: Finalize Diagnosis
router.post('/diagnose/:visitId', async (req, res) => {
    try {
        const hospitalId = req.hospitalId || req.user.hospitalId;
        const { LabReport, PharmacyOrder } = getClinicalModels(req);
        const { diagnosis, prescription, labTests, notes } = req.body;

        // RLS: validate the visit belongs to this hospital before updating
        const visitFilter = { _id: req.params.visitId, hospitalId };

        const visit = await ClinicalVisit.findOneAndUpdate(
            visitFilter,
            {
                doctorConsultation: {
                    doctorId: req.user.id,
                    timestamp: new Date(),
                    diagnosis,
                    prescription,
                    labTests,
                    procedureAdvice: notes,
                    clinicalNotes: notes
                },
                status: 'completed'
            },
            { new: true }
        );

        if (!visit) return res.status(404).json({ message: 'Visit not found or access denied' });

        const io = req.app.get('io');
        const Notification = require('../models/notification.model');

        // A. CREATE PHARMACY ORDER — wrapped so it never blocks consultation completion
        if (prescription && prescription.length > 0) {
            try {
                    const Inventory = require('../models/inventory.model');
                    const itemsWithPrice = await Promise.all(prescription.map(async (p) => {
                        let baseUnitPrice = 0;
                        let rawName = p.medicine.trim();
                        let actualName = rawName.includes(' - ') ? rawName.substring(0, rawName.lastIndexOf(' - ')).trim() : rawName;
                        actualName = actualName.toLowerCase().trim();
                        const flexNamePattern = actualName.replace(/\s+/g, '\\s*');
                        
                        const invQuery = { hospitalId, name: { $regex: new RegExp(`^${flexNamePattern}$`, 'i') } };
                        
                        let invItem = await Inventory.findOne(invQuery);
                        if (!invItem) {
                            const fallbackQuery = { hospitalId, name: { $regex: new RegExp(flexNamePattern, 'i') } };
                            invItem = await Inventory.findOne(fallbackQuery);
                        }
                        
                        if (invItem) {
                            const s2b = invItem.unitConfig?.saleToBaseMultiplier || 1;
                            const sp = invItem.pricingConfig?.sellingPrice || invItem.sellingPrice || 0;
                            baseUnitPrice = sp / s2b;
                        }
                        
                        return {
                            medicineName: p.medicine,
                            frequency: p.dosage,
                            duration: p.duration,
                            price: baseUnitPrice
                        };
                    }));

                    const pharmacyOrder = new PharmacyOrder({
                        appointmentId: visit.appointmentId || visit._id,
                        patientId: visit.patientId.toString(),
                        userId: visit.patientId,
                        doctorId: req.user.id,
                        hospitalId: req.user.hospitalId || visit.hospitalId,
                        items: itemsWithPrice,
                        orderStatus: 'Upcoming',
                        paymentStatus: 'Pending'
                    });
                await pharmacyOrder.save();

                const notif = new Notification({
                    senderId: req.user.id,
                    recipientRole: 'pharmacy',
                    hospitalId: req.user.hospitalId,
                    message: 'New prescription received for dispensing.',
                    referenceType: 'PharmacyOrder',
                    referenceId: pharmacyOrder._id,
                    patientId: visit.patientId.toString()
                });
                await notif.save();
                if (io) io.to(`hospital_${hospitalId}`).emit('new_notification', notif);
            } catch (pharmacyErr) {
                console.error('Pharmacy order creation failed (non-blocking):', pharmacyErr.message);
            }
        }

        // B. CREATE LAB REQUEST — wrapped so it never blocks consultation completion
        if (labTests && labTests.length > 0) {
            try {
                const labReport = new LabReport({
                    appointmentId: visit.appointmentId || visit._id,
                    patientId: visit.patientId.toString(),
                    userId: visit.patientId,
                    doctorId: req.user.id,
                    hospitalId: req.user.hospitalId,    // RLS: set hospitalId
                    testNames: labTests,
                    testStatus: 'PENDING',
                    reportStatus: 'PENDING',
                    paymentStatus: 'PENDING'
                });
                await labReport.save();

                // Synchronize prescribed investigations into Phase 4 LMS LabOrder + Sample Collection Queue
                try {
                    const { syncPrescribedTestsToLmsOrder } = require('../services/lmsOrderSync.service');
                    await syncPrescribedTestsToLmsOrder({
                        hospitalId: req.user.hospitalId || visit.hospitalId,
                        appointmentId: visit.appointmentId || null,
                        clinicalVisitId: visit._id,
                        legacyLabReportId: labReport._id,
                        userId: visit.patientId,
                        patientId: visit.patientId ? visit.patientId.toString() : null,
                        doctorId: req.user.id || req.user._id,
                        doctorName: req.user.name || '',
                        labTests,
                        sourceModule: 'HMS_DOCTOR',
                        notes: diagnosis ? `Diagnosis: ${diagnosis}` : '',
                        actorId: req.user.id || req.user._id
                    });
                } catch (lmsSyncErr) {
                    console.error('[clinical diagnose -> LMS sync error]:', lmsSyncErr.message);
                }

                const notif = new Notification({
                    senderId: req.user.id,
                    recipientRole: 'lab',
                    hospitalId: req.user.hospitalId,
                    message: 'New lab test requested.',
                    referenceType: 'LabReport',
                    referenceId: labReport._id,
                    patientId: visit.patientId.toString()
                });
                await notif.save();
                if (io) io.to('lab').emit('new_notification', notif);
            } catch (labErr) {
                console.error('Lab report creation failed (non-blocking):', labErr.message);
            }
        }

        void hipAutoHook.onOpdConsultationCompleted({
            hospitalId: req.user.hospitalId || visit.hospitalId,
            appointmentId: visit.appointmentId || visit._id,
            sourceModel: visit.appointmentId ? 'Appointment' : 'ClinicalVisit',
            patientId: visit.patientId,
            patientModel: 'User',
            recordDate: visit.doctorConsultation?.timestamp || visit.createdAt || new Date(),
            hasConsultation: true,
            hasPrescription: Boolean(prescription && prescription.length > 0),
        }).catch(() => {});

        res.json({ success: true, data: visit });
    } catch (error) {
        console.error('Diagnosis Error:', error);
        res.status(500).json({ success: false, message: 'An internal error occurred' });
    }
});

module.exports = router;
