'use strict';
/**
 * abdm.scanShare.routes.js — Tenant-scoped Reception & Clinic Scan & Share Counter API.
 * Base mount: /api/abdm/scan-share
 */
const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const router = express.Router();
const { verifyToken } = require('../../middleware/auth.middleware');
const { abdmStatusLimiter } = require('../../middleware/rateLimiter');
const abhaController = require('./abha.controller');
const config = require('./abdm.config');
const client = require('./abdm.client');
const Hospital = require('../../models/hospital.model');
const User = require('../../models/user.model');
const ClinicPatient = require('../../models/clinicPatient.model');
const AbdmScanShareQueue = require('../../models/abdmScanShareQueue.model');
const AbdmReviewAudit = require('../../models/abdmReviewAudit.model');
const identityService = require('./abdm.identity.service');
const { generateSmartMRN } = require('../../routes/reception.routes');
const { processInbox } = require('./abdm.inbox.processor');
const AbdmInbox = require('../../models/abdmInbox.model');

router.use(verifyToken);

const hId = (req) => req.effectiveHospitalId;
const uId = (req) => (req.user && (req.user._id || req.user.id || req.user.userId)) || null;

// Reject patient self-portal role on facility Scan & Share counter routes
function requireFacilityStaffOnly(req, res, next) {
    const roleStr = String((req.user?._roleData?.name) || req.user?.role || '').toLowerCase().trim();
    if (roleStr === 'patient') {
        return res.status(403).json({ success: false, message: 'Facility staff authorization required for Scan & Share counter actions.' });
    }
    return next();
}

router.use(abhaController.authorizeAbhaFacilityAccess, requireFacilityStaffOnly, abdmStatusLimiter);

const abdmPatientSearchRegexEscape = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function allocateSequentialTokenNumber(hospitalId) {
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    try {
        if (typeof AbdmScanShareQueue.countDocuments === 'function') {
            const countToday = await AbdmScanShareQueue.countDocuments({
                hospitalId,
                tokenNumber: { $ne: null },
                receivedAt: { $gte: dayStart },
            });
            return String(101 + Number(countToday || 0));
        }
    } catch (_) {}
    return String(crypto.randomInt(100, 999));
}

// 1. Scan & Share counter readiness + official QR code payload (fail-closed when !enabled)
router.get('/status', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const counterId = String(req.query.counterId || 'OPD-COUNTER-1').trim().slice(0, 64) || 'OPD-COUNTER-1';
        const hospital = await Hospital.findById(hospitalId).select('_id name clinicType code abdm').lean();
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital or clinic not found' });

        const hipId = (hospital.abdm && hospital.abdm.hipId) || null;
        const enabled = Boolean(hospital.abdm && hospital.abdm.enabled && hipId);
        const qrPayloadUrl = enabled
            ? `${config.phrWebBase}/share-profile?hip-id=${encodeURIComponent(hipId)}&counter-id=${encodeURIComponent(counterId)}`
            : null;
        const qrDataUrl = qrPayloadUrl ? await QRCode.toDataURL(qrPayloadUrl, { width: 280, margin: 2 }) : null;
        const qrSvg = qrPayloadUrl ? await QRCode.toString(qrPayloadUrl, { type: 'svg', margin: 2 }) : null;
        const savedCounters = (hospital.abdm && Array.isArray(hospital.abdm.counters) && hospital.abdm.counters.length > 0)
            ? hospital.abdm.counters.filter((c) => c && c.active !== false)
            : [{ counterId: 'OPD-COUNTER-1', label: 'Main OPD Registration Counter', active: true }];

        const now = new Date();
        await AbdmScanShareQueue.updateMany(
            { hospitalId, status: { $in: ['PENDING', 'MANUAL_REVIEW'] }, expiresAt: { $lte: now } },
            { $set: { status: 'EXPIRED' } }
        ).catch(() => {});

        const [pendingCount, manualReviewCount, processedCount, expiredCount, failedCount, rejectedCount] = await Promise.all([
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'PENDING' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'MANUAL_REVIEW' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'PROCESSED' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'EXPIRED' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'FAILED' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'REJECTED' }),
        ]);

        return res.json({
            success: true,
            hospitalId: String(hospital._id),
            facilityName: hospital.name,
            clinicType: hospital.clinicType || 'hospital',
            hipRegistered: enabled,
            hipId,
            counterId,
            counters: savedCounters,
            tokenTtlMinutes: 30,
            qrGeneratedAt: now.toISOString(),
            qrPayloadUrl,
            qrDataUrl,
            qrSvg,
            counts: {
                pending: pendingCount,
                manualReview: manualReviewCount,
                processed: processedCount,
                expired: expiredCount,
                failed: failedCount,
                rejected: rejectedCount,
            },
        });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to load Scan & Share status' });
    }
});

