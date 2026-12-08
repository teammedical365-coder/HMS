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

// 1. Scan & Share counter readiness + official QR code payload
router.get('/status', async (req, res) => {
    try {
        const hospitalId = hId(req);
        const counterId = String(req.query.counterId || 'OPD-COUNTER-1').trim().slice(0, 64);
        const hospital = await Hospital.findById(hospitalId).select('_id name clinicType code abdm').lean();
        if (!hospital) return res.status(404).json({ success: false, message: 'Hospital or clinic not found' });

        const hipId = (hospital.abdm && hospital.abdm.hipId) || null;
        const enabled = Boolean(hospital.abdm && hospital.abdm.enabled && hipId);
        const qrPayloadUrl = hipId
            ? `${config.phrWebBase}/share-profile?hip-id=${encodeURIComponent(hipId)}&counter-id=${encodeURIComponent(counterId)}`
            : null;
        const qrDataUrl = qrPayloadUrl ? await QRCode.toDataURL(qrPayloadUrl, { width: 280, margin: 2 }) : null;

        const now = new Date();
        await AbdmScanShareQueue.updateMany(
            { hospitalId, status: { $in: ['PENDING', 'MANUAL_REVIEW'] }, expiresAt: { $lte: now } },
            { $set: { status: 'EXPIRED' } }
        ).catch(() => {});

        const [pendingCount, manualReviewCount, processedCount, expiredCount, failedCount] = await Promise.all([
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'PENDING' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'MANUAL_REVIEW' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'PROCESSED' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'EXPIRED' }),
            AbdmScanShareQueue.countDocuments({ hospitalId, status: 'FAILED' }),
        ]);

        return res.json({
            success: true,
            hospitalId: String(hospital._id),
            facilityName: hospital.name,
            clinicType: hospital.clinicType || 'hospital',
            hipRegistered: enabled,
            hipId,
            counterId,
            qrPayloadUrl,
            qrDataUrl,
            counts: {
                pending: pendingCount,
                manualReview: manualReviewCount,
                processed: processedCount,
                expired: expiredCount,
                failed: failedCount,
            },
        });
    } catch (err) {
        return res.status(err.status || 500).json({ success: false, message: err.message || 'Failed to load Scan & Share status' });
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
        const mode = String(req.body.actionMode || 'LINK_CANDIDATE').toUpperCase(); // 'LINK_CANDIDATE' | 'REGISTER_NEW'
        const reason = String(req.body.reason || '').trim();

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
            return res.status(410).json({ success: false, message: 'Scan & Share request has expired.' });
        }
        if (item.identityStatus === 'MISMATCH' && mode === 'LINK_CANDIDATE' && reason.length < 5) {
            item.processingLock = false;
            await item.save();
            return res.status(400).json({
                success: false,
                message: 'A documented clinical review reason (minimum 5 characters) is required to approve linking on an identity mismatch.',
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
        if (mode === 'LINK_CANDIDATE' && item.candidatePatientId) {
            patient = isClinic
                ? await ClinicPatient.findOne({ _id: item.candidatePatientId, clinicId: hospitalId })
                : await User.findOne({ _id: item.candidatePatientId, hospitalId });
            if (!patient) return res.status(404).json({ success: false, message: 'Candidate patient not found in facility' });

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
            // Register new patient cleanly using tenant rules
            if (isClinic) {
                const uid = `SNS-${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
                patient = await ClinicPatient.create({
                    clinicId: hospitalId,
                    patientUid: uid,
                    name: sp.name || 'ABDM Walk-In Patient',
                    phone: item.resolvedPhone || `9${crypto.randomInt(100000000, 999999999)}`,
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
                    phone: item.resolvedPhone || `9${crypto.randomInt(100000000, 999999999)}`,
                    age: safeAge,
                    dob: sp.dob || undefined,
                    gender: safeGender,
                    abdm: abdmPatch,
                });
            }
        }

        const tokenNumber = item.tokenNumber || String(crypto.randomInt(100, 999));
        const expiresAt = item.expiresAt || new Date(Date.now() + 30 * 60 * 1000);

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
            } catch (cbErr) {
                item.lastError = cbErr.message;
            }
        }

        if (item.reviewId) {
            await AbdmReviewAudit.updateOne(
                { _id: item.reviewId, hospitalId },
                {
                    $set: {
                        reviewStatus: mode === 'LINK_CANDIDATE' ? 'APPROVED_LINK' : 'RESOLVED',
                        reviewedBy: actorId,
                        reviewerRole: String(req.user?._roleData?.name || req.user?.role || ''),
                        reviewedAt: now,
                        reviewDecision: 'APPROVED',
                        reviewReason: reason || (mode === 'REGISTER_NEW' ? 'Registered separate walk-in patient record' : 'Approved by reception staff'),
                    },
                }
            ).catch(() => {});
        }

        item.status = 'PROCESSED';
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
            if (item && item.processingLock) {
                item.processingLock = false;
                item.lastError = innerErr.message || 'Accept processing error';
                await item.save().catch(() => {});
            }
            throw innerErr;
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