// 1b. Managed Facility Counter configuration
router.post('/counters', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const counterId = String(req.body?.counterId || '').trim().replace(/\s+/g, '-').slice(0, 64);
        const label = String(req.body?.label || counterId).trim().slice(0, 100);
        if (!counterId || !/^[a-zA-Z0-9_-]{2,64}$/.test(counterId)) {
            return res.status(400).json({ success: false, message: 'Counter ID must be 2–64 alphanumeric, dash, or underscore characters.' });
        }
        const hospital = await Hospital.findById(hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital or clinic not found' });
        hospital.abdm = hospital.abdm || {};
        const existing = Array.isArray(hospital.abdm.counters) ? hospital.abdm.counters : [];
        const filtered = existing.filter((c) => c && c.counterId !== counterId);
        filtered.push({ counterId, label, active: true, createdAt: new Date() });
        hospital.abdm.counters = filtered;
        await hospital.save();
        return res.json({ success: true, counters: hospital.abdm.counters });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to save counter' });
    }
});

router.delete('/counters/:counterId', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const counterId = String(req.params.counterId || '').trim();
        const hospital = await Hospital.findById(hospitalId);
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital or clinic not found' });
        const existing = (hospital.abdm && Array.isArray(hospital.abdm.counters)) ? hospital.abdm.counters : [];
        hospital.abdm.counters = existing.filter((c) => c && c.counterId !== counterId);
        await hospital.save();
        return res.json({ success: true, counters: hospital.abdm.counters });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to remove counter' });
    }
});

// 1c. Tenant-scoped manual existing-patient search for Scan & Share reconciliation
router.get('/patients/search', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const rawQ = String(req.query.q || '').trim();
        if (rawQ.length < 2) {
            return res.json({ success: true, patients: [] });
        }
        const hospital = await Hospital.findById(hospitalId).select('_id clinicType').lean();
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital or clinic not found' });
        const regex = new RegExp(abdmPatientSearchRegexEscape(rawQ), 'i');
        const isClinic = hospital.clinicType === 'clinic';
        let docs = [];
        if (isClinic) {
            docs = await ClinicPatient.find({
                clinicId: hospitalId,
                isActive: { $ne: false },
                $or: [{ name: regex }, { patientUid: regex }, { phone: regex }],
            })
                .select('_id name phone patientUid gender age abdm.isVerified abdm.status')
                .limit(15)
                .lean();
        } else {
            docs = await User.find({
                hospitalId,
                role: 'patient',
                isActive: { $ne: false },
                $or: [{ name: regex }, { patientId: regex }, { mrn: regex }, { phone: regex }],
            })
                .select('_id name phone patientId mrn gender age abdm.isVerified abdm.status')
                .limit(15)
                .lean();
        }
        const patients = docs.map((d) => ({
            _id: d._id,
            patientModel: isClinic ? 'ClinicPatient' : 'User',
            name: d.name,
            mrn: d.patientUid || d.patientId || d.mrn || 'N/A',
            gender: d.gender || null,
            age: d.age || null,
            maskedPhone: identityService.maskMobile(d.phone),
            abhaVerified: Boolean(d.abdm && d.abdm.isVerified),
        }));
        return res.json({ success: true, patients });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to search patients' });
    }
});

// 2. Live Scan & Share counter queue
router.get('/queue', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
        const now = new Date();

        await AbdmScanShareQueue.updateMany(
            { hospitalId, status: { $in: ['PENDING', 'MANUAL_REVIEW'] }, expiresAt: { $lte: now } },
            { $set: { status: 'EXPIRED' } }
        ).catch(() => {});

        const query = { hospitalId };
        if (statusFilter && statusFilter !== 'ALL') {
            query.status = statusFilter;
        }
        const items = await AbdmScanShareQueue.find(query)
            .sort({ receivedAt: -1 })
            .limit(100)
            .populate('candidatePatientId', '_id name phone patientId mrn patientUid abdm.status abdm.isVerified')
            .lean();

        const sanitized = items.map((item) => {
            const copy = { ...item };
            delete copy.resolvedAbhaNumber;
            delete copy.resolvedAbhaAddress;
            delete copy.resolvedPhone;
            return copy;
        });

        return res.json({ success: true, queue: sanitized });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to load Scan & Share queue' });
    }
});

// 3. Accept / Link or Register New Patient from a PENDING / MANUAL_REVIEW Scan & Share request
router.post('/queue/:id/accept', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const actorId = uId(req);
        const mode = String(req.body.actionMode || 'LINK_CANDIDATE').toUpperCase().trim(); // 'LINK_CANDIDATE' | 'REGISTER_NEW'
        const reason = String(req.body.reason || '').trim();
        if (!['LINK_CANDIDATE', 'REGISTER_NEW'].includes(mode)) {
            return res.status(400).json({
                success: false,
                message: `Invalid actionMode '${mode}'. Expected 'LINK_CANDIDATE' or 'REGISTER_NEW'.`,
            });
        }

        const lockedItem = await AbdmScanShareQueue.findOneAndUpdate(
            {
                _id: req.params.id,
                hospitalId,
                status: { $in: ['PENDING', 'MANUAL_REVIEW'] },
                processingLock: { $ne: true },
            },
            { $set: { processingLock: true } },
            { new: true }
        );

        let item = lockedItem;
        let lockHeld = Boolean(item);
        if (!item) {
            const existing = await AbdmScanShareQueue.findOne({ _id: req.params.id, hospitalId });
            if (!existing) return res.status(404).json({ success: false, message: 'Scan & Share queue item not found' });
            if (existing.status === 'EXPIRED' || (existing.expiresAt && new Date(existing.expiresAt) <= new Date())) {
                if (existing.status !== 'EXPIRED') {
                    existing.status = 'EXPIRED';
                    await existing.save();
                }
                return res.status(410).json({ success: false, message: 'Scan & Share request has expired.' });
            }
            if (existing.status === 'PROCESSED') {
                return res.json({ success: true, alreadyProcessed: true, item: existing });
            }
            return res.status(409).json({ success: false, message: 'Scan & Share item is currently being processed by another counter operator.' });
        }

        try {
        if (item.expiresAt && new Date(item.expiresAt) <= new Date()) {
            item.status = 'EXPIRED';
            item.processingLock = false;
            await item.save();
            lockHeld = false;
            return res.status(410).json({ success: false, message: 'Scan & Share request has expired.' });
        }
        const selectedPatientId = req.body.selectedPatientId ? String(req.body.selectedPatientId).trim() : null;
        const targetLinkPatientId = selectedPatientId || (item.candidatePatientId ? String(item.candidatePatientId) : null);
        if (mode === 'LINK_CANDIDATE' && !targetLinkPatientId) {
            item.processingLock = false;
            await item.save();
            lockHeld = false;
            return res.status(400).json({
                success: false,
                message: 'No candidate patient matched this Scan & Share request; search and select an existing patient or choose REGISTER_NEW.',
            });
        }
        if ((item.identityStatus === 'MISMATCH' || Boolean(selectedPatientId)) && mode === 'LINK_CANDIDATE' && reason.length < 5) {
            item.processingLock = false;
            await item.save();
            lockHeld = false;
            return res.status(400).json({
                success: false,
                message: 'A documented clinical review reason (minimum 5 characters) is required to approve linking a candidate or manually selected patient.',
            });
        }

        const isClinic = item.clinicType === 'clinic';
        const abhaNumber = item.resolvedAbhaNumber || null;
        const abhaAddress = item.resolvedAbhaAddress || null;
        const sp = item.sharedProfile || {};
        const safeGender = sp.gender === 'F' ? 'Female' : (sp.gender === 'M' ? 'Male' : 'Other');
        const safeAge = sp.yearOfBirth ? Math.max(1, new Date().getFullYear() - sp.yearOfBirth) : 18;
        const now = new Date();

        const abdmPatch = {
            abhaNumber,
            abhaAddress,
            abhaName: sp.name || null,
            abhaGender: sp.gender || null,
            abhaYearOfBirth: sp.yearOfBirth || null,
            fullDob: sp.dob || null,
            abhaMobile: item.resolvedPhone || null,
            kycVerified: true,
            isVerified: true,
            verifiedAt: now,
            linkedAt: now,
            lastSyncedAt: now,
            status: 'Verified',
            identityStatus: item.identityStatus === 'MISMATCH' && mode === 'LINK_CANDIDATE' ? 'MANUAL_REVIEW' : 'MATCHED',
            verifiedMethod: mode === 'LINK_CANDIDATE' ? 'SCAN_SHARE_MANUAL_APPROVED' : 'SCAN_SHARE_NEW_PATIENT',
            reviewedBy: actorId,
            reviewedAt: now,
            manualReviewId: item.reviewId || null,
        };

        let patient = null;
        if (mode === 'LINK_CANDIDATE') {
            patient = isClinic
                ? await ClinicPatient.findOne({ _id: targetLinkPatientId, clinicId: hospitalId })
                : await User.findOne({ _id: targetLinkPatientId, hospitalId });
            if (!patient) {
                item.processingLock = false;
                try {
                    await item.save();
                    lockHeld = false;
                } catch (_) {}
                return res.status(404).json({ success: false, message: 'Candidate patient not found in facility' });
            }

            const Model = isClinic ? ClinicPatient : User;
            if (typeof Model.assertUniqueAbdmMapping === 'function') {
                await Model.assertUniqueAbdmMapping({
                    hospitalId,
                    clinicId: hospitalId,
                    excludePatientId: patient._id,
                    abhaNumber,
                    abhaAddress,
                });
            }
            patient.abdm = { ...(patient.abdm || {}), ...abdmPatch };
            await patient.save();
        } else {
            // Register new patient cleanly using tenant rules (verify phone/ABHA uniqueness first; never accept invalid phones)
            const explicitPhone = String(req.body.phone || '').replace(/\D/g, '').slice(-10);
            const verifiedOrProvidedPhone = (explicitPhone && /^\d{10}$/.test(explicitPhone))
                ? explicitPhone
                : (item.resolvedPhone && /^\d{10}$/.test(String(item.resolvedPhone)) ? String(item.resolvedPhone) : null);
            if (!verifiedOrProvidedPhone) {
                item.processingLock = false;
                await item.save().catch(() => {});
                lockHeld = false;
                return res.status(400).json({
                    success: false,
                    code: 'PHONE_REQUIRED_FOR_REGISTRATION',
                    message: 'Patient mobile number was not shared by ABDM PHR App. Enter a verified 10-digit mobile number to register a new patient record.',
                });
            }
            const Model = isClinic ? ClinicPatient : User;
            if (typeof Model.assertUniqueAbdmMapping === 'function') {
                await Model.assertUniqueAbdmMapping({
                    hospitalId,
                    clinicId: hospitalId,
                    abhaNumber,
                    abhaAddress,
                });
            }
            const dupByPhone = isClinic
                ? await ClinicPatient.findOne({ clinicId: hospitalId, phone: verifiedOrProvidedPhone }).select('_id name patientUid').lean()
                : await User.findOne({ hospitalId, phone: verifiedOrProvidedPhone, role: 'patient' }).select('_id name patientId mrn').lean();
            if (dupByPhone) {
                item.processingLock = false;
                await item.save().catch(() => {});
                lockHeld = false;
                return res.status(409).json({
                    success: false,
                    code: 'PHONE_ALREADY_REGISTERED',
                    message: `A patient with mobile ${identityService.maskMobile(verifiedOrProvidedPhone)} already exists (${dupByPhone.name}). Use patient search & Link Candidate instead of creating a duplicate.`,
                });
            }

            if (isClinic) {
                const uid = `SNS-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
                patient = await ClinicPatient.create({
                    clinicId: hospitalId,
                    patientUid: uid,
                    name: sp.name || 'ABDM Walk-In Patient',
                    phone: verifiedOrProvidedPhone,
                    age: safeAge,
                    dob: sp.dob ? new Date(sp.dob) : null,
                    gender: safeGender,
                    abdm: abdmPatch,
                });
            } else {
                const hosp = await Hospital.findById(hospitalId);
                const mrn = typeof generateSmartMRN === 'function'
                    ? await generateSmartMRN(hospitalId, hosp, User)
                    : `SNS-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
                patient = await User.create({
                    hospitalId,
                    role: 'patient',
                    patientId: mrn,
                    mrn,
                    name: sp.name || 'ABDM Walk-In Patient',
                    phone: verifiedOrProvidedPhone,
                    age: safeAge,
                    dob: sp.dob || undefined,
                    gender: safeGender,
                    abdm: abdmPatch,
                });
            }
        }

        const tokenNumber = item.tokenNumber || await allocateSequentialTokenNumber(hospitalId);
        const expiresAt = (item.expiresAt && new Date(item.expiresAt).getTime() <= Date.now() + 30 * 60 * 1000)
            ? item.expiresAt
            : new Date(Date.now() + 30 * 60 * 1000);

        let onShareFailed = false;
        if (item.acknowledgementStatus !== 'SUCCESS' && client.isConfigured()) {
            try {
                await client.sendPatientOnShare({
                    hipId: item.hipId,
                    body: {
                        acknowledgement: {
                            status: 'SUCCESS',
                            abhaAddress: abhaAddress || '',
                            profile: { context: item.context, tokenNumber, expiry: new Date(expiresAt).toISOString() },
                        },
                        response: { requestId: item.requestId },
                    },
                });
                item.acknowledgementStatus = 'SUCCESS';
                item.lastError = null;
            } catch (cbErr) {
                onShareFailed = true;
                item.acknowledgementStatus = 'FAILURE';
                item.lastError = cbErr.message;
            }
        }

        if (item.reviewId) {
            await AbdmReviewAudit.updateOne(
                { _id: item.reviewId, hospitalId },
                {
                    $set: {
                        reviewStatus: mode === 'LINK_CANDIDATE' ? 'APPROVED_LINK' : 'RESOLVED',
                        patientId: patient._id,
                        reviewedBy: actorId,
                        reviewerRole: String(req.user?._roleData?.name || req.user?.role || ''),
                        reviewedAt: now,
                        reviewDecision: 'APPROVED',
                        reviewReason: reason || (mode === 'REGISTER_NEW' ? 'Registered separate walk-in patient record' : 'Approved by reception staff'),
                    },
                }
            ).catch(() => {});
        } else if (typeof AbdmReviewAudit.create === 'function') {
            await AbdmReviewAudit.create({
                hospitalId,
                clinicType: item.clinicType || 'hospital',
                patientId: patient._id,
                patientModel: isClinic ? 'ClinicPatient' : 'User',
                txnId: item.requestId,
                flow: 'SCAN_SHARE',
                maskedAbhaNumber: sp.maskedAbhaNumber || '',
                maskedAbhaAddress: sp.maskedAbhaAddress || '',
                candidateAbhaHash: identityService.hashAbhaIdentity(abhaNumber, abhaAddress) || undefined,
                decision: item.identityStatus || 'MANUAL_REVIEW',
                reasons: item.identityReasons || [],
                reviewStatus: mode === 'LINK_CANDIDATE' ? 'APPROVED_LINK' : 'RESOLVED',
                reviewedBy: actorId,
                reviewerRole: String(req.user?._roleData?.name || req.user?.role || ''),
                reviewedAt: now,
                reviewDecision: 'APPROVED',
                reviewReason: reason || (mode === 'REGISTER_NEW' ? 'Registered separate walk-in patient via Scan & Share counter' : 'Approved link at Scan & Share counter'),
            }).catch(() => {});
        }

        item.status = onShareFailed ? 'FAILED' : 'PROCESSED';
        item.processingLock = false;
        item.tokenNumber = tokenNumber;
        item.expiresAt = expiresAt;
        item.patientId = patient._id;
        item.patientMrn = patient.patientUid || patient.patientId || patient.mrn || '';
        item.autoCreatedPatient = mode === 'REGISTER_NEW';
        item.reviewedBy = actorId;
        item.reviewedAt = now;
        item.reviewNote = reason || '';
        await item.save();
        lockHeld = false;

        if (onShareFailed) {
            return res.status(502).json({
                success: false,
                code: 'ON_SHARE_FAILED',
                message: `Patient mapped locally, but ABDM /patient/on-share acknowledgement failed: ${item.lastError || 'Gateway error'}. Use Retry when Gateway is reachable.`,
                item,
                patientId: patient._id,
                patientMrn: item.patientMrn,
            });
        }

        try {
            const io = req.app && typeof req.app.get === 'function' ? req.app.get('io') : null;
            if (io) {
                io.to(`hospital_${hospitalId}`).emit('abdmScanShareUpdate', {
                    queueId: String(item._id),
                    status: item.status,
                    context: item.context,
                    tokenNumber: item.tokenNumber,
                    patientId: String(patient._id),
                });
            }
        } catch (_) {}

        return res.json({
            success: true,
            message: `Scan & Share processed — OPD Token #${tokenNumber}`,
            item,
            patientId: patient._id,
            patientMrn: item.patientMrn,
        });
        } catch (innerErr) {
            if (item && lockHeld) {
                item.processingLock = false;
                item.lastError = innerErr.message || 'Accept processing error';
                try {
                    await item.save();
                    lockHeld = false;
                } catch (_) {}
            }
            throw innerErr;
        } finally {
            if (item && lockHeld) {
                await AbdmScanShareQueue.updateOne(
                    { _id: item._id, hospitalId, processingLock: true },
                    { $set: { processingLock: false } }
                ).catch(() => {});
            }
        }
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to accept Scan & Share request' });
    }
});

// 4. Reject Scan & Share request cleanly
router.post('/queue/:id/reject', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const actorId = uId(req);
        const reason = String(req.body.reason || 'Rejected by reception counter due to identity verification failure').trim();

        const item = await AbdmScanShareQueue.findOne({ _id: req.params.id, hospitalId });
        if (!item) return res.status(404).json({ success: false, message: 'Scan & Share queue item not found' });

        if (item.acknowledgementStatus === 'PENDING' && client.isConfigured()) {
            try {
                await client.sendPatientOnShare({
                    hipId: item.hipId,
                    body: {
                        acknowledgement: { status: 'FAILURE', abhaAddress: item.resolvedAbhaAddress || '' },
                        error: { code: 'ABDM-1100', message: reason.slice(0, 120) },
                        response: { requestId: item.requestId },
                    },
                });
                item.acknowledgementStatus = 'FAILURE';
            } catch (cbErr) {
                item.lastError = cbErr.message;
            }
        }

        if (item.reviewId) {
            await AbdmReviewAudit.updateOne(
                { _id: item.reviewId, hospitalId },
                {
                    $set: {
                        reviewStatus: 'REJECTED_LINK',
                        reviewedBy: actorId,
                        reviewerRole: String(req.user?._roleData?.name || req.user?.role || ''),
                        reviewedAt: new Date(),
                        reviewDecision: 'REJECTED',
                        reviewReason: reason,
                    },
                }
            ).catch(() => {});
        } else if (typeof AbdmReviewAudit.create === 'function') {
            await AbdmReviewAudit.create({
                hospitalId,
                clinicType: item.clinicType || 'hospital',
                patientId: item.candidatePatientId || undefined,
                patientModel: item.patientModel || 'User',
                txnId: item.requestId,
                flow: 'SCAN_SHARE',
                maskedAbhaNumber: (item.sharedProfile && item.sharedProfile.maskedAbhaNumber) || '',
                maskedAbhaAddress: (item.sharedProfile && item.sharedProfile.maskedAbhaAddress) || '',
                decision: item.identityStatus || 'MISMATCH',
                reasons: item.identityReasons || [],
                reviewStatus: 'REJECTED_LINK',
                reviewedBy: actorId,
                reviewerRole: String(req.user?._roleData?.name || req.user?.role || ''),
                reviewedAt: new Date(),
                reviewDecision: 'REJECTED',
                reviewReason: reason,
            }).catch(() => {});
        }

        item.status = 'REJECTED';
        item.reviewedBy = actorId;
        item.reviewedAt = new Date();
        item.reviewNote = reason;
        await item.save();

        return res.json({ success: true, message: 'Scan & Share request rejected', item });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to reject request' });
    }
});

// 5. Retry failed callback / on-share reply
router.post('/queue/:id/retry', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const item = await AbdmScanShareQueue.findOne({ _id: req.params.id, hospitalId });
        if (!item) return res.status(404).json({ success: false, message: 'Queue item not found' });

        const inbox = await AbdmInbox.findOne({ requestId: item.requestId }).select('_id status').lean();
        if (inbox && inbox.status !== 'PROCESSED') {
            await processInbox(inbox._id);
            const refreshed = await AbdmScanShareQueue.findById(item._id);
            return res.json({ success: true, message: 'Callback reprocessed', item: refreshed });
        }

        if (item.status === 'PROCESSED' && item.tokenNumber && client.isConfigured()) {
            await client.sendPatientOnShare({
                hipId: item.hipId,
                body: {
                    acknowledgement: {
                        status: 'SUCCESS',
                        abhaAddress: item.resolvedAbhaAddress || '',
                        profile: { context: item.context, tokenNumber: item.tokenNumber, expiry: new Date(item.expiresAt).toISOString() },
                    },
                    response: { requestId: item.requestId },
                },
            });
            item.acknowledgementStatus = 'SUCCESS';
            item.lastError = null;
            await item.save();
        }
        return res.json({ success: true, message: 'Scan & Share status refreshed', item });
    } catch (err) {
        const body = { success: false, message: err.message || 'Retry failed' };
        if (err && err.code) body.code = err.code;
        if (err && err.abdmCode) body.abdmCode = err.abdmCode;
        return res.status(err.status || 500).json(body);
    }
});

module.exports = router;
