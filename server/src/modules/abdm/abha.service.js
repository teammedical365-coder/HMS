'use strict';
/**
 * abha.service.js - ABHA create / link-existing on ABDM V3 (Milestone 1).
 *
 * Security & tenant invariants:
 *  - Supports Hospital patients (User) and Simple Clinic patients (ClinicPatient) without mixing models.
 *  - Aadhaar is NEVER read from the patient record and NEVER stored or logged.
 *  - Every txnId is bound server-side to hospital/clinic + patient + user with atomic attempt caps,
 *    atomic concurrency-safe resend cooldowns (60s / max 2 resends / 30m lockout across both /start and /resend),
 *    expiry checks, and replay prevention.
 *  - On verifyCreate/verifyLink, patient ABHA persistence runs BEFORE optional temporary token archival so
 *    successful ABDM verifications are never lost when optional token encryption is skipped in non-production
 *    or encounters a post-verification archival error, while never storing plaintext tokens.
 *  - Never logs OTP values, Aadhaar numbers, or decrypted tokens.
 */
const mongoose = require('mongoose');
const User = require('../../models/user.model');
const Hospital = require('../../models/hospital.model');
const ClinicPatient = require('../../models/clinicPatient.model');
const Role = require('../../models/role.model');
const AbdmTxn = require('../../models/abdmTxn.model');
const AbdmPatientTokenVault = require('../../models/abdmPatientTokenVault.model');
const AbdmOtpQuota = require('../../models/abdmOtpQuota.model');
const AbdmLinkToken = require('../../models/abdmLinkToken.model');
const AbdmConsentAgreement = require('../../models/abdmConsentAgreement.model');
const AbdmReviewAudit = require('../../models/abdmReviewAudit.model');
const AbdmCareContext = require('../../models/abdmCareContext.model');
const {
    HipLinkToken,
    HipCareContext,
    HipDiscoverySession,
    HipConsentArtefact,
} = require('../../models/abdmHip');
const identityService = require('./abdm.identity.service');
const config = require('./abdm.config');
const client = require('./abdm.client');
const { resetAbdmOtpResendKey } = require('../../middleware/rateLimiter');
const tenantDb = require('../../db/tenantDb');
const tenantModels = require('../../db/tenantModels');

const MAX_RESENDS_LIMIT_MSG = 'Maximum OTP resend attempts reached. Please try again after 30 mins';
const AADHAAR_INVALID_MSG = 'Aadhaar Number is not valid';
const MOBILE_INVALID_MSG = 'Please enter a valid mobile number.';

const {
    ABDM_M1_TERMS_AND_CONDITIONS_EN,
    ABDM_M1_PRIVATE_DECLARATIONS_EN,
    CONSENT_TRANSLATIONS,
} = require('./abdm.consentTranslations');

const STAFF_ROLE_NAMES = new Set([
    'hospitaladmin', 'hospital admin', 'superadmin', 'centraladmin', 'admin',
    'doctor', 'clinic doctor', 'clinicdoctor', 'resident', 'resident doctor',
    'reception', 'receptionist', 'nurse', 'staff nurse', 'head nurse',
    'accountant', 'pharmacist', 'lab', 'lab admin', 'lab manager',
    'lab technician', 'pathologist', 'phlebotomist', 'cashier', 'billing',
    'ot manager', 'doctor assistant'
]);

const httpError = (status, message) => Object.assign(new Error(message), { status });
const notConfigured = () => ({
    success: false,
    configured: false,
    message: 'ABDM is not configured. Set ABDM_CLIENT_ID and ABDM_CLIENT_SECRET in the server environment.',
});

class AbhaService {
    constructor() {
        this._memoryOtpQuota = new Map();
        this._tokenRefreshPromises = new Map();
    }

    clearInMemoryOtpQuota() {
        this._memoryOtpQuota.clear();
    }

    /** Reject invalid 12-digit Aadhaar numbers without silently stripping characters. */
    _assertValidAadhaarInput(rawAadhaar) {
        const clean = String(rawAadhaar === undefined || rawAadhaar === null ? '' : rawAadhaar).trim();
        if (!/^\d{12}$/.test(clean)) {
            throw httpError(400, AADHAAR_INVALID_MSG);
        }
        return clean;
    }

    /** Reject blank, non-numeric, or non-10-digit mobile numbers without slicing. */
    _assertValidMobileInput(rawMobile) {
        const clean = String(rawMobile === undefined || rawMobile === null ? '' : rawMobile).trim();
        if (!/^\d{10}$/.test(clean)) {
            throw httpError(400, MOBILE_INVALID_MSG);
        }
        return clean;
    }

    _getOtpPolicy() {
        const otpCfg = config.otpPolicy || {};
        const lockMs = Number(process.env.ABDM_OTP_RESEND_LOCK_MS) || otpCfg.resendLockMs || 30 * 60 * 1000;
        // Quota record TTL must strictly exceed worst-case active window (lockMs) + lockout duration (lockMs) + buffer
        const quotaTtlMs = Math.max(2 * lockMs + 15 * 60 * 1000, 75 * 60 * 1000);
        return {
            cooldownMs: Number(process.env.ABDM_OTP_RESEND_COOLDOWN_MS) || otpCfg.resendCooldownMs || 60 * 1000,
            maxResends: Number(process.env.ABDM_OTP_MAX_RESENDS) || otpCfg.maxResends || 2,
            lockMs,
            quotaTtlMs,
            maxAttempts: Number(process.env.ABDM_OTP_MAX_ATTEMPTS) || otpCfg.maxVerifyAttempts || 5,
            otpLockMs: Number(process.env.ABDM_OTP_LOCK_MS) || 15 * 60 * 1000,
            txnTtlMs: Number(process.env.ABDM_TXN_TTL_MS) || otpCfg.txnTtlMs || 15 * 60 * 1000,
        };
    }

    _assertEncryptionConfigBeforeVerify({ requireTokenArchival = false } = {}) {
        const isStrict = typeof config.isStrictSecurityEnv === 'function'
            ? config.isStrictSecurityEnv()
            : ['production', 'staging'].includes(String(process.env.NODE_ENV || '').toLowerCase());
        return AbdmLinkToken.validateEncryptionConfig({
            requireKey: isStrict || Boolean(requireTokenArchival),
        });
    }

    maskAbhaNumber(n) {
        if (!n || typeof n !== 'string') return '';
        const clean = n.trim();
        return clean.length <= 4 ? '****' : `**-****-****-${clean.slice(-4)}`;
    }

    maskAbhaAddress(a) {
        if (!a || typeof a !== 'string') return '';
        const [user, domain] = a.trim().split('@');
        if (!domain) return '******@abdm';
        if (user.length <= 2) return `${user[0]}*@${domain}`;
        return `${user[0]}***${user[user.length - 1]}@${domain}`;
    }

    async _isHospitalUserPatientRecord(user) {
        if (!user) return false;
        if (typeof user.role === 'string') {
            const lower = user.role.toLowerCase().trim();
            if (lower === 'patient') return true;
            if (STAFF_ROLE_NAMES.has(lower)) return false;
        }
        if (user.role && mongoose.Types.ObjectId.isValid(String(user.role))) {
            const roleDoc = await Role.findById(user.role).select('name').lean();
            const rName = String(roleDoc?.name || '').toLowerCase().trim();
            if (rName === 'patient') return true;
            if (STAFF_ROLE_NAMES.has(rName)) return false;
        }
        return Boolean(user.patientId);
    }

    async _resolvePatientForTenant(hospitalId, patientId) {
        if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
            throw httpError(400, 'Valid hospital or clinic ID is required');
        }
        if (!patientId || !mongoose.Types.ObjectId.isValid(String(patientId))) {
            throw httpError(400, 'Valid patient ID is required');
        }

        const hospital = await Hospital.findOne({ _id: hospitalId, isActive: { $ne: false } })
            .select('_id name clinicType abdm')
            .lean();
        if (!hospital) {
            throw httpError(404, 'Hospital or clinic not found or inactive');
        }

        if (hospital.clinicType === 'clinic') {
            const clinicPatient = await ClinicPatient.findOne({
                _id: patientId,
                clinicId: hospital._id,
                isActive: { $ne: false }
            });
            if (clinicPatient) {
                return { patient: clinicPatient, patientModel: 'ClinicPatient', tenantId: hospital._id, hospital };
            }

            // Optional fallback ONLY for legacy clinics storing patients in User (strictly scoped to this tenant)
            const legacyClinicUser = await User.findOne({ _id: patientId, hospitalId: hospital._id });
            if (legacyClinicUser && await this._isHospitalUserPatientRecord(legacyClinicUser)) {
                return { patient: legacyClinicUser, patientModel: 'User', tenantId: hospital._id, hospital };
            }
            throw httpError(404, 'Clinic patient record not found in this clinic');
        }

        const hospitalPatient = await User.findOne({ _id: patientId, hospitalId: hospital._id });
        if (!hospitalPatient || !(await this._isHospitalUserPatientRecord(hospitalPatient))) {
            throw httpError(404, 'Patient record not found in this hospital');
        }
        return { patient: hospitalPatient, patientModel: 'User', tenantId: hospital._id, hospital };
    }

    async getPatientForTenant(hospitalId, patientId) {
        const resolved = await this._resolvePatientForTenant(hospitalId, patientId);
        return resolved.patient;
    }

    _quotaScopeKey({ patientId = null, sessionId = null }) {
        if (patientId) return `patient:${String(patientId)}`;
        if (sessionId) return `session:${String(sessionId)}`;
        return 'anon:none';
    }

    _quotaMemId(hospitalId, flow, scopeKey) {
        return `${String(hospitalId)}::${String(flow).toUpperCase()}::${String(scopeKey)}`;
    }

    async _acquireOtpSendSlot({
        hospitalId,
        flow,
        patientId = null,
        sessionId = null,
        syncTxnLastSentAt = null,
    }) {
        const policy = this._getOtpPolicy();
        const now = new Date();
        const nowMs = now.getTime();
        const scopeKey = this._quotaScopeKey({ patientId, sessionId });
        const cooldownCutoff = new Date(nowMs - policy.cooldownMs);
        const windowResetCutoff = new Date(nowMs - policy.lockMs);
        const nextQuotaExpiresAt = new Date(nowMs + policy.quotaTtlMs);
        const maxSendsInWindow = 1 + policy.maxResends;

        const isMongoReady = AbdmOtpQuota.db && AbdmOtpQuota.db.readyState === 1;
        if (!isMongoReady) {
            const memKey = this._quotaMemId(hospitalId, flow, scopeKey);
            let rec = this._memoryOtpQuota.get(memKey);

            // Cleanly expire inactive quota windows when neither locked nor still within window/TTL
            if (rec) {
                const lockedActive = rec.resendLockedUntil && rec.resendLockedUntil.getTime() > nowMs;
                const ttlExpired = !lockedActive && rec.expiresAt && rec.expiresAt.getTime() <= nowMs;
                const windowExpired = !lockedActive && rec.windowStartedAt && rec.windowStartedAt.getTime() <= windowResetCutoff.getTime();
                if (windowExpired || ttlExpired) {
                    rec = null;
                    this._memoryOtpQuota.delete(memKey);
                }
            }

            if (!rec) {
                // Respect caller-provided existing txn timestamp (used in unit tests advancing timestamps on stubbed txns)
                if (syncTxnLastSentAt) {
                    const syncMs = new Date(syncTxnLastSentAt).getTime();
                    if (nowMs - syncMs < policy.cooldownMs) {
                        const waitSecs = Math.max(1, Math.ceil((policy.cooldownMs - (nowMs - syncMs)) / 1000));
                        throw httpError(429, `Please wait ${waitSecs} seconds before requesting another OTP.`);
                    }
                    rec = {
                        sendCount: 1,
                        lastOtpSentAt: new Date(syncMs),
                        windowStartedAt: new Date(syncMs),
                        sendingLockUntil: null,
                        resendLockedUntil: null,
                        expiresAt: nextQuotaExpiresAt,
                    };
                    this._memoryOtpQuota.set(memKey, rec);
                } else {
                    const entry = {
                        sendCount: 1,
                        lastOtpSentAt: now,
                        windowStartedAt: now,
                        sendingLockUntil: new Date(nowMs + 30000),
                        resendLockedUntil: null,
                        expiresAt: nextQuotaExpiresAt,
                    };
                    this._memoryOtpQuota.set(memKey, entry);
                    return {
                        mode: 'memory',
                        memKey,
                        newSendCount: 1,
                        newResendCount: 0,
                        windowStartedAt: now,
                        prevSnapshot: null,
                    };
                }
            }

            if (rec.resendLockedUntil && rec.resendLockedUntil.getTime() > nowMs) {
                const minLockExpire = new Date(rec.resendLockedUntil.getTime() + 15 * 60 * 1000);
                if (!rec.expiresAt || rec.expiresAt.getTime() < minLockExpire.getTime()) {
                    rec.expiresAt = minLockExpire;
                }
                throw httpError(429, MAX_RESENDS_LIMIT_MSG);
            }

            if (syncTxnLastSentAt && (!rec.sendingLockUntil || rec.sendingLockUntil.getTime() <= nowMs)) {
                const syncDate = new Date(syncTxnLastSentAt);
                if (!rec.lastOtpSentAt || syncDate.getTime() < rec.lastOtpSentAt.getTime()) {
                    rec.lastOtpSentAt = syncDate;
                }
            }

            if (rec.sendingLockUntil && rec.sendingLockUntil.getTime() > nowMs) {
                throw httpError(429, `Please wait ${Math.ceil(policy.cooldownMs / 1000)} seconds before requesting another OTP.`);
            }

            if (rec.lastOtpSentAt) {
                const elapsed = nowMs - rec.lastOtpSentAt.getTime();
                if (elapsed < policy.cooldownMs) {
                    const waitSecs = Math.max(1, Math.ceil((policy.cooldownMs - elapsed) / 1000));
                    throw httpError(429, `Please wait ${waitSecs} seconds before requesting another OTP.`);
                }
            }

            if (rec.sendCount >= maxSendsInWindow) {
                const lockUntil = new Date(nowMs + policy.lockMs);
                rec.resendLockedUntil = lockUntil;
                rec.expiresAt = new Date(Math.max(nextQuotaExpiresAt.getTime(), lockUntil.getTime() + 15 * 60 * 1000));
                throw httpError(429, MAX_RESENDS_LIMIT_MSG);
            }

            const prevSnapshot = {
                sendCount: rec.sendCount,
                lastOtpSentAt: rec.lastOtpSentAt ? new Date(rec.lastOtpSentAt.getTime()) : null,
                windowStartedAt: rec.windowStartedAt ? new Date(rec.windowStartedAt.getTime()) : now,
                resendLockedUntil: rec.resendLockedUntil ? new Date(rec.resendLockedUntil.getTime()) : null,
                expiresAt: rec.expiresAt ? new Date(rec.expiresAt.getTime()) : nextQuotaExpiresAt,
            };

            rec.sendCount += 1;
            rec.lastOtpSentAt = now;
            rec.sendingLockUntil = new Date(nowMs + 30000);
            rec.expiresAt = nextQuotaExpiresAt;

            return {
                mode: 'memory',
                memKey,
                newSendCount: rec.sendCount,
                newResendCount: Math.max(0, rec.sendCount - 1),
                windowStartedAt: rec.windowStartedAt,
                prevSnapshot,
            };
        }

        // MongoDB atomic path (cluster/multi-worker safe)
        // 1. Ensure baseline quota row exists cleanly without overwriting active state
        try {
            await AbdmOtpQuota.updateOne(
                { hospitalId, flow, scopeKey },
                {
                    $setOnInsert: {
                        hospitalId,
                        flow,
                        scopeKey,
                        sendCount: 0,
                        lastOtpSentAt: null,
                        windowStartedAt: now,
                        sendingLockUntil: null,
                        resendLockedUntil: null,
                        expiresAt: nextQuotaExpiresAt,
                    },
                },
                { upsert: true }
            );
        } catch (upsertErr) {
            if (!upsertErr || upsertErr.code !== 11000) throw upsertErr;
        }

        // 2. Atomically reset an expired unlocked 30-min window and refresh its sliding TTL before claim
        await AbdmOtpQuota.updateOne(
            {
                hospitalId,
                flow,
                scopeKey,
                windowStartedAt: { $lte: windowResetCutoff },
                $and: [
                    { $or: [{ resendLockedUntil: null }, { resendLockedUntil: { $lte: now } }] },
                    { $or: [{ sendingLockUntil: null }, { sendingLockUntil: { $lte: now } }] },
                ],
            },
            {
                $set: {
                    sendCount: 0,
                    lastOtpSentAt: null,
                    windowStartedAt: now,
                    resendLockedUntil: null,
                    sendingLockUntil: null,
                    expiresAt: nextQuotaExpiresAt,
                },
            }
        );

        // 3. Single atomic CAS: only one concurrent request can claim the send/resend slot
        const prevDoc = await AbdmOtpQuota.findOneAndUpdate(
            {
                hospitalId,
                flow,
                scopeKey,
                sendCount: { $lt: maxSendsInWindow },
                $and: [
                    { $or: [{ resendLockedUntil: null }, { resendLockedUntil: { $lte: now } }] },
                    { $or: [{ sendingLockUntil: null }, { sendingLockUntil: { $lte: now } }] },
                    { $or: [{ lastOtpSentAt: null }, { lastOtpSentAt: { $lte: cooldownCutoff } }] },
                ],
            },
            {
                $inc: { sendCount: 1 },
                $set: {
                    lastOtpSentAt: now,
                    sendingLockUntil: new Date(nowMs + 30000),
                    expiresAt: nextQuotaExpiresAt,
                },
            },
            { new: false }
        ).lean();

        if (prevDoc) {
            const newSendCount = (prevDoc.sendCount || 0) + 1;
            return {
                mode: 'mongo',
                quotaId: prevDoc._id,
                newSendCount,
                newResendCount: Math.max(0, newSendCount - 1),
                windowStartedAt: prevDoc.windowStartedAt || now,
                prevSnapshot: {
                    sendCount: prevDoc.sendCount || 0,
                    lastOtpSentAt: prevDoc.lastOtpSentAt || null,
                    windowStartedAt: prevDoc.windowStartedAt || now,
                    resendLockedUntil: prevDoc.resendLockedUntil || null,
                    expiresAt: prevDoc.expiresAt || nextQuotaExpiresAt,
                },
            };
        }

        // 4. Inspect why atomic claim rejected (cooldown vs in-flight vs max resends exceeded -> lock)
        const current = await AbdmOtpQuota.findOne({ hospitalId, flow, scopeKey }).lean();
        if (current) {
            if (current.resendLockedUntil && new Date(current.resendLockedUntil).getTime() > nowMs) {
                const lockFloorExpire = new Date(new Date(current.resendLockedUntil).getTime() + 15 * 60 * 1000);
                if (!current.expiresAt || new Date(current.expiresAt).getTime() < lockFloorExpire.getTime()) {
                    await AbdmOtpQuota.updateOne(
                        { _id: current._id },
                        { $set: { expiresAt: lockFloorExpire } }
                    ).catch(() => {});
                }
                throw httpError(429, MAX_RESENDS_LIMIT_MSG);
            }
            if ((current.sendCount || 0) >= maxSendsInWindow) {
                const lockUntil = new Date(nowMs + policy.lockMs);
                const prevExpireMs = current.expiresAt ? new Date(current.expiresAt).getTime() : 0;
                const lockFloorExpire = new Date(Math.max(prevExpireMs, lockUntil.getTime() + 15 * 60 * 1000));
                await AbdmOtpQuota.updateOne(
                    { _id: current._id },
                    { $set: { resendLockedUntil: lockUntil, expiresAt: lockFloorExpire } }
                ).catch(() => {});
                throw httpError(429, MAX_RESENDS_LIMIT_MSG);
            }
            if (current.sendingLockUntil && new Date(current.sendingLockUntil).getTime() > nowMs) {
                throw httpError(429, `Please wait ${Math.ceil(policy.cooldownMs / 1000)} seconds before requesting another OTP.`);
            }
            if (current.lastOtpSentAt) {
                const elapsed = nowMs - new Date(current.lastOtpSentAt).getTime();
                if (elapsed < policy.cooldownMs) {
                    const waitSecs = Math.max(1, Math.ceil((policy.cooldownMs - elapsed) / 1000));
                    throw httpError(429, `Please wait ${waitSecs} seconds before requesting another OTP.`);
                }
            }
        }
        throw httpError(429, 'Please wait before requesting another OTP.');
    }

    async _rollbackOtpSendSlot(reservation) {
        if (!reservation) return;
        if (reservation.mode === 'memory') {
            if (!reservation.prevSnapshot) {
                this._memoryOtpQuota.delete(reservation.memKey);
                return;
            }
            const cur = this._memoryOtpQuota.get(reservation.memKey);
            if (cur) {
                cur.sendCount = reservation.prevSnapshot.sendCount;
                cur.lastOtpSentAt = reservation.prevSnapshot.lastOtpSentAt;
                cur.windowStartedAt = reservation.prevSnapshot.windowStartedAt;
                cur.resendLockedUntil = reservation.prevSnapshot.resendLockedUntil;
                if (reservation.prevSnapshot.expiresAt) {
                    cur.expiresAt = reservation.prevSnapshot.expiresAt;
                }
                cur.sendingLockUntil = null;
            }
            return;
        }
        if (reservation.mode === 'mongo' && reservation.quotaId && reservation.prevSnapshot) {
            const setPayload = {
                sendCount: reservation.prevSnapshot.sendCount,
                lastOtpSentAt: reservation.prevSnapshot.lastOtpSentAt,
                windowStartedAt: reservation.prevSnapshot.windowStartedAt,
                resendLockedUntil: reservation.prevSnapshot.resendLockedUntil,
                sendingLockUntil: null,
            };
            if (reservation.prevSnapshot.expiresAt) {
                setPayload.expiresAt = reservation.prevSnapshot.expiresAt;
            }
            await AbdmOtpQuota.updateOne(
                { _id: reservation.quotaId },
                { $set: setPayload }
            ).catch(() => {});
        }
    }

    async _finalizeOtpSendSlot(reservation, txnId = null) {
        if (!reservation) return;
        if (reservation.mode === 'memory') {
            const cur = this._memoryOtpQuota.get(reservation.memKey);
            if (cur) {
                cur.sendingLockUntil = null;
                if (txnId) cur.lastTxnId = String(txnId);
            }
            return;
        }
        if (reservation.mode === 'mongo' && reservation.quotaId) {
            const upd = { sendingLockUntil: null };
            if (txnId) upd.lastTxnId = String(txnId);
            await AbdmOtpQuota.updateOne({ _id: reservation.quotaId }, { $set: upd }).catch(() => {});
        }
    }

    async _clearOtpQuotaScope({ hospitalId, flow, patientId = null, sessionId = null, txnId = null }) {
        const scopeKey = this._quotaScopeKey({ patientId, sessionId });
        this._memoryOtpQuota.delete(this._quotaMemId(hospitalId, flow, scopeKey));
        if (AbdmOtpQuota.db && AbdmOtpQuota.db.readyState === 1) {
            await AbdmOtpQuota.deleteOne({ hospitalId, flow, scopeKey }).catch(() => {});
        }
        await resetAbdmOtpResendKey({ hospitalId, flow, patientId, sessionId, txnId });
    }

    async _assertCanSendOtp({ hospitalId, patientId = null, sessionId = null, flow }) {
        const policy = this._getOtpPolicy();
        const now = new Date();
        const query = { hospitalId, flow };
        if (patientId) query.patientId = patientId;
        else if (sessionId) query.sessionId = sessionId;

        const latest = await AbdmTxn.findOne(query)
            .sort({ lastOtpSentAt: -1, createdAt: -1 })
            .lean();

        if (!latest) return null;

        if (latest.resendLockedUntil && new Date(latest.resendLockedUntil) > now) {
            throw httpError(429, MAX_RESENDS_LIMIT_MSG);
        }

        if (latest.lockedUntil && new Date(latest.lockedUntil) > now) {
            const waitMins = Math.max(1, Math.ceil((new Date(latest.lockedUntil).getTime() - now.getTime()) / 60000));
            throw httpError(429, `ABDM OTP is temporarily locked due to repeated failed attempts. Try again in ${waitMins} minute(s).`);
        }

        const sentAt = latest.lastOtpSentAt ? new Date(latest.lastOtpSentAt) : (latest.createdAt ? new Date(latest.createdAt) : null);
        if (latest.status === 'ACTIVE' && sentAt) {
            const elapsed = now.getTime() - sentAt.getTime();
            if (elapsed < policy.cooldownMs) {
                const waitSecs = Math.max(1, Math.ceil((policy.cooldownMs - elapsed) / 1000));
                throw httpError(429, `Please wait ${waitSecs} seconds before requesting another OTP.`);
            }
        }
        return latest;
    }

    async assertAndTrackResend({ hospitalId, txnId, flow, userId = null, patientId = null }) {
        const policy = this._getOtpPolicy();
        const now = new Date();
        const cleanTxnId = String(txnId || '').trim();
        if (!cleanTxnId) throw httpError(400, 'txnId is required');

        const existing = await AbdmTxn.findOne({ txnId: cleanTxnId, flow, hospitalId });
        if (!existing) {
            throw httpError(404, 'Transaction not found. Please start again.');
        }
        if (patientId && existing.patientId && String(existing.patientId) !== String(patientId)) {
            throw httpError(403, 'Transaction does not belong to this patient.');
        }
        if (existing.userId && userId && String(existing.userId) !== String(userId)) {
            throw httpError(403, 'Unauthorized transaction resend attempt.');
        }
        if (existing.status === 'FAILED') {
            throw httpError(409, 'Previous verification attempt failed for this transaction. Please request a new OTP.');
        }
        if (existing.status === 'EXPIRED' || (existing.expiresAt && new Date(existing.expiresAt) <= now)) {
            if (existing.status !== 'EXPIRED') {
                if (AbdmTxn.db && AbdmTxn.db.readyState === 1) {
                    await AbdmTxn.updateOne({ _id: existing._id, status: { $ne: 'EXPIRED' } }, { $set: { status: 'EXPIRED' } }).catch(() => {});
                } else {
                    existing.status = 'EXPIRED';
                    if (typeof existing.save === 'function') await existing.save().catch(() => {});
                }
            }
            throw httpError(410, 'ABDM transaction expired. Please start again.');
        }
        if (existing.status === 'VERIFIED' || existing.status === 'CONSUMED') {
            throw httpError(409, 'This transaction has already been completed.');
        }
        if (existing.status === 'LOCKED' || (existing.lockedUntil && new Date(existing.lockedUntil) > now)) {
            throw httpError(429, 'Transaction temporarily locked due to repeated failed OTP attempts.');
        }
        if (existing.resendLockedUntil && new Date(existing.resendLockedUntil) > now) {
            throw httpError(429, MAX_RESENDS_LIMIT_MSG);
        }

        const maxResends = existing.maxResends || policy.maxResends;
        const sentAt = existing.lastOtpSentAt ? new Date(existing.lastOtpSentAt) : (existing.createdAt ? new Date(existing.createdAt) : null);

        // Enforce scope-wide atomic cooldown, max 2 resends, and 30m lockout across all txnIds for this patient/session/flow
        let reservation;
        try {
            reservation = await this._acquireOtpSendSlot({
                hospitalId,
                flow,
                patientId: existing.patientId || null,
                sessionId: existing.sessionId || null,
                syncTxnLastSentAt: AbdmTxn.db?.readyState === 1 ? null : sentAt,
            });
        } catch (quotaErr) {
            if (quotaErr && quotaErr.message === MAX_RESENDS_LIMIT_MSG) {
                const lockUntil = new Date(now.getTime() + policy.lockMs);
                if (AbdmTxn.db && AbdmTxn.db.readyState === 1) {
                    await AbdmTxn.updateOne({ _id: existing._id }, { $set: { resendLockedUntil: lockUntil } }).catch(() => {});
                } else {
                    existing.resendLockedUntil = lockUntil;
                    if (typeof existing.save === 'function') await existing.save().catch(() => {});
                }
            }
            throw quotaErr;
        }

        const prevTxnResendCount = existing.resendCount || 0;
        const prevTxnSentAt = sentAt;
        const nextTxnResendCount = Math.max(prevTxnResendCount + 1, reservation.newResendCount);

        if (prevTxnResendCount >= maxResends) {
            await this._rollbackOtpSendSlot(reservation);
            const lockUntil = new Date(now.getTime() + policy.lockMs);
            const lockFloorExpire = new Date(lockUntil.getTime() + 15 * 60 * 1000);
            if (AbdmTxn.db && AbdmTxn.db.readyState === 1) {
                await AbdmTxn.updateOne({ _id: existing._id }, { $set: { resendLockedUntil: lockUntil } }).catch(() => {});
            } else {
                existing.resendLockedUntil = lockUntil;
                if (typeof existing.save === 'function') await existing.save().catch(() => {});
            }
            const scopeKey = this._quotaScopeKey({ patientId: existing.patientId || null, sessionId: existing.sessionId || null });
            if (AbdmOtpQuota.db && AbdmOtpQuota.db.readyState === 1) {
                await AbdmOtpQuota.updateOne(
                    { hospitalId, flow, scopeKey },
                    { $set: { resendLockedUntil: lockUntil }, $max: { expiresAt: lockFloorExpire } }
                ).catch(() => {});
            } else {
                const memRec = this._memoryOtpQuota.get(this._quotaMemId(hospitalId, flow, scopeKey));
                if (memRec) {
                    memRec.resendLockedUntil = lockUntil;
                    if (!memRec.expiresAt || memRec.expiresAt.getTime() < lockFloorExpire.getTime()) {
                        memRec.expiresAt = lockFloorExpire;
                    }
                }
            }
            throw httpError(429, MAX_RESENDS_LIMIT_MSG);
        }

        if (AbdmTxn.db && AbdmTxn.db.readyState === 1) {
            const txNow = new Date();
            const cooldownCutoff = new Date(txNow.getTime() - policy.cooldownMs);
            const atomicUpdated = await AbdmTxn.findOneAndUpdate(
                {
                    _id: existing._id,
                    status: { $nin: ['VERIFIED', 'CONSUMED', 'LOCKED', 'FAILED', 'EXPIRED'] },
                    resendCount: { $lt: maxResends },
                    $and: [
                        { $or: [{ expiresAt: null }, { expiresAt: { $gt: txNow } }] },
                        { $or: [{ resendLockedUntil: null }, { resendLockedUntil: { $lte: txNow } }] },
                        { $or: [{ lastOtpSentAt: null }, { lastOtpSentAt: { $lte: cooldownCutoff } }] },
                    ],
                },
                {
                    $set: {
                        resendCount: nextTxnResendCount,
                        lastOtpSentAt: txNow,
                        expiresAt: new Date(txNow.getTime() + policy.txnTtlMs),
                    },
                },
                { new: true }
            );
            if (!atomicUpdated) {
                await this._rollbackOtpSendSlot(reservation);
                const latest = await AbdmTxn.findOne({ _id: existing._id }).lean().catch(() => null);
                if (!latest) throw httpError(404, 'Transaction not found. Please start again.');
                if (latest.status === 'FAILED') {
                    throw httpError(409, 'Previous verification attempt failed for this transaction. Please request a new OTP.');
                }
                if (latest.status === 'EXPIRED' || (latest.expiresAt && new Date(latest.expiresAt) <= txNow)) {
                    if (latest.status !== 'EXPIRED') {
                        await AbdmTxn.updateOne({ _id: latest._id, status: { $ne: 'EXPIRED' } }, { $set: { status: 'EXPIRED' } }).catch(() => {});
                    }
                    throw httpError(410, 'ABDM transaction expired. Please start again.');
                }
                if (latest.status === 'VERIFIED' || latest.status === 'CONSUMED') {
                    throw httpError(409, 'This transaction has already been completed.');
                }
                if (latest.status === 'LOCKED' || (latest.lockedUntil && new Date(latest.lockedUntil) > txNow)) {
                    throw httpError(429, 'Transaction temporarily locked due to repeated failed OTP attempts.');
                }
                if ((latest.resendLockedUntil && new Date(latest.resendLockedUntil) > txNow) || (latest.resendCount || 0) >= maxResends) {
                    throw httpError(429, MAX_RESENDS_LIMIT_MSG);
                }
                throw httpError(429, `Please wait ${Math.ceil(policy.cooldownMs / 1000)} seconds before requesting another OTP.`);
            }
            await this._finalizeOtpSendSlot(reservation, cleanTxnId);
            atomicUpdated._quotaReservation = reservation;
            atomicUpdated._prevTxnState = { resendCount: prevTxnResendCount, lastOtpSentAt: prevTxnSentAt };
            return atomicUpdated;
        }

        // Re-verify transaction status/expiry immediately before mutating in non-DB mock/standalone mode
        const memNow = new Date();
        if (existing.status === 'FAILED') {
            await this._rollbackOtpSendSlot(reservation);
            throw httpError(409, 'Previous verification attempt failed for this transaction. Please request a new OTP.');
        }
        if (existing.status === 'EXPIRED' || (existing.expiresAt && new Date(existing.expiresAt) <= memNow)) {
            await this._rollbackOtpSendSlot(reservation);
            existing.status = 'EXPIRED';
            if (typeof existing.save === 'function') await existing.save().catch(() => {});
            throw httpError(410, 'ABDM transaction expired. Please start again.');
        }
        if (existing.status === 'VERIFIED' || existing.status === 'CONSUMED') {
            await this._rollbackOtpSendSlot(reservation);
            throw httpError(409, 'This transaction has already been completed.');
        }
        if (existing.status === 'LOCKED' || (existing.lockedUntil && new Date(existing.lockedUntil) > memNow)) {
            await this._rollbackOtpSendSlot(reservation);
            throw httpError(429, 'Transaction temporarily locked due to repeated failed OTP attempts.');
        }

        existing.resendCount = nextTxnResendCount;
        existing.lastOtpSentAt = memNow;
        existing.expiresAt = new Date(memNow.getTime() + policy.txnTtlMs);
        if (typeof existing.save === 'function') await existing.save();
        await this._finalizeOtpSendSlot(reservation, cleanTxnId);
        existing._quotaReservation = reservation;
        existing._prevTxnState = { resendCount: prevTxnResendCount, lastOtpSentAt: prevTxnSentAt };
        return existing;
    }

    async _rollbackFailedResend(trackedTxn) {
        if (!trackedTxn) return;
        await this._rollbackOtpSendSlot(trackedTxn._quotaReservation);
        const prev = trackedTxn._prevTxnState || {};
        if (AbdmTxn.db && AbdmTxn.db.readyState === 1) {
            await AbdmTxn.updateOne(
                { _id: trackedTxn._id },
                {
                    $set: {
                        resendCount: prev.resendCount || 0,
                        lastOtpSentAt: prev.lastOtpSentAt || trackedTxn.createdAt || new Date(),
                    },
                }
            ).catch(() => {});
        } else {
            trackedTxn.resendCount = prev.resendCount || 0;
            trackedTxn.lastOtpSentAt = prev.lastOtpSentAt || trackedTxn.lastOtpSentAt;
            if (typeof trackedTxn.save === 'function') await trackedTxn.save().catch(() => {});
        }
    }

    async bindTxn({
        txnId,
        flow,
        hospitalId,
        patientId = null,
        patientModel = 'User',
        clinicType = 'hospital',
        sessionId = null,
        correlationId = null,
        consentAgreementId = null,
        userId,
        meta,
        resendCount = 0,
    }) {
        if (!txnId) throw httpError(502, 'ABDM did not return a transaction id');
        const policy = this._getOtpPolicy();
        const cleanTxnId = String(txnId).trim();
        const existing = await AbdmTxn.findOne({ txnId: cleanTxnId, flow }).select('status lockedUntil').lean();
        if (existing && (existing.status === 'VERIFIED' || existing.status === 'CONSUMED')) {
            throw httpError(409, 'Transaction identifier replay rejected');
        }

        const now = new Date();
        await AbdmTxn.findOneAndUpdate(
            { txnId: cleanTxnId, flow },
            {
                $set: {
                    hospitalId,
                    clinicType,
                    patientId,
                    patientModel,
                    sessionId,
                    correlationId,
                    consentAgreementId,
                    userId: userId || null,
                    meta: meta || {},
                    status: 'ACTIVE',
                    attempts: 0,
                    maxAttempts: policy.maxAttempts,
                    resendCount: Math.max(0, Number(resendCount) || 0),
                    maxResends: policy.maxResends,
                    resendLockedUntil: null,
                    lockedUntil: null,
                    expiresAt: new Date(now.getTime() + policy.txnTtlMs),
                    lastOtpSentAt: now,
                    verifiedAt: null,
                    processingStartedAt: null,
                    createdAt: now
                }
            },
            { upsert: true }
        );
    }

    async claimTxnForVerify({ txnId, flow, hospitalId, patientId = null, sessionId = null, userId }) {
        const policy = this._getOtpPolicy();
        const cleanTxnId = String(txnId || '').trim();
        if (!cleanTxnId) throw httpError(400, 'txnId is required');

        const scopeFilter = {
            txnId: cleanTxnId,
            flow,
            hospitalId,
            patientId: patientId || null,
            ...(sessionId ? { sessionId: String(sessionId).trim() } : {}),
        };

        const now = new Date();
        const claimed = await AbdmTxn.findOneAndUpdate(
            {
                ...scopeFilter,
                userId: userId || null,
                status: 'ACTIVE',
                attempts: { $lt: policy.maxAttempts },
                $and: [
                    { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
                    { $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] }
                ]
            },
            {
                $set: { status: 'PROCESSING', processingStartedAt: now },
                $inc: { attempts: 1 }
            },
            { new: true }
        );

        if (claimed) return claimed;

        // Inspect existing txn for deterministic error reporting (scoped check avoids info leak across hospitals)
        const existing = await AbdmTxn.findOne(scopeFilter).lean();

        if (!existing || (existing.userId && userId && String(existing.userId) !== String(userId))) {
            throw httpError(403, 'Invalid or expired transaction. Please start again.');
        }
        if (existing.status === 'VERIFIED' || existing.status === 'CONSUMED') {
            throw httpError(409, 'This transaction has already been completed and cannot be reused.');
        }
        if (existing.status === 'FAILED') {
            throw httpError(409, 'Previous verification attempt failed for this transaction. Please request a new OTP.');
        }
        if (existing.status === 'PROCESSING') {
            throw httpError(409, 'OTP verification is already in progress for this transaction.');
        }
        if (
            existing.status === 'LOCKED' ||
            (existing.lockedUntil && new Date(existing.lockedUntil) > now) ||
            existing.attempts >= (existing.maxAttempts || policy.maxAttempts)
        ) {
            await AbdmTxn.updateOne(
                { _id: existing._id, status: { $ne: 'LOCKED' } },
                { $set: { status: 'LOCKED', lockedUntil: existing.lockedUntil || new Date(now.getTime() + policy.otpLockMs) } }
            ).catch(() => {});
            throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
        }
        if (existing.expiresAt && new Date(existing.expiresAt) <= now) {
            await AbdmTxn.updateOne({ _id: existing._id }, { $set: { status: 'EXPIRED' } }).catch(() => {});
            throw httpError(410, 'ABDM transaction expired. Please start again.');
        }
        throw httpError(403, 'Invalid or expired transaction. Please start again.');
    }

    async _releaseFailedAttempt(claimedTxn) {
        if (!claimedTxn) return false;
        const policy = this._getOtpPolicy();
        const limit = claimedTxn.maxAttempts || policy.maxAttempts;
        if (claimedTxn.attempts >= limit) {
            await AbdmTxn.updateOne(
                { _id: claimedTxn._id },
                {
                    $set: {
                        status: 'LOCKED',
                        lockedUntil: new Date(Date.now() + policy.otpLockMs),
                        processingStartedAt: null
                    }
                }
            );
            return true;
        }
        await AbdmTxn.updateOne(
            { _id: claimedTxn._id, status: 'PROCESSING' },
            { $set: { status: 'ACTIVE', processingStartedAt: null } }
        );
        return false;
    }

    async _markTxnFailed(claimedTxn, { code = 'VERIFY_FAILED', message = 'Verification persistence failed' } = {}) {
        if (!claimedTxn) return;
        try {
            const doc = typeof AbdmTxn.findById === 'function' ? await AbdmTxn.findById(claimedTxn._id) : null;
            if (doc && typeof doc.recordSanitizedError === 'function') {
                doc.recordSanitizedError({ code, message });
                if (typeof doc.clearTemporaryTokens === 'function') doc.clearTemporaryTokens();
                doc.status = 'FAILED';
                doc.processingStartedAt = null;
                await doc.save();
                return;
            }
        } catch (_) {
            // Fallback to direct atomic update below so status never remains stuck in PROCESSING
        }
        const sanitizedFallbackMessage = String(message || '')
            .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
            .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
            .replace(/\b\d{12}\b/g, '[REDACTED_ID]')
            .slice(0, 300);
        await AbdmTxn.updateOne(
            { _id: claimedTxn._id },
            {
                $set: {
                    status: 'FAILED',
                    processingStartedAt: null,
                    encryptedXToken: null,
                    encryptedRToken: null,
                    encryptedTToken: null,
                    sanitizedError: {
                        code: String(code).slice(0, 64),
                        message: sanitizedFallbackMessage,
                        at: new Date(),
                    },
                },
            }
        ).catch(() => {});
    }

    async _markTxnVerified(claimedTxn, { tokens = null, scope = null } = {}) {
        if (!claimedTxn) return { tokensArchived: false };
        const now = new Date();
        const hasTokens = Boolean(tokens && (tokens.token || tokens.xToken || tokens.refreshToken || tokens.rToken || tokens.tToken));
        const isStrict = typeof config.isStrictSecurityEnv === 'function'
            ? config.isStrictSecurityEnv()
            : ['production', 'staging'].includes(String(process.env.NODE_ENV || '').toLowerCase());

        if (hasTokens) {
            const doc = typeof AbdmTxn.findById === 'function' ? await AbdmTxn.findById(claimedTxn._id) : null;
            if (doc) {
                try {
                    const encStatus = AbdmLinkToken.validateEncryptionConfig({ requireKey: isStrict });
                    if (!encStatus.configured) {
                        // Permitted non-production environment without ABDM_TOKEN_ENCRYPTION_KEY:
                        // skip optional token archival without storing plaintext and complete VERIFIED transition.
                        if (typeof doc.clearTemporaryTokens === 'function') doc.clearTemporaryTokens();
                        if (typeof doc.recordSanitizedError === 'function') {
                            doc.recordSanitizedError({
                                code: 'TOKEN_ARCHIVE_SKIPPED_NO_KEY',
                                message: 'Optional temporary token archival skipped in non-production (ABDM_TOKEN_ENCRYPTION_KEY unset).',
                            });
                        }
                        doc.status = 'VERIFIED';
                        doc.verifiedAt = now;
                        doc.processingStartedAt = null;
                        await doc.save();
                        return { tokensArchived: false, skippedReason: 'NO_ENCRYPTION_KEY' };
                    }

                    doc.setTemporaryTokens({ ...tokens, scope });
                    doc.status = 'VERIFIED';
                    doc.verifiedAt = now;
                    doc.processingStartedAt = null;
                    await doc.save();
                    await this._archiveVerifiedTokensToVault({
                        hospitalId: doc.hospitalId,
                        patientId: doc.patientId,
                        patientModel: doc.patientModel || 'User',
                        flow: doc.flow,
                        txnId: doc.txnId,
                        tokens,
                        scope,
                        encryptedSnapshot: {
                            encryptedXToken: doc.encryptedXToken,
                            xTokenExpiresAt: doc.xTokenExpiresAt,
                            encryptedRToken: doc.encryptedRToken,
                            rTokenExpiresAt: doc.rTokenExpiresAt,
                            encryptedTToken: doc.encryptedTToken,
                            tokenScope: doc.tokenScope,
                        },
                        now,
                    });
                    return { tokensArchived: true };
                } catch (encErr) {
                    // Never store plaintext tokens or leave transaction stuck in PROCESSING after patient persistence succeeded.
                    console.warn('[ABDM] Optional temporary token encryption archival skipped:', encErr.message);
                    if (typeof doc.clearTemporaryTokens === 'function') doc.clearTemporaryTokens();
                    if (typeof doc.recordSanitizedError === 'function') {
                        doc.recordSanitizedError({
                            code: encErr.isConfigError ? 'TOKEN_ENCRYPTION_CONFIG_ERROR' : 'TOKEN_ENCRYPTION_FAILED',
                            message: encErr.message,
                        });
                    }
                    doc.status = 'VERIFIED';
                    doc.verifiedAt = now;
                    doc.processingStartedAt = null;
                    try {
                        await doc.save();
                    } catch (_) {
                        await AbdmTxn.updateOne(
                            { _id: claimedTxn._id },
                            {
                                $set: {
                                    status: 'VERIFIED',
                                    verifiedAt: now,
                                    processingStartedAt: null,
                                    encryptedXToken: null,
                                    encryptedRToken: null,
                                    encryptedTToken: null,
                                },
                            }
                        );
                    }
                    return { tokensArchived: false, skippedReason: 'ENCRYPTION_FAILED' };
                }
            }
        }

        await AbdmTxn.updateOne(
            { _id: claimedTxn._id },
            { $set: { status: 'VERIFIED', verifiedAt: now, processingStartedAt: null } }
        );
        return { tokensArchived: false };
    }

    _canUseModel(Model, methodName = 'findOne') {
        return Boolean(
            Model &&
            typeof Model[methodName] === 'function' &&
            (
                (Model.db && Model.db.readyState === 1) ||
                (mongoose.connection && mongoose.connection.readyState === 1) ||
                Object.prototype.hasOwnProperty.call(Model, methodName)
            )
        );
    }

    async _archiveVerifiedTokensToVault({
        hospitalId,
        patientId = null,
        patientModel = 'User',
        flow = 'LOGIN',
        txnId = null,
        tokens = null,
        scope = null,
        encryptedSnapshot = null,
        preserveExistingRExpiry = false,
        isRefresh = false,
        now = new Date(),
    } = {}) {
        if (!hospitalId || !patientId) return { vaulted: false };
        if (!this._canUseModel(AbdmPatientTokenVault, 'findOneAndUpdate')) return { vaulted: false };
        const checkNow = now instanceof Date ? now : new Date(now);
        const snap = encryptedSnapshot || {};
        const hasEncrypted = Boolean(snap.encryptedXToken || snap.encryptedRToken || snap.encryptedTToken);
        const hasRaw = Boolean(tokens && (tokens.token || tokens.xToken || tokens.refreshToken || tokens.rToken || tokens.tToken));
        if (!hasEncrypted && !hasRaw) return { vaulted: false };

        let setFields;
        if (hasRaw) {
            const tempDoc = new AbdmPatientTokenVault({
                hospitalId,
                patientId,
                patientModel: patientModel || 'User',
                clinicType: patientModel === 'ClinicPatient' ? 'clinic' : 'hospital',
                flow: flow || 'LOGIN',
                txnId: txnId || null,
            });
            if (preserveExistingRExpiry && snap.rTokenExpiresAt) {
                tempDoc.rTokenExpiresAt = snap.rTokenExpiresAt;
            }
            tempDoc.setTemporaryTokens(
                { ...tokens, scope, preserveExistingRExpiry, flow, txnId },
                checkNow
            );
            setFields = {
                patientModel: tempDoc.patientModel,
                clinicType: tempDoc.clinicType,
                flow: tempDoc.flow,
                txnId: tempDoc.txnId,
                encryptedXToken: tempDoc.encryptedXToken,
                encryptedRToken: tempDoc.encryptedRToken,
                encryptedTToken: tempDoc.encryptedTToken,
                xTokenExpiresAt: tempDoc.xTokenExpiresAt,
                rTokenExpiresAt: tempDoc.rTokenExpiresAt,
                tokenScope: tempDoc.tokenScope,
                encryptionVersion: tempDoc.encryptionVersion || 2,
                expiresAt: tempDoc.expiresAt,
                ...(isRefresh ? { lastRefreshedAt: checkNow } : { lastVerifiedAt: checkNow }),
            };
        } else {
            const candidateTimes = [];
            if (snap.xTokenExpiresAt && new Date(snap.xTokenExpiresAt).getTime() > checkNow.getTime()) {
                candidateTimes.push(new Date(snap.xTokenExpiresAt).getTime());
            }
            if (snap.rTokenExpiresAt && new Date(snap.rTokenExpiresAt).getTime() > checkNow.getTime()) {
                candidateTimes.push(new Date(snap.rTokenExpiresAt).getTime());
            }
            if (candidateTimes.length === 0) return { vaulted: false };
            setFields = {
                patientModel: patientModel || 'User',
                clinicType: patientModel === 'ClinicPatient' ? 'clinic' : 'hospital',
                flow: flow || 'LOGIN',
                txnId: txnId || null,
                encryptedXToken: snap.encryptedXToken || null,
                encryptedRToken: snap.encryptedRToken || null,
                encryptedTToken: snap.encryptedTToken || null,
                xTokenExpiresAt: snap.xTokenExpiresAt || null,
                rTokenExpiresAt: snap.rTokenExpiresAt || null,
                tokenScope: Array.isArray(snap.tokenScope) ? snap.tokenScope : [],
                encryptionVersion: 2,
                expiresAt: new Date(Math.max(...candidateTimes)),
                ...(isRefresh ? { lastRefreshedAt: checkNow } : { lastVerifiedAt: checkNow }),
            };
        }

        await AbdmPatientTokenVault.findOneAndUpdate(
            { hospitalId, patientId },
            { $set: setFields },
            { upsert: true, new: true }
        );
        return { vaulted: true };
    }

    async getStatus(hospitalId, patientId) {
        const { patient, patientModel } = await this._resolvePatientForTenant(hospitalId, patientId);
        const a = patient.abdm || {};
        const now = new Date();
        let hasActiveToken = false;
        if (a.isVerified) {
            if (this._canUseModel(AbdmPatientTokenVault, 'findOne')) {
                const vaultQ = AbdmPatientTokenVault.findOne({
                    hospitalId,
                    patientId: patient._id,
                    $or: [
                        { xTokenExpiresAt: { $gt: now } },
                        { rTokenExpiresAt: { $gt: now } },
                    ],
                });
                const vaultMatch = vaultQ && typeof vaultQ.select === 'function'
                    ? await vaultQ.select('_id').lean().catch(() => null)
                    : await Promise.resolve(vaultQ).catch(() => null);
                hasActiveToken = Boolean(vaultMatch);
            }
            if (!hasActiveToken && (AbdmTxn.db && AbdmTxn.db.readyState === 1 || Object.prototype.hasOwnProperty.call(AbdmTxn, 'exists'))) {
                hasActiveToken = Boolean(await AbdmTxn.exists({
                    hospitalId,
                    patientId: patient._id,
                    status: 'VERIFIED',
                    $or: [
                        { encryptedXToken: { $ne: null }, xTokenExpiresAt: { $gt: now } },
                        { encryptedRToken: { $ne: null }, rTokenExpiresAt: { $gt: now } },
                    ],
                }).catch(() => false));
            }
        }
        return {
            success: true,
            isConfigured: client.isConfigured(),
            patientId: patient._id,
            patientType: patientModel === 'ClinicPatient' ? 'clinic' : 'hospital',
            name: patient.name,
            mrn: patient.patientUid || patient.patientId || 'N/A',
            abdm: {
                status: a.status || (a.isVerified ? 'Verified' : 'Not Linked'),
                isVerified: Boolean(a.isVerified),
                verifiedAt: a.verifiedAt || null,
                linkedAt: a.linkedAt || null,
                lastSyncedAt: a.lastSyncedAt || null,
                maskedAbhaNumber: a.abhaNumber ? this.maskAbhaNumber(a.abhaNumber) : null,
                maskedAbhaAddress: a.abhaAddress ? this.maskAbhaAddress(a.abhaAddress) : null,
                preferredAbhaAddress: a.preferredAbhaAddress || a.abhaAddress || null,
                abhaAddressList: Array.isArray(a.abhaAddressList) ? a.abhaAddressList : (a.abhaAddress ? [a.abhaAddress] : []),
                abhaName: a.abhaName || null,
                abhaGender: a.abhaGender || null,
                abhaYearOfBirth: a.abhaYearOfBirth || null,
                dayOfBirth: a.dayOfBirth || null,
                monthOfBirth: a.monthOfBirth || null,
                fullDob: a.fullDob || null,
                maskedAbhaMobile: a.abhaMobile ? this.maskMobile(a.abhaMobile) : null,
                abhaEmail: a.abhaEmail || null,
                abhaAddressText: a.abhaAddressText || null,
                stateName: a.stateName || null,
                districtName: a.districtName || null,
                pincode: a.pincode || null,
                abhaStatus: a.abhaStatus || (a.isVerified ? 'ACTIVE' : null),
                mobileVerified: Boolean(a.mobileVerified),
                emailVerified: Boolean(a.emailVerified),
                identityStatus: a.identityStatus || null,
                verifiedMethod: a.verifiedMethod || null,
                kycVerified: Boolean(a.kycVerified),
                hasActiveToken,
            },
        };
    }

    // ── Create new ABHA (Aadhaar OTP) ────────────────────────────────────────
    async startCreate(hospitalId, patientId, userId, { aadhaarNumber, consentAgreementId = null }) {
        if (!client.isConfigured()) return notConfigured();
        const { patient, patientModel, tenantId, hospital } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (patient.abdm && patient.abdm.isVerified) throw httpError(409, 'ABHA already linked to this patient');

        const aadhaar = this._assertValidAadhaarInput(aadhaarNumber);

        await this._assertConsentAuthorized({
            hospitalId: tenantId,
            patientId: patient._id,
            consentAgreementId,
            expectedPurpose: 'ABHA_CREATION_AADHAAR_OTP',
        });

        const latestTxn = await this._assertCanSendOtp({ hospitalId: tenantId, patientId: patient._id, flow: 'ENROL' });
        const reservation = await this._acquireOtpSendSlot({
            hospitalId: tenantId,
            flow: 'ENROL',
            patientId: patient._id,
            syncTxnLastSentAt: (latestTxn && latestTxn.status !== 'VERIFIED' && latestTxn.status !== 'CONSUMED')
                ? latestTxn.lastOtpSentAt
                : null,
        });

        let r;
        try {
            r = await client.requestEnrolOtp({ aadhaar }); // encrypted inside the client
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }

        try {
            await this.bindTxn({
                txnId: r.txnId,
                flow: 'ENROL',
                hospitalId: tenantId,
                patientId: patient._id,
                patientModel,
                clinicType: hospital.clinicType || 'hospital',
                consentAgreementId: consentAgreementId || null,
                userId,
                resendCount: reservation.newResendCount,
            });
            await this._finalizeOtpSendSlot(reservation, r.txnId);
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }

        return { success: true, configured: true, txnId: r.txnId, message: 'OTP sent to the Aadhaar-registered mobile number' };
    }

    async resendCreateOtp(hospitalId, patientId, userId, { txnId, aadhaarNumber }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId) throw httpError(400, 'txnId is required');

        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (patient.abdm && patient.abdm.isVerified) throw httpError(409, 'ABHA already linked to this patient');

        const aadhaar = this._assertValidAadhaarInput(aadhaarNumber);

        const tracked = await this.assertAndTrackResend({
            hospitalId: tenantId,
            txnId,
            flow: 'ENROL',
            userId,
            patientId: patient._id,
        });

        let r;
        try {
            r = await client.requestEnrolOtp({ aadhaar, txnId: String(txnId).trim() });
        } catch (err) {
            await this._rollbackFailedResend(tracked);
            throw err;
        }

        return {
            success: true,
            configured: true,
            txnId: (r && r.txnId) || String(txnId).trim(),
            resendCount: tracked.resendCount,
            maxResends: tracked.maxResends,
            message: 'OTP resent to the Aadhaar-registered mobile number',
        };
    }

    async verifyCreate(hospitalId, patientId, userId, { txnId, otp, mobile }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId || !otp) throw httpError(400, 'txnId and otp are required');

        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const mob = String(mobile || patient.phone || patient.mobile || '').replace(/\D/g, '').slice(-10);
        if (!mob || mob.length !== 10) {
            throw httpError(400, 'A valid 10-digit mobile number is required to link the ABHA profile.');
        }

        // Fail closed BEFORE consuming OTP/enrolling at ABDM if prod/staging key is missing or key is malformed
        this._assertEncryptionConfigBeforeVerify({ requireTokenArchival: false });

        const claimed = await this.claimTxnForVerify({
            txnId,
            flow: 'ENROL',
            hospitalId: tenantId,
            patientId: patient._id,
            userId
        });

        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }

        let enrolResp;
        let profile;
        let tokens = null;
        try {
            enrolResp = await client.enrolByAadhaar({ txnId, otp: otpStr, mobile: mob });
            profile = enrolResp && enrolResp.profile;
            tokens = (enrolResp && enrolResp.tokens) || null;
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }

        if (!profile) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw httpError(502, 'ABDM did not return the created ABHA');
        }

        // Persist patient ABHA linkage FIRST so verified ABHA is never lost if optional token archival is skipped/fails
        let abha;
        try {
            await this._assertSameLinkedAbhaIfReverify(patient, profile, Boolean(claimed.meta && claimed.meta.reverify), { claimedTxn: claimed });
            abha = await this.persist(patient, profile, {
                patientModel,
                tenantId,
                flow: 'ENROL',
                txnId: claimed.txnId || txnId,
                userId,
                isEnrolmentNew: true,
            });
        } catch (persistErr) {
            await this._markTxnFailed(claimed, {
                code: persistErr.code === 11000 || persistErr.status === 409 ? (persistErr.code || 'DUPLICATE_ABHA_MAPPING') : 'PATIENT_PERSIST_FAILED',
                message: persistErr.message,
            });
            throw persistErr;
        }

        const tokenResult = await this._markTxnVerified(claimed, { tokens, scope: ['abha-enrol'] });
        await this._clearOtpQuotaScope({ hospitalId: tenantId, flow: 'ENROL', patientId: patient._id, txnId });

        const profileMobile = String((profile && profile.mobile) || '').replace(/\D/g, '').slice(-10);
        const requiresMobileOtp = Boolean(mob && profileMobile && mob !== profileMobile);

        return {
            success: true,
            message: 'ABHA created and linked to the patient',
            isNew: Boolean(enrolResp && enrolResp.isNew),
            requiresMobileOtp,
            maskedMobile: this.maskMobile(mob || profileMobile),
            tokensArchived: Boolean(tokenResult && tokenResult.tokensArchived),
            txnId: (enrolResp && enrolResp.txnId) || String(txnId).trim(),
            abha,
        };
    }

    // ── Link existing ABHA (by 14-digit ABHA number) ─────────────────────────
    async startLink(hospitalId, patientId, userId, { abhaIdentifier, authMethod = 'AADHAAR_OTP', consentAgreementId = null, reverify = false }) {
        if (!client.isConfigured()) return notConfigured();
        const { patient, patientModel, tenantId, hospital } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (patient.abdm && patient.abdm.isVerified && !reverify) {
            throw httpError(409, 'ABHA already linked to this patient');
        }

        const digits = String(abhaIdentifier || '').replace(/\D/g, '');
        if (digits.length !== 14) {
            throw httpError(400, 'Please enter a valid 14-digit ABHA number');
        }
        const abhaNumber = `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`;

        if (reverify && patient.abdm && patient.abdm.isVerified && patient.abdm.abhaNumber) {
            const linkedDigits = String(patient.abdm.abhaNumber || '').replace(/\D/g, '');
            if (linkedDigits && linkedDigits !== digits) {
                const mismatchErr = httpError(409, 'Entered ABHA Number does not match the patient\'s linked ABHA. Unlink existing ABHA first.');
                mismatchErr.code = 'REVERIFY_ABHA_MISMATCH';
                throw mismatchErr;
            }
        }

        await this._assertConsentAuthorized({
            hospitalId: tenantId,
            patientId: patient._id,
            consentAgreementId,
            expectedPurpose: 'ABHA_VERIFICATION',
        });

        const dup = patientModel === 'ClinicPatient'
            ? await ClinicPatient.findOne({ clinicId: tenantId, _id: { $ne: patient._id }, 'abdm.abhaNumber': abhaNumber }).select('_id').lean()
            : await User.findOne({ hospitalId: tenantId, _id: { $ne: patient._id }, 'abdm.abhaNumber': abhaNumber }).select('_id').lean();
        if (dup) throw httpError(409, 'This ABHA is already linked to another patient in this facility');

        const latestTxn = await this._assertCanSendOtp({ hospitalId: tenantId, patientId: patient._id, flow: 'LOGIN' });
        const reservation = await this._acquireOtpSendSlot({
            hospitalId: tenantId,
            flow: 'LOGIN',
            patientId: patient._id,
            syncTxnLastSentAt: (latestTxn && latestTxn.status !== 'VERIFIED' && latestTxn.status !== 'CONSUMED')
                ? latestTxn.lastOtpSentAt
                : null,
        });

        const viaAadhaar = String(authMethod).toUpperCase() !== 'MOBILE_OTP';
        const scope = viaAadhaar ? ['abha-login', 'aadhaar-verify'] : ['abha-login', 'mobile-verify'];

        let r;
        try {
            r = await client.requestLoginOtp({
                loginHint: 'abha-number', loginId: abhaNumber, otpSystem: viaAadhaar ? 'aadhaar' : 'abdm', scope,
            });
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            if (this._isAbhaNotFoundError(err)) {
                const nfErr = httpError(404, 'No ABHA account found for the entered 14-digit ABHA number.');
                nfErr.code = 'ABHA_NOT_FOUND';
                nfErr.abdmCode = err.abdmCode || 'ABDM-1114';
                throw nfErr;
            }
            throw err;
        }

        try {
            await this.bindTxn({
                txnId: r.txnId,
                flow: 'LOGIN',
                hospitalId: tenantId,
                patientId: patient._id,
                patientModel,
                clinicType: hospital.clinicType || 'hospital',
                consentAgreementId: consentAgreementId || null,
                userId,
                meta: { scope, reverify: Boolean(reverify) },
                resendCount: reservation.newResendCount,
            });
            await this._finalizeOtpSendSlot(reservation, r.txnId);
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }

        return { success: true, configured: true, txnId: r.txnId, authMode: authMethod, message: (r && r.message) || 'OTP sent by ABDM' };
    }

    async resendLinkOtp(hospitalId, patientId, userId, { txnId, abhaIdentifier, authMethod = 'AADHAAR_OTP', consentAgreementId = null, reverify = false }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId) throw httpError(400, 'txnId is required');

        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (patient.abdm && patient.abdm.isVerified && !reverify) {
            throw httpError(409, 'ABHA already linked to this patient');
        }

        const digits = String(abhaIdentifier || '').replace(/\D/g, '');
        if (digits.length !== 14) {
            throw httpError(400, 'Please enter a valid 14-digit ABHA number');
        }
        const abhaNumber = `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`;

        const cleanTxnId = String(txnId).trim();
        const existingTxn = await AbdmTxn.findOne({ txnId: cleanTxnId, flow: 'LOGIN', hospitalId: tenantId });
        if (!existingTxn) {
            throw httpError(404, 'Transaction not found. Please start again.');
        }
        if (patientId && existingTxn.patientId && String(existingTxn.patientId) !== String(patient._id)) {
            throw httpError(403, 'Transaction does not belong to this patient.');
        }
        if (existingTxn.userId && userId && String(existingTxn.userId) !== String(userId)) {
            throw httpError(403, 'Unauthorized transaction resend attempt.');
        }
        if (
            consentAgreementId &&
            existingTxn.consentAgreementId &&
            String(consentAgreementId) !== String(existingTxn.consentAgreementId)
        ) {
            const err = httpError(403, 'Consent record does not match the active ABHA transaction');
            err.code = 'CONSENT_TENANT_MISMATCH';
            throw err;
        }

        await this._assertConsentAuthorized({
            hospitalId: tenantId,
            patientId: patient._id,
            consentAgreementId: existingTxn.consentAgreementId || consentAgreementId || null,
            expectedPurpose: 'ABHA_VERIFICATION',
        });

        const tracked = await this.assertAndTrackResend({
            hospitalId: tenantId,
            txnId: cleanTxnId,
            flow: 'LOGIN',
            userId,
            patientId: patient._id,
        });

        const viaAadhaar = String(authMethod).toUpperCase() !== 'MOBILE_OTP';
        const scope = (tracked.meta && tracked.meta.scope) || (viaAadhaar ? ['abha-login', 'aadhaar-verify'] : ['abha-login', 'mobile-verify']);

        let r;
        try {
            r = await client.requestLoginOtp({
                loginHint: 'abha-number',
                loginId: abhaNumber,
                otpSystem: viaAadhaar ? 'aadhaar' : 'abdm',
                scope,
                txnId: String(txnId).trim(),
            });
        } catch (err) {
            await this._rollbackFailedResend(tracked);
            throw err;
        }

        return {
            success: true,
            configured: true,
            txnId: (r && r.txnId) || String(txnId).trim(),
            resendCount: tracked.resendCount,
            maxResends: tracked.maxResends,
            authMode: authMethod,
            message: (r && r.message) || 'OTP resent by ABDM',
        };
    }

    async verifyLink(hospitalId, patientId, userId, { txnId, otp }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId || !otp) throw httpError(400, 'txnId and otp are required');

        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);

        // Fail closed BEFORE consuming OTP at ABDM if prod/staging key is missing or key is malformed
        this._assertEncryptionConfigBeforeVerify({ requireTokenArchival: false });

        const claimed = await this.claimTxnForVerify({
            txnId,
            flow: 'LOGIN',
            hospitalId: tenantId,
            patientId: patient._id,
            userId
        });

        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }

        let profile;
        let tokens = null;
        const scopeUsed = (claimed.meta && claimed.meta.scope) || ['abha-login', 'aadhaar-verify'];
        try {
            const resp = await client.verifyLogin({
                txnId,
                otp: otpStr,
                scope: scopeUsed
            });
            profile = resp && resp.profile;
            tokens = (resp && resp.tokens) || null;
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }

        if (!profile) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw httpError(502, 'ABDM did not return verified ABHA details');
        }

        // Persist patient ABHA linkage FIRST so verified ABHA is never lost if optional token archival is skipped/fails
        let abha;
        try {
            const linkXToken = tokens && (tokens.xToken || tokens.token);
            if (linkXToken && (!profile.name || (!profile.yearOfBirth && !profile.dob) || !profile.gender) && typeof client.getProfileAccount === 'function') {
                const fullAcc = await client.getProfileAccount({ xToken: linkXToken }).catch((e) => {
                    if (e && (e.isOutboundBlocked || e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw e;
                    return null;
                });
                if (fullAcc && fullAcc.profile) {
                    profile = { ...profile, ...fullAcc.profile };
                }
            }

            await this._assertSameLinkedAbhaIfReverify(patient, profile, Boolean(claimed.meta && claimed.meta.reverify), { claimedTxn: claimed });
            abha = await this.persist(patient, profile, {
                patientModel,
                tenantId,
                flow: 'LOGIN',
                txnId: claimed.txnId || txnId,
                userId,
                isEnrolmentNew: false,
            });
        } catch (persistErr) {
            await this._markTxnFailed(claimed, {
                code: persistErr.code === 11000 || persistErr.status === 409 ? (persistErr.code || 'DUPLICATE_ABHA_MAPPING') : 'PATIENT_PERSIST_FAILED',
                message: persistErr.message,
            });
            throw persistErr;
        }

        const tokenResult = await this._markTxnVerified(claimed, { tokens, scope: scopeUsed });
        await this._clearOtpQuotaScope({ hospitalId: tenantId, flow: 'LOGIN', patientId: patient._id, txnId });

        const abhaMobile = String((profile && profile.mobile) || '').replace(/\D/g, '').slice(-10);
        const localMobile = String(patient.phone || patient.mobile || '').replace(/\D/g, '').slice(-10);
        const requiresMobileUpdate = Boolean(abhaMobile && localMobile && abhaMobile !== localMobile);

        return {
            success: true,
            message: 'ABHA verified and linked',
            abha,
            requiresMobileUpdate,
            maskedAbhaMobile: abhaMobile ? this.maskMobile(abhaMobile) : null,
            tokensArchived: Boolean(tokenResult && tokenResult.tokensArchived),
        };
    }

    // ── Phase 3 Helpers ──────────────────────────────────────────────────────
    maskMobile(mobile) {
        const clean = String(mobile || '').replace(/\D/g, '').slice(-10);
        if (!clean) return '';
        return clean.length <= 4 ? '******' : `******${clean.slice(-4)}`;
    }

    _checkSameLinkedAbhaIfReverify(patient, profile, isReverify) {
        if (!isReverify || !patient || !patient.abdm || !patient.abdm.isVerified) return;
        const normalizeNum = (n) => String(n || '').replace(/\D/g, '');
        const existingNum = normalizeNum(patient.abdm.abhaNumber);
        const incomingNum = normalizeNum(profile && (profile.ABHANumber || profile.healthIdNumber || profile.abhaNumber));
        if (existingNum && incomingNum && existingNum !== incomingNum) {
            const err = httpError(409, 'Verified ABHA does not match this patient\'s linked ABHA. Unlink existing ABHA first.');
            err.code = 'REVERIFY_ABHA_MISMATCH';
            throw err;
        }
        const existingAddr = String(patient.abdm.abhaAddress || '').trim().toLowerCase();
        const incomingAddr = String(
            (profile && ((profile.phrAddress && profile.phrAddress[0]) || profile.preferredAbhaAddress || profile.preferredAddress || profile.abhaAddress)) || ''
        ).trim().toLowerCase();
        if (!existingNum && existingAddr && incomingAddr && existingAddr !== incomingAddr) {
            const err = httpError(409, 'Verified ABHA Address does not match this patient\'s linked ABHA. Unlink existing ABHA first.');
            err.code = 'REVERIFY_ABHA_MISMATCH';
            throw err;
        }
    }

    _assertSameLinkedAbhaIfReverify(patient, profile, isReverify, options = {}) {
        const claimedTxn = (options && options.claimedTxn) || null;
        if (!claimedTxn) {
            return this._checkSameLinkedAbhaIfReverify(patient, profile, isReverify);
        }
        return (async () => {
            try {
                this._checkSameLinkedAbhaIfReverify(patient, profile, isReverify);
            } catch (err) {
                await this._markTxnFailed(claimedTxn, {
                    code: err.code || 'REVERIFY_ABHA_MISMATCH',
                    message: err.message,
                });
                throw err;
            }
        })();
    }

    _isAbhaNotFoundError(err) {
        if (!err) return false;
        const code = String(err.abdmCode || '');
        const msg = String(err.message || '');
        return err.status === 404 ||
            /1114|ABDM-1114|NOT[_\s-]?FOUND/i.test(code) ||
            /ABDM-1114|does not exist|no abha.*found|user not found|account not found/i.test(msg);
    }

    async _resolveHospitalOnly(hospitalId) {
        if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
            throw httpError(400, 'Valid hospital or clinic ID is required');
        }
        const hospital = await Hospital.findOne({ _id: hospitalId, isActive: { $ne: false } })
            .select('_id name clinicType abdm')
            .lean();
        if (!hospital) throw httpError(404, 'Hospital or clinic not found or inactive');
        return hospital;
    }

    async _syncTenantUserAbdm(patient, resolvedModel, updateObj, { maxRetries = 1 } = {}) {
        if (resolvedModel !== 'User' || !patient || !patient.hospitalId || mongoose.connection.readyState !== 1) {
            return { synced: false, skipped: true };
        }
        const attempts = Math.max(1, Number(maxRetries) + 1 || 2);
        let lastErr = null;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            try {
                const tdb = await tenantDb.getTenantConnection(String(patient.hospitalId));
                if (!tdb) {
                    throw Object.assign(new Error('Tenant database connection unavailable for ABHA sync'), {
                        status: 502,
                        code: 'ABDM_TENANT_SYNC_FAILED',
                    });
                }
                const tm = tenantModels.getTenantModels(tdb);
                if (!tm || !tm.User) {
                    throw Object.assign(new Error('Tenant User model unavailable for ABHA sync'), {
                        status: 502,
                        code: 'ABDM_TENANT_SYNC_FAILED',
                    });
                }
                await tm.User.findByIdAndUpdate(patient._id, { $set: { abdm: updateObj } });
                return { synced: true, attempt };
            } catch (err) {
                lastErr = err;
                console.error(`[ABHA] tenant DB sync attempt ${attempt}/${attempts} failed:`, err.message); // no PHI in the log
                if (attempt < attempts) {
                    await new Promise((r) => setTimeout(r, 25));
                }
            }
        }
        const syncErr = Object.assign(
            new Error(`Tenant database ABHA sync failed: ${(lastErr && lastErr.message) || 'Unknown error'}`),
            {
                status: (lastErr && lastErr.status) || 502,
                code: 'ABDM_TENANT_SYNC_FAILED',
                cause: lastErr,
            }
        );
        throw syncErr;
    }

    _clonePatientAbdmSnapshot(patient) {
        const raw = patient && patient.abdm;
        if (!raw) return undefined;
        const plain = typeof raw.toObject === 'function' ? raw.toObject() : { ...raw };
        return JSON.parse(JSON.stringify(plain));
    }

    async _initiatePatientOtpFlow({
        hospitalId,
        patientId,
        userId,
        flow,
        allowAlreadyVerified = false,
        consentAgreementId = null,
        meta = {},
        requestFn,
        notFoundFallback = false,
    }) {
        if (!client.isConfigured()) return notConfigured();
        const { patient, patientModel, tenantId, hospital } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (!allowAlreadyVerified && patient.abdm && patient.abdm.isVerified) {
            throw httpError(409, 'ABHA already linked to this patient');
        }

        const expectedConsentPurpose =
            flow === 'ENROL' ? 'ABHA_CREATION_AADHAAR_OTP'
            : flow === 'UPDATE_MOBILE' ? 'MOBILE_UPDATE'
            : ['LOGIN', 'LOGIN_PHR', 'LOGIN_AADHAAR', 'SEARCH_MOBILE'].includes(flow) ? 'ABHA_VERIFICATION'
            : null;
        if (expectedConsentPurpose) {
            await this._assertConsentAuthorized({
                hospitalId: tenantId,
                patientId: patient._id,
                consentAgreementId,
                expectedPurpose: expectedConsentPurpose,
            });
        }

        const latestTxn = await this._assertCanSendOtp({ hospitalId: tenantId, patientId: patient._id, flow });
        const reservation = await this._acquireOtpSendSlot({
            hospitalId: tenantId,
            flow,
            patientId: patient._id,
            syncTxnLastSentAt: (latestTxn && latestTxn.status !== 'VERIFIED' && latestTxn.status !== 'CONSUMED')
                ? latestTxn.lastOtpSentAt
                : null,
        });

        let r;
        try {
            r = await requestFn({ patient, patientModel, tenantId, hospital });
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            if (notFoundFallback && this._isAbhaNotFoundError(err)) {
                return {
                    success: true,
                    configured: true,
                    accountExists: false,
                    code: err.abdmCode || 'ABDM-1114',
                    message: 'No existing ABHA account found for the entered Aadhaar. Proceed to Create ABHA.',
                };
            }
            throw err;
        }

        try {
            await this.bindTxn({
                txnId: r.txnId,
                flow,
                hospitalId: tenantId,
                patientId: patient._id,
                patientModel,
                clinicType: hospital.clinicType || 'hospital',
                consentAgreementId: consentAgreementId || null,
                userId,
                meta,
                resendCount: reservation.newResendCount,
            });
            await this._finalizeOtpSendSlot(reservation, r.txnId);
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }

        return {
            success: true,
            configured: true,
            accountExists: true,
            txnId: r.txnId,
            message: r.message || 'OTP sent by ABDM',
        };
    }

    async _resendPatientOtpFlow({
        hospitalId,
        patientId,
        userId,
        flow,
        txnId,
        allowAlreadyVerified = false,
        resendFn,
    }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId) throw httpError(400, 'txnId is required');

        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (!allowAlreadyVerified && patient.abdm && patient.abdm.isVerified) {
            throw httpError(409, 'ABHA already linked to this patient');
        }

        const tracked = await this.assertAndTrackResend({
            hospitalId: tenantId,
            txnId,
            flow,
            userId,
            patientId: patient._id,
        });

        let r;
        try {
            r = await resendFn({ tracked, patient, tenantId });
        } catch (err) {
            await this._rollbackFailedResend(tracked);
            throw err;
        }

        return {
            success: true,
            configured: true,
            txnId: (r && r.txnId) || String(txnId).trim(),
            resendCount: tracked.resendCount,
            maxResends: tracked.maxResends,
            message: (r && r.message) || 'OTP resent by ABDM',
        };
    }

    async _verifyPatientLoginAndPersist({
        hospitalId,
        patientId,
        userId,
        flow,
        txnId,
        otp,
        fallbackScope,
        verifyFn,
        successMessage = 'ABHA verified and linked',
    }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId || !otp) throw httpError(400, 'txnId and otp are required');

        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        this._assertEncryptionConfigBeforeVerify({ requireTokenArchival: false });

        const claimed = await this.claimTxnForVerify({
            txnId,
            flow,
            hospitalId: tenantId,
            patientId: patient._id,
            userId,
        });

        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }

        const scopeUsed = (claimed.meta && claimed.meta.scope) || fallbackScope;
        let resp;
        try {
            resp = await verifyFn({ claimed, otp: otpStr, scopeUsed });
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }

        let profile = resp && resp.profile;
        const tokens = (resp && resp.tokens) || null;
        if (!profile) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw httpError(502, 'ABDM did not return verified ABHA details');
        }

        let abha;
        try {
            const loginXToken = tokens && (tokens.xToken || tokens.token);
            if (loginXToken && (!profile.name || (!profile.yearOfBirth && !profile.dob) || !profile.gender) && typeof client.getProfileAccount === 'function') {
                const fullAcc = await client.getProfileAccount({ xToken: loginXToken }).catch((e) => {
                    if (e && (e.isOutboundBlocked || e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw e;
                    return null;
                });
                if (fullAcc && fullAcc.profile) {
                    profile = { ...profile, ...fullAcc.profile };
                }
            }

            await this._assertSameLinkedAbhaIfReverify(patient, profile, Boolean(claimed.meta && claimed.meta.reverify), { claimedTxn: claimed });
            abha = await this.persist(patient, profile, {
                patientModel,
                tenantId,
                flow,
                txnId: claimed.txnId || txnId,
                userId,
                isEnrolmentNew: false,
            });
        } catch (persistErr) {
            await this._markTxnFailed(claimed, {
                code: persistErr.code === 11000 || persistErr.status === 409 ? (persistErr.code || 'DUPLICATE_ABHA_MAPPING') : 'PATIENT_PERSIST_FAILED',
                message: persistErr.message,
            });
            throw persistErr;
        }

        const tokenResult = await this._markTxnVerified(claimed, { tokens, scope: scopeUsed });
        await this._clearOtpQuotaScope({ hospitalId: tenantId, flow, patientId: patient._id, txnId });

        const abhaMobile = String((profile && profile.mobile) || '').replace(/\D/g, '').slice(-10);
        const localMobile = String(patient.phone || patient.mobile || '').replace(/\D/g, '').slice(-10);

        return {
            success: true,
            accountExists: true,
            message: successMessage,
            abha,
            requiresMobileUpdate: Boolean(abhaMobile && localMobile && abhaMobile !== localMobile),
            maskedAbhaMobile: abhaMobile ? this.maskMobile(abhaMobile) : null,
            tokensArchived: Boolean(tokenResult && tokenResult.tokensArchived),
        };
    }

    // ── Consent v1.4 (PRIVATE Entity) ────────────────────────────────────────
    getConsentTemplate({ language = 'en' } = {}) {
        const normalizedLang = AbdmConsentAgreement.SUPPORTED_LANGUAGES.includes(String(language || '').toLowerCase())
            ? String(language).toLowerCase()
            : 'en';
        const copy = CONSENT_TRANSLATIONS[normalizedLang] || CONSENT_TRANSLATIONS.en;
        return {
            success: true,
            consentCode: 'abha-enrollment',
            consentVersion: '1.4',
            entityType: 'PRIVATE',
            language: normalizedLang,
            supportedLanguages: AbdmConsentAgreement.SUPPORTED_LANGUAGES,
            title: copy.title,
            termsHeading: copy.termsHeading,
            termsAndConditions: copy.termsAndConditions,
            termsCheckboxLabel: copy.termsCheckboxLabel,
            declarationsHeading: copy.declarationsHeading,
            summary: copy.summary,
            declarations: copy.declarations.map((d) => ({ ...d })),
            confirmations: {
                workerTemplate: copy.confirmations.workerTemplate,
                beneficiaryTemplate: copy.confirmations.beneficiaryTemplate,
            },
        };
    }

    async recordConsent(hospitalId, userId, payload = {}, auditCtx = {}) {
        let resolvedTenantId = hospitalId;
        let patientModel = 'User';
        let clinicType = 'hospital';
        let patientId = null;
        let patientName = '';

        if (payload.patientId) {
            const resolved = await this._resolvePatientForTenant(hospitalId, payload.patientId);
            resolvedTenantId = resolved.tenantId;
            patientModel = resolved.patientModel;
            clinicType = resolved.hospital.clinicType || 'hospital';
            patientId = resolved.patient._id;
            patientName = resolved.patient.name || '';
        } else {
            const hospital = await this._resolveHospitalOnly(hospitalId);
            resolvedTenantId = hospital._id;
            clinicType = hospital.clinicType || 'hospital';
            if (!payload.sessionId || !String(payload.sessionId).trim()) {
                throw httpError(400, 'patientId or sessionId is required to record ABDM consent');
            }
        }

        const decl = payload.declarations || {};
        const purpose = payload.purpose || 'ABHA_CREATION_AADHAAR_OTP';
        if (payload.termsAccepted !== true) {
            throw httpError(400, 'Explicit acceptance of ABDM Terms and Conditions ("I Agree") is required.');
        }
        if (purpose === 'ABHA_CREATION_AADHAAR_OTP') {
            if (!decl.aadhaarAuthVoluntary || !decl.legacyRecordLinking || !decl.healthRecordSharing || !decl.anonymizedPublicHealthUse) {
                throw httpError(400, 'All mandatory ABDM consent declarations must be checked before proceeding.');
            }
            if (decl.alternateDocumentOptIn === true) {
                throw httpError(400, 'Alternate-document declaration must remain unchecked for Aadhaar OTP flow.');
            }
        }
        if (payload.workerConfirmed !== true) {
            throw httpError(400, 'Healthcare worker confirmation is required before recording consent.');
        }
        if (payload.beneficiaryConfirmed !== true) {
            throw httpError(400, 'Beneficiary confirmation is required before recording consent.');
        }

        const now = new Date();
        const resolvedWorkerName = String(auditCtx.actorName || payload.workerName || '').trim() || 'Authorized Healthcare Worker';
        const resolvedBeneficiaryName = String(patientName || payload.beneficiaryName || '').trim() || 'Beneficiary';

        const doc = await AbdmConsentAgreement.recordGrant({
            hospitalId: resolvedTenantId,
            clinicType,
            patientId,
            patientModel,
            sessionId: payload.sessionId ? String(payload.sessionId).trim() : null,
            txnId: payload.txnId ? String(payload.txnId).trim() : null,
            purpose,
            language: AbdmConsentAgreement.SUPPORTED_LANGUAGES.includes(String(payload.language || '').toLowerCase())
                ? String(payload.language).toLowerCase()
                : 'en',
            consentCode: 'abha-enrollment',
            consentVersion: '1.4',
            termsAccepted: {
                accepted: true,
                acceptedAt: now,
            },
            declarations: {
                aadhaarAuthVoluntary: Boolean(decl.aadhaarAuthVoluntary),
                alternateDocumentOptIn: Boolean(decl.alternateDocumentOptIn),
                legacyRecordLinking: Boolean(decl.legacyRecordLinking),
                healthRecordSharing: Boolean(decl.healthRecordSharing),
                anonymizedPublicHealthUse: Boolean(decl.anonymizedPublicHealthUse),
            },
            workerConfirmation: {
                workerUserId: userId || null,
                workerName: resolvedWorkerName,
                confirmed: true,
                confirmedAt: now,
            },
            beneficiaryConfirmation: {
                beneficiaryName: resolvedBeneficiaryName,
                confirmed: true,
                confirmedAt: now,
            },
            grantedAt: now,
            audit: {
                actorUserId: userId || null,
                actorRole: String(auditCtx.actorRole || ''),
                ipAddress: String(auditCtx.ipAddress || ''),
                userAgent: String(auditCtx.userAgent || '').slice(0, 200),
            },
        });

        return {
            success: true,
            consentId: doc._id,
            consentCode: doc.consentCode,
            consentVersion: doc.consentVersion,
            entityType: doc.entityType,
            status: doc.status,
            purpose: doc.purpose,
            language: doc.language,
            termsAcceptedAt: (doc.termsAccepted && doc.termsAccepted.acceptedAt) || doc.grantedAt,
            workerName: (doc.workerConfirmation && doc.workerConfirmation.workerName) || resolvedWorkerName,
            workerConfirmedAt: (doc.workerConfirmation && doc.workerConfirmation.confirmedAt) || doc.grantedAt,
            beneficiaryName: (doc.beneficiaryConfirmation && doc.beneficiaryConfirmation.beneficiaryName) || resolvedBeneficiaryName,
            beneficiaryConfirmedAt: (doc.beneficiaryConfirmation && doc.beneficiaryConfirmation.confirmedAt) || doc.grantedAt,
            grantedAt: doc.grantedAt,
            expiresAt: doc.expiresAt || null,
        };
    }

    /** Enforce purpose-scoped, non-expired, non-withdrawn Consent v1.4 authorization when DB is connected. */
    async _assertConsentAuthorized({
        hospitalId,
        patientId = null,
        sessionId = null,
        consentAgreementId = null,
        expectedPurpose,
        txnId = null,
    }) {
        if (!AbdmConsentAgreement.db || AbdmConsentAgreement.db.readyState !== 1) {
            return null;
        }
        const now = new Date();

        if (consentAgreementId) {
            if (!mongoose.Types.ObjectId.isValid(String(consentAgreementId))) {
                const err = httpError(400, 'Invalid consentRecordId');
                err.code = 'CONSENT_INVALID';
                throw err;
            }
            const cDoc = await AbdmConsentAgreement.findOne({ _id: consentAgreementId, hospitalId });
            if (!cDoc) {
                const err = httpError(403, 'Consent record not found for this healthcare facility');
                err.code = 'CONSENT_NOT_FOUND';
                throw err;
            }
            if (expectedPurpose && cDoc.purpose !== expectedPurpose) {
                const err = httpError(403, `Consent purpose mismatch: expected ${expectedPurpose} instead of ${cDoc.purpose}`);
                err.code = 'CONSENT_PURPOSE_MISMATCH';
                throw err;
            }
            if (patientId && cDoc.patientId && String(cDoc.patientId) !== String(patientId)) {
                const err = httpError(403, 'Consent record belongs to a different patient');
                err.code = 'CONSENT_TENANT_MISMATCH';
                throw err;
            }
            if (cDoc.status !== 'GRANTED') {
                const err = httpError(403, `Consent status is ${cDoc.status}; fresh consent is required.`);
                err.code = 'CONSENT_INACTIVE';
                throw err;
            }
            if (cDoc.expiresAt && new Date(cDoc.expiresAt) <= now) {
                const err = httpError(403, 'Recorded ABDM Consent v1.4 has expired. Please collect fresh consent.');
                err.code = 'CONSENT_EXPIRED';
                throw err;
            }
            const withdrawn = await AbdmConsentAgreement.exists({
                hospitalId,
                parentConsentId: cDoc._id,
                status: 'WITHDRAWN',
            });
            if (withdrawn) {
                const err = httpError(403, 'This ABDM Consent v1.4 has been withdrawn. Collect fresh consent before proceeding.');
                err.code = 'CONSENT_WITHDRAWN';
                throw err;
            }
            if (txnId && !cDoc.txnId) {
                cDoc.txnId = String(txnId).trim();
                await cDoc.save().catch(() => {});
            }
            return cDoc;
        }

        const hasActive = await AbdmConsentAgreement.hasActiveGrantedConsent({
            hospitalId,
            patientId,
            sessionId,
            purpose: expectedPurpose,
        });
        if (!hasActive) {
            const err = httpError(403, `Active ABDM Consent v1.4 (${expectedPurpose}) is required before sending OTP.`);
            err.code = 'CONSENT_REQUIRED';
            throw err;
        }
        return null;
    }

    async getConsentHistory(hospitalId, patientId, { purpose = null } = {}) {
        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const history = await AbdmConsentAgreement.listHistory({
            hospitalId: tenantId,
            patientId: patient._id,
            purpose: purpose ? String(purpose).trim() : null,
        });
        return {
            success: true,
            patientId: String(patient._id),
            history,
        };
    }

    async withdrawConsent(hospitalId, patientId, userId, { consentId = null, reason = '', actorRole = '', ipAddress = '', userAgent = '' } = {}) {
        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const cleanReason = String(reason || '').trim();
        if (cleanReason.length < 5) {
            throw httpError(400, 'Please provide a reason (minimum 5 characters) to withdraw consent.');
        }

        let targetConsentId = consentId;
        if (!targetConsentId) {
            const latest = await AbdmConsentAgreement.findOne({
                hospitalId: tenantId,
                patientId: patient._id,
                status: 'GRANTED',
            }).sort({ createdAt: -1 }).lean();
            if (!latest) throw httpError(404, 'No active granted consent found for this patient.');
            targetConsentId = latest._id;
        } else {
            const parent = await AbdmConsentAgreement.findOne({
                _id: targetConsentId,
                hospitalId: tenantId,
                patientId: patient._id,
            }).lean();
            if (!parent) throw httpError(404, 'Consent agreement not found for this patient');
        }

        const alreadyWithdrawn = await AbdmConsentAgreement.exists({
            hospitalId: tenantId,
            parentConsentId: targetConsentId,
            status: 'WITHDRAWN',
        });
        if (alreadyWithdrawn) {
            return { success: true, alreadyWithdrawn: true, consentId: String(targetConsentId), message: 'Consent is already withdrawn' };
        }

        const withdrawal = await AbdmConsentAgreement.recordWithdrawal({
            hospitalId: tenantId,
            parentConsentId: targetConsentId,
            withdrawnBy: userId || null,
            reason: cleanReason,
            audit: { actorRole, ipAddress, userAgent },
        });
        return {
            success: true,
            withdrawalId: String(withdrawal._id),
            parentConsentId: String(targetConsentId),
            status: withdrawal.status,
            withdrawnAt: withdrawal.withdrawnAt,
            message: 'ABDM Consent v1.4 withdrawn cleanly (audit event appended)',
        };
    }

    // ── B1 Post-Enrolment: Secondary Mobile / Email / ABHA Address ──────────
    async startCreateSecondaryMobileOtp(hospitalId, patientId, userId, { txnId, mobile }) {
        if (!txnId) throw httpError(400, 'Parent enrolment txnId is required');
        const cleanMobile = this._assertValidMobileInput(mobile);

        return this._initiatePatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'ENROL_MOBILE',
            allowAlreadyVerified: true,
            meta: { parentTxnId: String(txnId).trim(), mobileMask: this.maskMobile(cleanMobile), targetMobile: cleanMobile },
            requestFn: async ({ tenantId, patient }) => {
                const parentTxn = await AbdmTxn.findOne({ txnId: String(txnId).trim(), flow: 'ENROL', hospitalId: tenantId, patientId: patient._id }).lean();
                if (!parentTxn) throw httpError(404, 'Parent enrolment transaction not found for this patient');
                return client.requestEnrolMobileOtp({ txnId: String(txnId).trim(), mobile: cleanMobile });
            },
        });
    }

    async resendCreateSecondaryMobileOtp(hospitalId, patientId, userId, { txnId, mobile }) {
        const cleanMobile = this._assertValidMobileInput(mobile);
        return this._resendPatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'ENROL_MOBILE',
            txnId,
            allowAlreadyVerified: true,
            resendFn: ({ tracked }) => {
                const parentTxnId = (tracked.meta && tracked.meta.parentTxnId) || String(txnId).trim();
                return client.requestEnrolMobileOtp({ txnId: String(parentTxnId).trim(), mobile: cleanMobile });
            },
        });
    }

    async verifyCreateSecondaryMobileOtp(hospitalId, patientId, userId, { txnId, otp, mobile = null }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId || !otp) throw httpError(400, 'txnId and otp are required');
        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const claimed = await this.claimTxnForVerify({ txnId, flow: 'ENROL_MOBILE', hospitalId: tenantId, patientId: patient._id, userId });
        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }
        try {
            const res = await client.verifyEnrolMobileOtp({ txnId: String(txnId).trim(), otp: otpStr });
            const verifiedMobile = String(
                res.mobile || mobile || (claimed.meta && claimed.meta.targetMobile) || ''
            ).replace(/\D/g, '').slice(-10) || null;
            if (verifiedMobile && patient && typeof patient.save === 'function') {
                const previousAbdm = this._clonePatientAbdmSnapshot(patient);
                patient.abdm = {
                    ...(patient.abdm || {}),
                    abhaMobile: verifiedMobile,
                    mobileVerified: true,
                    lastSyncedAt: new Date(),
                };
                await patient.save();
                try {
                    await this._syncTenantUserAbdm(patient, patientModel, patient.abdm);
                } catch (syncErr) {
                    patient.abdm = previousAbdm;
                    await patient.save().catch(() => {});
                    throw syncErr;
                }
            }
            await this._markTxnVerified(claimed, {});
            await this._clearOtpQuotaScope({ hospitalId: tenantId, flow: 'ENROL_MOBILE', patientId: patient._id, txnId });
            return {
                success: true,
                txnId: res.txnId,
                authResult: res.authResult,
                maskedMobile: verifiedMobile ? this.maskMobile(verifiedMobile) : null,
                message: res.message || 'Mobile verified for ABHA enrolment',
            };
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }
    }

    async startCreateEmailOtp(hospitalId, patientId, userId, { txnId, email }) {
        if (!txnId) throw httpError(400, 'Parent enrolment txnId is required');
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw httpError(400, 'A valid email address is required');

        return this._initiatePatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'ENROL_EMAIL',
            allowAlreadyVerified: true,
            meta: { parentTxnId: String(txnId).trim(), targetEmail: cleanEmail },
            requestFn: async ({ tenantId, patient }) => {
                const parentTxn = await AbdmTxn.findOne({ txnId: String(txnId).trim(), flow: 'ENROL', hospitalId: tenantId, patientId: patient._id }).lean();
                if (!parentTxn) throw httpError(404, 'Parent enrolment transaction not found for this patient');
                return client.requestEnrolEmailOtp({ txnId: String(txnId).trim(), email: cleanEmail });
            },
        });
    }

    async resendCreateEmailOtp(hospitalId, patientId, userId, { txnId, email }) {
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw httpError(400, 'A valid email address is required');
        return this._resendPatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'ENROL_EMAIL',
            txnId,
            allowAlreadyVerified: true,
            resendFn: ({ tracked }) => {
                const parentTxnId = (tracked.meta && tracked.meta.parentTxnId) || String(txnId).trim();
                return client.requestEnrolEmailOtp({ txnId: String(parentTxnId).trim(), email: cleanEmail });
            },
        });
    }

    async verifyCreateEmailOtp(hospitalId, patientId, userId, { txnId, otp, email = null }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId || !otp) throw httpError(400, 'txnId and otp are required');
        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const claimed = await this.claimTxnForVerify({ txnId, flow: 'ENROL_EMAIL', hospitalId: tenantId, patientId: patient._id, userId });
        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }
        try {
            const res = await client.verifyEnrolEmailOtp({ txnId: String(txnId).trim(), otp: otpStr });
            const verifiedEmail = String(
                res.email || email || (claimed.meta && claimed.meta.targetEmail) || ''
            ).trim().toLowerCase() || null;
            if (verifiedEmail && patient && typeof patient.save === 'function') {
                const previousAbdm = this._clonePatientAbdmSnapshot(patient);
                patient.abdm = {
                    ...(patient.abdm || {}),
                    abhaEmail: verifiedEmail,
                    emailVerified: true,
                    lastSyncedAt: new Date(),
                };
                await patient.save();
                try {
                    await this._syncTenantUserAbdm(patient, patientModel, patient.abdm);
                } catch (syncErr) {
                    patient.abdm = previousAbdm;
                    await patient.save().catch(() => {});
                    throw syncErr;
                }
            }
            await this._markTxnVerified(claimed, {});
            await this._clearOtpQuotaScope({ hospitalId: tenantId, flow: 'ENROL_EMAIL', patientId: patient._id, txnId });
            return {
                success: true,
                txnId: res.txnId,
                authResult: res.authResult,
                email: verifiedEmail,
                message: res.message || 'Email verified for ABHA profile',
            };
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }
    }

    async getCreateAddressSuggestions(hospitalId, patientId, { txnId = null } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const query = { hospitalId: tenantId, patientId: patient._id, flow: 'ENROL' };
        if (txnId) query.txnId = String(txnId).trim();
        const txn = await AbdmTxn.findOne(query).sort({ createdAt: -1 }).lean();
        if (!txn) throw httpError(404, 'No active ABHA enrolment transaction found for address suggestions');

        const res = await client.getEnrolAddressSuggestions({ txnId: txn.txnId });
        return {
            success: true,
            txnId: res.txnId,
            abhaAddressList: res.abhaAddressList || [],
        };
    }

    validateAbhaAddressFormat(rawAddress) {
        const cleanAddr = String(rawAddress || '').trim().toLowerCase();
        if (!cleanAddr) return { valid: false, value: '', error: 'ABHA address is required' };
        const atParts = cleanAddr.split('@');
        if (atParts.length > 2) {
            return { valid: false, value: cleanAddr, error: 'ABHA address may contain only one @ domain suffix' };
        }
        const hasAt = atParts.length === 2;
        const localPart = atParts[0];
        const domainPart = hasAt ? atParts[1] : '';
        if (hasAt && !['sbx', 'abdm'].includes(domainPart)) {
            return { valid: false, value: cleanAddr, error: 'ABHA address domain suffix must be @sbx or @abdm' };
        }
        const lenValid = hasAt
            ? (cleanAddr.length >= 8 && cleanAddr.length <= 18 && localPart.length >= 3)
            : (localPart.length >= 8 && localPart.length <= 18);
        if (!lenValid) {
            return {
                valid: false,
                value: cleanAddr,
                error: 'ABHA address must be 8 to 18 characters (including @sbx or @abdm when suffix is entered)',
            };
        }
        if (!/^[a-z0-9._]+$/.test(localPart)) {
            return {
                valid: false,
                value: cleanAddr,
                error: 'ABHA address may only contain letters, numbers, at most 1 dot (.), and at most 1 underscore (_)',
            };
        }
        if (/^[._]|[._]$/.test(localPart)) {
            return {
                valid: false,
                value: cleanAddr,
                error: 'Dot (.) and underscore (_) cannot appear at the beginning or end of the ABHA address',
            };
        }
        if ((localPart.match(/\./g) || []).length > 1 || (localPart.match(/_/g) || []).length > 1) {
            return {
                valid: false,
                value: cleanAddr,
                error: 'ABHA address may contain at most 1 dot (.) and 1 underscore (_)',
            };
        }
        return { valid: true, value: cleanAddr, error: '' };
    }

    async createCustomAbhaAddress(hospitalId, patientId, userId, { txnId, abhaAddress, preferred = 1 }) {
        if (!client.isConfigured()) return notConfigured();
        const addrCheck = this.validateAbhaAddressFormat(abhaAddress);
        if (!addrCheck.valid) {
            throw httpError(400, addrCheck.error);
        }
        const cleanAddr = addrCheck.value;
        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        let targetTxnId = txnId ? String(txnId).trim() : '';
        if (!targetTxnId) {
            const latestTxn = await AbdmTxn.findOne({ hospitalId: tenantId, patientId: patient._id, flow: 'ENROL' }).sort({ createdAt: -1 }).lean();
            if (!latestTxn) throw httpError(404, 'No enrolment transaction found to bind ABHA address');
            targetTxnId = latestTxn.txnId;
        } else {
            const owned = await AbdmTxn.findOne({ txnId: targetTxnId, hospitalId: tenantId, patientId: patient._id, flow: 'ENROL' }).select('_id').lean();
            if (!owned) throw httpError(403, 'Enrolment transaction does not belong to this patient');
        }

        let res;
        try {
            res = await client.createAbhaAddress({ txnId: targetTxnId, abhaAddress: cleanAddr, preferred });
        } catch (err) {
            const code = String((err && (err.abdmCode || err.code)) || '').toUpperCase();
            const msg = String((err && err.message) || '');
            if (code === 'ABDM-1040' || code === 'ABDM-1102' || /already\s*(exist|exists|taken|in\s*use|registered)|not\s*available/i.test(msg)) {
                throw Object.assign(new Error('ABHA address already exists.'), {
                    status: 409,
                    code: 'ABHA_ADDRESS_ALREADY_EXISTS',
                    abdmCode: err.abdmCode || code || 'ABHA_ADDRESS_ALREADY_EXISTS',
                });
            }
            throw err;
        }
        const finalAddr = String(res.preferredAbhaAddress || cleanAddr).toLowerCase();
        const dupQuery = { _id: { $ne: patient._id }, 'abdm.abhaAddress': finalAddr };
        const dup = patientModel === 'ClinicPatient'
            ? await ClinicPatient.findOne({ clinicId: tenantId, ...dupQuery }).select('_id').lean()
            : await User.findOne({ hospitalId: tenantId, ...dupQuery }).select('_id').lean();
        if (dup) throw httpError(409, 'ABHA address is already linked to another patient in this facility');

        const previousAbdm = this._clonePatientAbdmSnapshot(patient);
        const existingList = Array.isArray(patient.abdm && patient.abdm.abhaAddressList)
            ? patient.abdm.abhaAddressList
            : [];
        const nextList = Array.from(new Set([finalAddr, ...existingList.map((a) => String(a).trim().toLowerCase()).filter(Boolean)]));
        const resolvedNumber = (patient.abdm && patient.abdm.abhaNumber) || res.healthIdNumber || null;
        patient.abdm = {
            ...(patient.abdm || {}),
            abhaAddress: finalAddr,
            preferredAbhaAddress: finalAddr,
            abhaAddressList: nextList,
            ...(resolvedNumber ? { abhaNumber: resolvedNumber } : {}),
            lastSyncedAt: new Date(),
        };
        await patient.save();
        try {
            await this._syncTenantUserAbdm(patient, patientModel, patient.abdm);
        } catch (syncErr) {
            patient.abdm = previousAbdm;
            await patient.save().catch(() => {});
            throw syncErr;
        }

        return {
            success: true,
            txnId: res.txnId,
            preferredAbhaAddress: finalAddr,
            maskedAbhaAddress: this.maskAbhaAddress(finalAddr),
            abhaAddressList: nextList,
            maskedAbhaNumber: resolvedNumber ? this.maskAbhaNumber(resolvedNumber) : null,
            message: 'Preferred ABHA address saved',
        };
    }

    // ── B1/B2/B3 Token-backed Media & Update Mobile ──────────────────────────
    async _getLatestVerifiedTokenTxn(hospitalId, patientId, { now = new Date() } = {}) {
        this._assertEncryptionConfigBeforeVerify({ requireTokenArchival: true });
        const checkNow = now instanceof Date ? now : new Date(now);
        const reauthErr = () => {
            const err = httpError(409, 'No active ABHA session token found for this patient. Please verify ABHA OTP first.');
            err.code = 'ABHA_REAUTH_REQUIRED';
            return err;
        };

        let sawExpiredToken = false;
        const isDocTokenValid = (doc) => {
            if (!doc) return false;
            const nowMs = checkNow.getTime();
            const hasValidX = Boolean(doc.encryptedXToken && (!doc.xTokenExpiresAt || new Date(doc.xTokenExpiresAt).getTime() > nowMs));
            const hasValidR = Boolean(doc.encryptedRToken && (!doc.rTokenExpiresAt || new Date(doc.rTokenExpiresAt).getTime() > nowMs));
            return hasValidX || hasValidR;
        };

        if (this._canUseModel(AbdmPatientTokenVault, 'findOne')) {
            let vq = AbdmPatientTokenVault.findOne({ hospitalId, patientId });
            if (vq && typeof vq.select === 'function') {
                vq = vq.select('+encryptedXToken +encryptedRToken +encryptedTToken');
            }
            const vaultDoc = await vq;
            if (vaultDoc) {
                if (isDocTokenValid(vaultDoc)) {
                    return vaultDoc;
                }
                if (vaultDoc.encryptedXToken || vaultDoc.encryptedRToken) {
                    sawExpiredToken = true;
                }
            }
        }

        let tq = AbdmTxn.findOne({
            hospitalId,
            patientId,
            status: 'VERIFIED',
            $or: [{ encryptedXToken: { $ne: null } }, { encryptedRToken: { $ne: null } }],
        });
        if (tq && typeof tq.sort === 'function') {
            tq = tq.sort({ verifiedAt: -1, createdAt: -1 });
        }
        const txn = await tq;
        if (txn) {
            if (isDocTokenValid(txn)) {
                return txn;
            }
            sawExpiredToken = true;
        }

        if (sawExpiredToken) {
            const err = httpError(409, 'ABHA session token and 15-day refresh token expired. Please re-verify ABHA OTP.');
            err.code = 'ABHA_REAUTH_REQUIRED';
            throw err;
        }
        throw reauthErr();
    }

    async _executeWithPatientXToken(hospitalId, patientId, operationFn) {
        const txn = await this._getLatestVerifiedTokenTxn(hospitalId, patientId);

        let xToken = null;
        try {
            xToken = txn.getTemporaryToken('x');
        } catch (tokErr) {
            if (!tokErr || (tokErr.code !== 'ABDM_X_TOKEN_EXPIRED' && tokErr.status !== 401)) {
                throw tokErr;
            }
            xToken = null;
        }

        let rToken = null;
        try {
            rToken = txn.getTemporaryToken('r');
        } catch (rErr) {
            if (!rErr || (rErr.code !== 'ABDM_R_TOKEN_EXPIRED' && rErr.status !== 401)) {
                throw rErr;
            }
            rToken = null;
        }

        const reauthError = (msg) => {
            const err = httpError(409, msg || 'ABHA session token expired or unavailable. Please re-verify ABHA OTP.');
            err.code = 'ABHA_REAUTH_REQUIRED';
            return err;
        };

        const tryRefresh = async () => {
            if (!rToken) {
                throw reauthError('ABHA session expired and no refresh token is available. Please re-verify ABHA OTP.');
            }
            const refreshKey = String((txn.patientId && `pat:${txn.patientId}`) || txn._id || patientId);
            if (this._tokenRefreshPromises.has(refreshKey)) {
                return this._tokenRefreshPromises.get(refreshKey);
            }

            const refreshPromise = (async () => {
                let refreshed;
                try {
                    refreshed = await client.refreshProfileToken({ rToken });
                } catch (refreshErr) {
                    if (refreshErr && (refreshErr.status === 401 || refreshErr.status === 400 || refreshErr.status === 403)) {
                        throw reauthError('ABHA session token expired. Please re-verify ABHA OTP to fetch Card/QR or update mobile.');
                    }
                    throw refreshErr;
                }
                const nextTokens = refreshed && refreshed.tokens;
                if (!nextTokens || (!nextTokens.xToken && !nextTokens.token)) {
                    throw reauthError('Failed to refresh ABHA session token. Please re-verify ABHA OTP.');
                }
                const hasRotatedR = Boolean(nextTokens.rToken || nextTokens.refreshToken);
                txn.setTemporaryTokens({
                    ...nextTokens,
                    rToken: nextTokens.rToken || nextTokens.refreshToken || rToken,
                    preserveExistingRExpiry: !hasRotatedR,
                });
                if (typeof txn.save === 'function') {
                    await txn.save();
                }
                await this._archiveVerifiedTokensToVault({
                    hospitalId,
                    patientId,
                    patientModel: txn.patientModel || 'User',
                    flow: txn.flow || 'LOGIN',
                    txnId: txn.txnId || null,
                    tokens: {
                        ...nextTokens,
                        rToken: nextTokens.rToken || nextTokens.refreshToken || rToken,
                    },
                    encryptedSnapshot: {
                        rTokenExpiresAt: txn.rTokenExpiresAt || null,
                    },
                    preserveExistingRExpiry: !hasRotatedR,
                    isRefresh: true,
                }).catch(() => {});
                return txn.getTemporaryToken('x');
            })();

            this._tokenRefreshPromises.set(refreshKey, refreshPromise);
            try {
                return await refreshPromise;
            } finally {
                this._tokenRefreshPromises.delete(refreshKey);
            }
        };

        if (!xToken) {
            xToken = await tryRefresh();
        }

        try {
            return await operationFn(xToken, txn);
        } catch (err) {
            const isUpstreamTokenError = err && (err.status === 401 || /token.*expired|unauthorized|invalid.*token/i.test(String(err.message || '')));
            if (!isUpstreamTokenError) throw err;

            if (!rToken) {
                throw reauthError('ABHA session expired. Please re-verify ABHA OTP to fetch Card/QR or update mobile.');
            }
            try {
                const freshXToken = await tryRefresh();
                return await operationFn(freshXToken, txn);
            } catch (retryErr) {
                if (retryErr && (retryErr.code === 'ABHA_REAUTH_REQUIRED' || retryErr.status === 401)) {
                    throw reauthError('ABHA session expired. Please re-verify ABHA OTP to continue.');
                }
                throw retryErr;
            }
        }
    }

    _resolveMediaFileMeta(media, kind) {
        const buf = Buffer.isBuffer(media && media.buffer) ? media.buffer : Buffer.from((media && media.buffer) || []);
        const rawCt = String((media && media.contentType) || '').toLowerCase();
        const headAscii = buf.slice(0, 16).toString('utf8');
        if (rawCt.includes('application/pdf') || headAscii.startsWith('%PDF')) {
            return {
                buffer: buf,
                contentType: 'application/pdf',
                filename: kind === 'qr' ? 'abha-qr.pdf' : 'abha-card.pdf',
                format: 'pdf',
            };
        }
        if (rawCt.includes('image/jpeg') || rawCt.includes('image/jpg') || (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
            return {
                buffer: buf,
                contentType: 'image/jpeg',
                filename: kind === 'qr' ? 'abha-qr.jpg' : 'abha-card.jpg',
                format: 'jpg',
            };
        }
        if (rawCt.includes('image/svg') || headAscii.trim().startsWith('<svg')) {
            return {
                buffer: buf,
                contentType: 'image/svg+xml',
                filename: kind === 'qr' ? 'abha-qr.svg' : 'abha-card.svg',
                format: 'svg',
            };
        }
        return {
            buffer: buf,
            contentType: (rawCt && rawCt !== 'application/octet-stream') ? media.contentType : 'image/png',
            filename: kind === 'qr' ? 'abha-qr.png' : 'abha-card.png',
            format: 'png',
        };
    }

    async getPatientAbhaCard(hospitalId, patientId, { format = 'auto' } = {}) {
        return this._getPatientAbhaMedia(hospitalId, patientId, 'card', { format });
    }

    async getPatientAbhaQr(hospitalId, patientId) {
        return this._getPatientAbhaMedia(hospitalId, patientId, 'qr');
    }

    async _getPatientAbhaMedia(hospitalId, patientId, kind, { format = 'auto' } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const { patient, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (!patient.abdm || !patient.abdm.isVerified) {
            throw httpError(409, 'ABHA must be verified and linked before downloading ABHA card or QR code');
        }
        const media = await this._executeWithPatientXToken(tenantId, patient._id, async (xToken, txn) => {
            if (txn.flow === 'LOGIN_PHR') {
                return kind === 'qr' ? client.getPhrQrCode({ xToken }) : client.getPhrCard({ xToken, format });
            }
            if (kind === 'qr') return client.getQrCode({ xToken });
            try {
                return await client.getAbhaCard({ xToken, format });
            } catch (cardErr) {
                if (cardErr.status === 404 || cardErr.status === 405 || cardErr.status === 406) {
                    return client.downloadAbhaCard({ xToken });
                }
                throw cardErr;
            }
        });
        return this._resolveMediaFileMeta(media, kind);
    }

    async getLiveAbhaProfile(hospitalId, patientId) {
        if (!client.isConfigured()) return notConfigured();
        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        if (!patient.abdm || !patient.abdm.isVerified) {
            throw httpError(409, 'ABHA must be verified and linked before syncing ABHA profile');
        }
        const raw = await this._executeWithPatientXToken(tenantId, patient._id, async (xToken, txn) => {
            if (txn.flow === 'LOGIN_PHR' && typeof client.getPhrProfile === 'function') {
                try {
                    const phrRes = await client.getPhrProfile({ xToken });
                    if (phrRes && phrRes.profile && (phrRes.profile.name || phrRes.profile.ABHANumber || phrRes.profile.healthIdNumber)) {
                        return phrRes;
                    }
                } catch (phrErr) {
                    if (phrErr && (phrErr.isOutboundBlocked || phrErr.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED' || phrErr.status === 401)) {
                        throw phrErr;
                    }
                }
            }
            if (typeof client.getProfileAccount === 'function') {
                return client.getProfileAccount({ xToken });
            }
            return client.getPhrProfile({ xToken });
        });
        const profile = (raw && raw.profile) || raw || {};
        const f = identityService.extractAbdmProfileFields(profile);
        const now = new Date();
        const previousAbdm = this._clonePatientAbdmSnapshot(patient);
        const mergedList = Array.from(new Set([
            ...(Array.isArray(f.abhaAddressList) ? f.abhaAddressList : []),
            ...((patient.abdm && Array.isArray(patient.abdm.abhaAddressList)) ? patient.abdm.abhaAddressList : []),
            f.abhaAddress,
            patient.abdm && patient.abdm.abhaAddress,
        ].filter(Boolean)));
        const resolvedAbhaNumber = f.abhaNumber || (patient.abdm && patient.abdm.abhaNumber) || null;
        const resolvedAbhaAddress = f.abhaAddress || (patient.abdm && patient.abdm.abhaAddress) || null;

        patient.abdm = {
            ...(patient.abdm || {}),
            ...(resolvedAbhaNumber ? { abhaNumber: resolvedAbhaNumber } : {}),
            ...(resolvedAbhaAddress ? { abhaAddress: resolvedAbhaAddress, preferredAbhaAddress: resolvedAbhaAddress } : {}),
            ...(mergedList.length ? { abhaAddressList: mergedList } : {}),
            ...(f.name ? { abhaName: f.name } : {}),
            ...(f.gender ? { abhaGender: f.gender } : {}),
            ...(f.yob ? { abhaYearOfBirth: f.yob } : {}),
            ...(f.dayOfBirth ? { dayOfBirth: f.dayOfBirth } : {}),
            ...(f.monthOfBirth ? { monthOfBirth: f.monthOfBirth } : {}),
            ...(f.isoDob ? { fullDob: f.isoDob } : {}),
            ...(f.mobile ? { abhaMobile: f.mobile, mobileVerified: true } : {}),
            ...(f.email ? { abhaEmail: f.email, emailVerified: true } : {}),
            ...(f.address ? { abhaAddressText: f.address } : {}),
            ...(f.stateName ? { stateName: f.stateName } : {}),
            ...(f.districtName ? { districtName: f.districtName } : {}),
            ...(f.pincode ? { pincode: f.pincode } : {}),
            ...(f.abhaStatus ? { abhaStatus: f.abhaStatus } : {}),
            ...(typeof profile.kycVerified === 'boolean' ? { kycVerified: Boolean(profile.kycVerified) } : {}),
            lastSyncedAt: now,
        };
        if (typeof patient.save === 'function') {
            await patient.save();
            try {
                await this._syncTenantUserAbdm(patient, patientModel, patient.abdm);
            } catch (syncErr) {
                patient.abdm = previousAbdm;
                await patient.save().catch(() => {});
                throw syncErr;
            }
        }
        const photoRaw = profile.profilePhoto || profile.photo || null;
        return {
            success: true,
            syncedAt: now.toISOString(),
            profile: {
                maskedAbhaNumber: resolvedAbhaNumber ? this.maskAbhaNumber(resolvedAbhaNumber) : null,
                maskedAbhaAddress: resolvedAbhaAddress ? this.maskAbhaAddress(resolvedAbhaAddress) : null,
                preferredAbhaAddress: resolvedAbhaAddress,
                abhaAddressList: mergedList,
                name: patient.abdm.abhaName || null,
                gender: patient.abdm.abhaGender || null,
                dob: patient.abdm.fullDob || null,
                yearOfBirth: patient.abdm.abhaYearOfBirth || null,
                dayOfBirth: patient.abdm.dayOfBirth || null,
                monthOfBirth: patient.abdm.monthOfBirth || null,
                maskedMobile: patient.abdm.abhaMobile ? this.maskMobile(patient.abdm.abhaMobile) : null,
                email: patient.abdm.abhaEmail || null,
                address: patient.abdm.abhaAddressText || null,
                stateName: patient.abdm.stateName || null,
                districtName: patient.abdm.districtName || null,
                pincode: patient.abdm.pincode || null,
                abhaStatus: patient.abdm.abhaStatus || 'ACTIVE',
                kycVerified: Boolean(patient.abdm.kycVerified),
                mobileVerified: Boolean(patient.abdm.mobileVerified),
                emailVerified: Boolean(patient.abdm.emailVerified),
                profilePhoto: (typeof photoRaw === 'string' && photoRaw.length > 20)
                    ? (photoRaw.startsWith('data:image/') ? photoRaw : `data:image/jpeg;base64,${photoRaw}`)
                    : null,
            },
        };
    }

    async startUpdateMobileOtp(hospitalId, patientId, userId, { mobile, consentAgreementId = null }) {
        const cleanMobile = this._assertValidMobileInput(mobile);

        return this._initiatePatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'UPDATE_MOBILE',
            allowAlreadyVerified: true,
            consentAgreementId,
            meta: { mobileMask: this.maskMobile(cleanMobile), targetMobile: cleanMobile },
            requestFn: ({ tenantId, patient }) =>
                this._executeWithPatientXToken(tenantId, patient._id, (xToken) => client.requestUpdateMobileOtp({ xToken, mobile: cleanMobile })),
        });
    }

    async resendUpdateMobileOtp(hospitalId, patientId, userId, { txnId, mobile }) {
        const cleanMobile = this._assertValidMobileInput(mobile);
        return this._resendPatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'UPDATE_MOBILE',
            txnId,
            allowAlreadyVerified: true,
            resendFn: ({ tenantId, patient }) =>
                this._executeWithPatientXToken(tenantId, patient._id, (xToken) => client.requestUpdateMobileOtp({ xToken, mobile: cleanMobile })),
        });
    }

    async verifyUpdateMobileOtp(hospitalId, patientId, userId, { txnId, otp, mobile = null }) {
        if (!client.isConfigured()) return notConfigured();
        if (!txnId || !otp) throw httpError(400, 'txnId and otp are required');
        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const claimed = await this.claimTxnForVerify({ txnId, flow: 'UPDATE_MOBILE', hospitalId: tenantId, patientId: patient._id, userId });
        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }
        try {
            const res = await this._executeWithPatientXToken(tenantId, patient._id, (xToken) =>
                client.verifyUpdateMobileOtp({ xToken, txnId: String(txnId).trim(), otp: otpStr })
            );
            const verifiedMobile = String(
                res.mobile || mobile || (claimed.meta && claimed.meta.targetMobile) || ''
            ).replace(/\D/g, '').slice(-10) || null;
            if (verifiedMobile && patient && typeof patient.save === 'function') {
                const previousAbdm = this._clonePatientAbdmSnapshot(patient);
                patient.abdm = {
                    ...(patient.abdm || {}),
                    abhaMobile: verifiedMobile,
                    mobileVerified: true,
                    lastSyncedAt: new Date(),
                };
                await patient.save();
                try {
                    await this._syncTenantUserAbdm(patient, patientModel, patient.abdm);
                } catch (syncErr) {
                    patient.abdm = previousAbdm;
                    await patient.save().catch(() => {});
                    throw syncErr;
                }
            }
            await this._markTxnVerified(claimed, {});
            await this._clearOtpQuotaScope({ hospitalId: tenantId, flow: 'UPDATE_MOBILE', patientId: patient._id, txnId });
            return {
                success: true,
                txnId: res.txnId,
                authResult: res.authResult,
                maskedMobile: verifiedMobile ? this.maskMobile(verifiedMobile) : null,
                message: res.message || 'ABHA mobile number updated successfully',
            };
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }
    }

    // ── B3 Link via ABHA Address (PHR Login) ─────────────────────────────────
    async searchAbhaAddress(hospitalId, { abhaAddress }) {
        if (!client.isConfigured()) return notConfigured();
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanAddr = String(abhaAddress || '').trim().toLowerCase();
        if (!cleanAddr || !cleanAddr.includes('@')) throw httpError(400, 'Enter a valid ABHA Address (e.g. name@abdm or name@sbx)');

        let res;
        try {
            res = await client.searchPhrAbhaAddress({ abhaAddress: cleanAddr });
        } catch (err) {
            if (this._isAbhaNotFoundError(err)) {
                return {
                    success: true,
                    configured: true,
                    exists: false,
                    abhaAddress: cleanAddr,
                    maskedAbhaNumber: null,
                    authMethods: [],
                    status: 'NOT_FOUND',
                    alreadyLinkedInFacility: false,
                    existingPatient: null,
                    message: 'No ABHA profile found for this ABHA Address.',
                };
            }
            throw err;
        }
        const dup = hospital.clinicType === 'clinic'
            ? await ClinicPatient.findOne({ clinicId: hospital._id, isActive: { $ne: false }, 'abdm.abhaAddress': cleanAddr }).select('_id name patientUid abdm').lean()
            : await User.findOne({ hospitalId: hospital._id, 'abdm.abhaAddress': cleanAddr }).select('_id name patientId mrn abdm').lean();

        return {
            success: true,
            configured: true,
            exists: true,
            abhaAddress: res.abhaAddress || cleanAddr,
            maskedAbhaNumber: res.healthIdNumber ? this.maskAbhaNumber(res.healthIdNumber) : null,
            authMethods: Array.isArray(res.authMethods) && res.authMethods.length > 0 ? res.authMethods : ['MOBILE_OTP'],
            status: res.status || 'ACTIVE',
            alreadyLinkedInFacility: Boolean(dup),
            existingPatient: dup ? {
                _id: dup._id,
                name: dup.name,
                mrn: dup.patientUid || dup.patientId || dup.mrn || 'N/A',
                patientType: hospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
            } : null,
        };
    }

    async startAddressLogin(hospitalId, patientId, userId, { abhaAddress, authMethod = 'MOBILE_OTP', consentAgreementId = null, reverify = false }) {
        const cleanAddr = String(abhaAddress || '').trim().toLowerCase();
        if (!cleanAddr || !cleanAddr.includes('@')) throw httpError(400, 'Enter a valid ABHA Address (e.g. name@abdm or name@sbx)');

        const viaAadhaar = String(authMethod).toUpperCase() === 'AADHAAR_OTP';
        const scope = viaAadhaar ? ['abha-address-login', 'aadhaar-verify'] : ['abha-address-login', 'mobile-verify'];
        const otpSystem = viaAadhaar ? 'aadhaar' : 'abdm';

        return this._initiatePatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'LOGIN_PHR',
            allowAlreadyVerified: Boolean(reverify),
            consentAgreementId,
            meta: { abhaAddress: cleanAddr, scope, authMethod, reverify: Boolean(reverify) },
            requestFn: async ({ tenantId, patient, patientModel }) => {
                const dup = patientModel === 'ClinicPatient'
                    ? await ClinicPatient.findOne({ clinicId: tenantId, _id: { $ne: patient._id }, 'abdm.abhaAddress': cleanAddr }).select('_id').lean()
                    : await User.findOne({ hospitalId: tenantId, _id: { $ne: patient._id }, 'abdm.abhaAddress': cleanAddr }).select('_id').lean();
                if (dup) throw httpError(409, 'This ABHA Address is already linked to another patient in this facility');
                return client.requestPhrLoginOtp({ abhaAddress: cleanAddr, otpSystem, scope });
            },
        });
    }

    async resendAddressLoginOtp(hospitalId, patientId, userId, { txnId, abhaAddress, authMethod = 'MOBILE_OTP', reverify = false }) {
        const cleanAddr = String(abhaAddress || '').trim().toLowerCase();
        if (!cleanAddr || !cleanAddr.includes('@')) throw httpError(400, 'Valid ABHA Address is required');
        const viaAadhaar = String(authMethod).toUpperCase() === 'AADHAAR_OTP';

        return this._resendPatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'LOGIN_PHR',
            txnId,
            allowAlreadyVerified: Boolean(reverify),
            resendFn: ({ tracked }) => {
                const scope = (tracked.meta && tracked.meta.scope) || (viaAadhaar ? ['abha-address-login', 'aadhaar-verify'] : ['abha-address-login', 'mobile-verify']);
                return client.requestPhrLoginOtp({
                    abhaAddress: cleanAddr,
                    otpSystem: viaAadhaar ? 'aadhaar' : 'abdm',
                    scope,
                    txnId: String(txnId).trim(),
                });
            },
        });
    }

    async verifyAddressLogin(hospitalId, patientId, userId, { txnId, otp }) {
        return this._verifyPatientLoginAndPersist({
            hospitalId,
            patientId,
            userId,
            flow: 'LOGIN_PHR',
            txnId,
            otp,
            fallbackScope: ['abha-address-login', 'mobile-verify'],
            successMessage: 'ABHA Address verified and linked',
            verifyFn: async ({ otp: otpStr, scopeUsed, claimed }) => {
                const resp = await client.verifyPhrLogin({ txnId: String(txnId).trim(), otp: otpStr, scope: scopeUsed });
                let profile = resp && resp.profile;
                const xToken = resp && resp.tokens && (resp.tokens.xToken || resp.tokens.token);
                if ((!profile || (!profile.ABHANumber && !profile.healthIdNumber) || (!profile.name || (!profile.yearOfBirth && !profile.dob) || !profile.gender)) && xToken) {
                    const full = await client.getPhrProfile({ xToken }).catch((e) => {
                        if (e && (e.isOutboundBlocked || e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw e;
                        return null;
                    });
                    if (full && full.profile) profile = { ...(profile || {}), ...full.profile };
                    if ((!profile || !profile.name || (!profile.yearOfBirth && !profile.dob) || !profile.gender) && typeof client.getProfileAccount === 'function') {
                        const accFull = await client.getProfileAccount({ xToken }).catch((e) => {
                            if (e && (e.isOutboundBlocked || e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw e;
                            return null;
                        });
                        if (accFull && accFull.profile) profile = { ...(profile || {}), ...accFull.profile };
                    }
                }
                if (!profile && claimed.meta && claimed.meta.abhaAddress) {
                    profile = { preferredAbhaAddress: claimed.meta.abhaAddress };
                }
                return { profile, tokens: (resp && resp.tokens) || null };
            },
        });
    }

    // ── B4 Find / Recover ABHA by Mobile ─────────────────────────────────────
    async searchMobileAccounts(hospitalId, patientId, { mobile }) {
        if (!client.isConfigured()) return notConfigured();
        if (patientId) {
            await this._resolvePatientForTenant(hospitalId, patientId);
        } else {
            await this._resolveHospitalOnly(hospitalId);
        }
        const cleanMobile = this._assertValidMobileInput(mobile);

        const res = await client.searchAbhaByMobile({ mobile: cleanMobile });
        const rawList = Array.isArray(res.accounts) ? res.accounts : [];
        const maskedAccounts = rawList.map((acc, idx) => ({
            index: acc.index !== undefined && acc.index !== null ? acc.index : (idx + 1),
            name: acc.name || 'ABHA Holder',
            maskedAbhaNumber: this.maskAbhaNumber(acc.healthIdNumber || acc.ABHANumber || ''),
            maskedAbhaAddress: this.maskAbhaAddress((acc.phrAddress && acc.phrAddress[0]) || acc.preferredAbhaAddress || ''),
            status: acc.status || 'ACTIVE',
            kycVerified: Boolean(acc.kycVerified),
        }));

        return {
            success: true,
            configured: true,
            found: maskedAccounts.length > 0,
            txnId: res.txnId,
            accounts: maskedAccounts,
        };
    }

    async startFindMobileOtp(hospitalId, patientId, userId, { txnId, index }) {
        if (!txnId) throw httpError(400, 'Search txnId is required');
        if (index === undefined || index === null || String(index).trim() === '') {
            throw httpError(400, 'Selected ABHA account index is required');
        }
        const requestScope = ['abha-login', 'search-abha', 'mobile-verify'];
        const verifyScope = ['abha-login', 'mobile-verify'];
        return this._initiatePatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'SEARCH_MOBILE',
            meta: { index: String(index).trim(), scope: requestScope, verifyScope },
            requestFn: () => client.requestLoginOtp({
                loginHint: 'index',
                loginId: String(index).trim(),
                otpSystem: 'abdm',
                scope: requestScope,
                txnId: String(txnId).trim(),
            }),
        });
    }

    async resendFindMobileOtp(hospitalId, patientId, userId, { txnId, index }) {
        return this._resendPatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'SEARCH_MOBILE',
            txnId,
            resendFn: ({ tracked }) => {
                const rawScope = tracked.meta && tracked.meta.scope;
                const isLegacyOrder = Array.isArray(rawScope) && rawScope.join(',') === 'abha-login,mobile-verify,search-abha';
                const scope = (!rawScope || isLegacyOrder) ? ['abha-login', 'search-abha', 'mobile-verify'] : rawScope;
                const resolvedIndex = (index !== undefined && index !== null && String(index).trim() !== '')
                    ? String(index).trim()
                    : ((tracked.meta && tracked.meta.index !== undefined && tracked.meta.index !== null) ? String(tracked.meta.index).trim() : '1');
                return client.requestLoginOtp({
                    loginHint: 'index',
                    loginId: resolvedIndex,
                    otpSystem: 'abdm',
                    scope,
                    txnId: String(txnId).trim(),
                });
            },
        });
    }

    async verifyFindMobileOtp(hospitalId, patientId, userId, { txnId, otp }) {
        return this._verifyPatientLoginAndPersist({
            hospitalId,
            patientId,
            userId,
            flow: 'SEARCH_MOBILE',
            txnId,
            otp,
            fallbackScope: ['abha-login', 'mobile-verify'],
            successMessage: 'Recovered ABHA verified and linked',
            verifyFn: async ({ claimed, otp: otpStr }) => {
                const verifyScope = (claimed && claimed.meta && Array.isArray(claimed.meta.verifyScope) && claimed.meta.verifyScope.length)
                    ? claimed.meta.verifyScope
                    : ['abha-login', 'mobile-verify'];
                const resp = await client.verifyLogin({ txnId: String(txnId).trim(), otp: otpStr, scope: verifyScope });
                const profile = (resp && resp.profile) || (resp && Array.isArray(resp.accounts) && resp.accounts[0]) || null;
                return { profile, tokens: (resp && resp.tokens) || null };
            },
        });
    }

    // ── B5 Login via Aadhaar Number (Check existing ABHA / ABDM-1114 fallback) ─
    async startAadhaarLogin(hospitalId, patientId, userId, { aadhaarNumber, consentAgreementId = null, reverify = false }) {
        const aadhaar = this._assertValidAadhaarInput(aadhaarNumber);

        const scope = ['abha-login', 'aadhaar-verify'];
        return this._initiatePatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'LOGIN_AADHAAR',
            allowAlreadyVerified: Boolean(reverify),
            consentAgreementId,
            meta: { scope, reverify: Boolean(reverify) },
            notFoundFallback: true,
            requestFn: () => client.requestLoginOtp({
                loginHint: 'aadhaar',
                loginId: aadhaar,
                otpSystem: 'aadhaar',
                scope,
            }),
        });
    }

    async resendAadhaarLoginOtp(hospitalId, patientId, userId, { txnId, aadhaarNumber, reverify = false }) {
        const aadhaar = this._assertValidAadhaarInput(aadhaarNumber);

        return this._resendPatientOtpFlow({
            hospitalId,
            patientId,
            userId,
            flow: 'LOGIN_AADHAAR',
            txnId,
            allowAlreadyVerified: Boolean(reverify),
            resendFn: ({ tracked }) => client.requestLoginOtp({
                loginHint: 'aadhaar',
                loginId: aadhaar,
                otpSystem: 'aadhaar',
                scope: (tracked.meta && tracked.meta.scope) || ['abha-login', 'aadhaar-verify'],
                txnId: String(txnId).trim(),
            }),
        });
    }

    async verifyAadhaarLogin(hospitalId, patientId, userId, { txnId, otp }) {
        try {
            return await this._verifyPatientLoginAndPersist({
                hospitalId,
                patientId,
                userId,
                flow: 'LOGIN_AADHAAR',
                txnId,
                otp,
                fallbackScope: ['abha-login', 'aadhaar-verify'],
                successMessage: 'Existing ABHA verified and linked via Aadhaar',
                verifyFn: ({ otp: otpStr, scopeUsed }) => client.verifyLogin({
                    txnId: String(txnId).trim(),
                    otp: otpStr,
                    scope: scopeUsed,
                }),
            });
        } catch (err) {
            if (this._isAbhaNotFoundError(err)) {
                return {
                    success: true,
                    accountExists: false,
                    code: err.abdmCode || 'ABDM-1114',
                    message: 'No existing ABHA account found for this Aadhaar. Proceed to Create ABHA.',
                };
            }
            throw err;
        }
    }

    // ── B6 Tenant Patient Lookup by ABHA & Safe Unlink ───────────────────────
    async lookupPatientByAbha(hospitalId, { abhaNumber = '', abhaAddress = '' } = {}) {
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanDigits = String(abhaNumber || '').replace(/\D/g, '');
        const cleanAddr = String(abhaAddress || '').trim().toLowerCase();
        if (cleanDigits && cleanDigits.length !== 14) {
            throw httpError(400, 'ABHA Number must contain 14 digits');
        }
        if (!cleanDigits && !cleanAddr) {
            throw httpError(400, 'Provide abhaNumber or abhaAddress to look up patient');
        }

        const formattedAbha = cleanDigits
            ? `${cleanDigits.slice(0, 2)}-${cleanDigits.slice(2, 6)}-${cleanDigits.slice(6, 10)}-${cleanDigits.slice(10)}`
            : null;
        const orFilters = [];
        if (formattedAbha) orFilters.push({ 'abdm.abhaNumber': formattedAbha });
        if (cleanAddr) orFilters.push({ 'abdm.abhaAddress': cleanAddr });

        let matched = null;
        let patientType = 'hospital';

        if (hospital.clinicType === 'clinic') {
            patientType = 'clinic';
            matched = await ClinicPatient.findOne({ clinicId: hospital._id, isActive: { $ne: false }, $or: orFilters })
                .select('_id name patientUid phone gender age abdm')
                .lean();
        }
        if (!matched) {
            const candidate = await User.findOne({ hospitalId: hospital._id, $or: orFilters })
                .select('_id name patientId phone mobile gender age role abdm')
                .lean();
            if (candidate && await this._isHospitalUserPatientRecord(candidate)) {
                matched = candidate;
                patientType = hospital.clinicType === 'clinic' ? 'hospital_legacy' : 'hospital';
            }
        }

        if (!matched) {
            return { success: true, found: false, patient: null };
        }

        const a = matched.abdm || {};
        return {
            success: true,
            found: true,
            patient: {
                _id: matched._id,
                patientType,
                name: matched.name,
                mrn: matched.patientUid || matched.patientId || 'N/A',
                gender: matched.gender || a.abhaGender || null,
                age: matched.age || null,
                maskedPhone: this.maskMobile(matched.phone || matched.mobile),
                abdm: {
                    status: a.status || (a.isVerified ? 'Verified' : 'Not Linked'),
                    isVerified: Boolean(a.isVerified),
                    maskedAbhaNumber: a.abhaNumber ? this.maskAbhaNumber(a.abhaNumber) : null,
                    maskedAbhaAddress: a.abhaAddress ? this.maskAbhaAddress(a.abhaAddress) : null,
                    abhaName: a.abhaName || null,
                    verifiedAt: a.verifiedAt || null,
                },
            },
        };
    }

    async unlinkAbha(hospitalId, patientId, userId, { reason = 'Unlinked by authorized request', actorRole = '', ipAddress = '', userAgent = '' } = {}) {
        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, patientId);
        const prevAbhaAddress = patient && patient.abdm && patient.abdm.abhaAddress
            ? String(patient.abdm.abhaAddress).trim().toLowerCase()
            : '';
        const resetAbdm = {
            abhaNumber: null,
            abhaAddress: null,
            abhaName: null,
            abhaGender: null,
            abhaYearOfBirth: null,
            kycVerified: false,
            isVerified: false,
            verifiedAt: null,
            linkedAt: null,
            status: 'Not Linked',
        };

        const previousAbdm = this._clonePatientAbdmSnapshot(patient);
        patient.abdm = resetAbdm;
        await patient.save();
        try {
            await this._syncTenantUserAbdm(patient, patientModel, resetAbdm);
        } catch (syncErr) {
            patient.abdm = previousAbdm;
            await patient.save().catch(() => {});
            throw syncErr;
        }

        const canRunWrite = (Model, opName) => Boolean(
            Model &&
            typeof Model[opName] === 'function' &&
            ((Model.db && Model.db.readyState === 1) || Object.prototype.hasOwnProperty.call(Model, opName))
        );

        if (AbdmTxn.db && AbdmTxn.db.readyState === 1) {
            await AbdmTxn.updateMany(
                { hospitalId: tenantId, patientId: patient._id },
                { $set: { encryptedXToken: null, encryptedRToken: null, encryptedTToken: null } }
            ).catch(() => {});
        }
        if (canRunWrite(AbdmPatientTokenVault, 'deleteMany')) {
            await AbdmPatientTokenVault.deleteMany({ hospitalId: tenantId, patientId: patient._id }).catch(() => {});
        }

        // Cascade ABHA unlink cleanly to both legacy M1 and M2 HIP linking/care-context/discovery records
        const now = new Date();
        const m2Or = [{ patientId: patient._id, patientModel }];
        if (prevAbhaAddress) m2Or.push({ abhaAddress: prevAbhaAddress });

        if (canRunWrite(AbdmLinkToken, 'deleteMany')) {
            await AbdmLinkToken.deleteMany({ hospitalId: tenantId, patientId: patient._id }).catch(() => {});
        }
        if (canRunWrite(AbdmCareContext, 'updateMany')) {
            await AbdmCareContext.updateMany(
                { hospitalId: tenantId, patientId: patient._id },
                { $set: { status: 'CREATED', linkedAt: null, abhaAddress: null } }
            ).catch(() => {});
        }
        if (canRunWrite(HipLinkToken, 'updateMany')) {
            await HipLinkToken.updateMany(
                { hospitalId: tenantId, $or: m2Or, status: { $ne: 'REVOKED' } },
                {
                    $set: {
                        status: 'REVOKED',
                        revokedAt: now,
                        tokenEncrypted: null,
                        tokenHash: null,
                        error: { code: 'ABHA_UNLINKED', message: 'ABHA unlinked from patient record' },
                    },
                }
            ).catch((err) => console.warn('[ABHA] M2 HipLinkToken cascade warning on unlink:', err.message));
        }
        if (canRunWrite(HipCareContext, 'updateMany')) {
            await HipCareContext.updateMany(
                { hospitalId: tenantId, $or: m2Or },
                { $set: { linkStatus: 'CREATED', linkedAt: null, abhaAddress: null, linkMethod: null, linkTokenId: null } }
            ).catch((err) => console.warn('[ABHA] M2 HipCareContext cascade warning on unlink:', err.message));
        }
        if (canRunWrite(HipDiscoverySession, 'updateMany')) {
            await HipDiscoverySession.updateMany(
                { hospitalId: tenantId, $or: m2Or, status: { $in: ['DISCOVERED', 'INIT_SENT', 'LOCKED'] } },
                { $set: { status: 'EXPIRED', otpHash: null, otpSalt: null } }
            ).catch((err) => console.warn('[ABHA] M2 HipDiscoverySession cascade warning on unlink:', err.message));
        }
        if (prevAbhaAddress && canRunWrite(HipConsentArtefact, 'updateMany')) {
            await HipConsentArtefact.updateMany(
                { hospitalId: tenantId, patientAbhaAddress: prevAbhaAddress, status: 'GRANTED' },
                { $set: { status: 'REVOKED', revokedAt: now } }
            ).catch((err) => console.warn('[ABHA] M2 HipConsentArtefact cascade warning on unlink:', err.message));
        }

        if (AbdmConsentAgreement.db && AbdmConsentAgreement.db.readyState === 1) {
            try {
                const latestConsent = await AbdmConsentAgreement.findOne({
                    hospitalId: tenantId,
                    patientId: patient._id,
                    status: 'GRANTED',
                }).sort({ createdAt: -1 }).lean();
                if (latestConsent) {
                    const alreadyWithdrawn = await AbdmConsentAgreement.exists({
                        hospitalId: tenantId,
                        parentConsentId: latestConsent._id,
                        status: 'WITHDRAWN',
                    });
                    if (!alreadyWithdrawn) {
                        await AbdmConsentAgreement.recordWithdrawal({
                            hospitalId: tenantId,
                            parentConsentId: latestConsent._id,
                            withdrawnBy: userId || null,
                            reason: String(reason || 'ABHA unlinked').slice(0, 500),
                            audit: { actorRole, ipAddress, userAgent },
                        });
                    }
                }
            } catch (auditErr) {
                console.warn('[ABHA] Consent withdrawal audit skipped on unlink:', auditErr.message);
            }
        }

        console.log('[ABHA] Unlinked ABHA for patientId=%s tenant=%s', String(patient._id), String(tenantId));
        return {
            success: true,
            message: 'ABHA unlinked from patient record cleanly',
            abdm: {
                status: 'Not Linked',
                isVerified: false,
                verifiedAt: null,
                linkedAt: null,
                maskedAbhaNumber: null,
                maskedAbhaAddress: null,
            },
        };
    }

    // ── Phase 4: Identity Verification, Manual Review, Audit & Pre-Registration ─
    async _assertIdentityAndMaybeRecordReview({
        patient,
        patientModel,
        tenantId,
        profile,
        isEnrolmentNew = false,
        flow = 'LOGIN',
        txnId = null,
        sessionId = null,
        userId = null,
    }) {
        const idRes = identityService.verifyIdentityMatch({
            patient,
            abdmProfile: profile,
            isEnrolmentNew,
        });
        if (idRes.allowAutoLink) {
            return { allowed: true, identityResult: idRes };
        }

        const f = idRes.abdmFields || {};
        let reviewId = null;
        if (AbdmReviewAudit.db && AbdmReviewAudit.db.readyState === 1) {
            try {
                const auditDoc = await AbdmReviewAudit.create({
                    hospitalId: tenantId,
                    clinicType: patientModel === 'ClinicPatient' ? 'clinic' : 'hospital',
                    patientId: patient._id || null,
                    patientModel: patientModel || 'User',
                    txnId: txnId || null,
                    sessionId: sessionId || null,
                    flow,
                    maskedAbhaNumber: identityService.maskAbhaNumber(f.abhaNumber || ''),
                    maskedAbhaAddress: identityService.maskAbhaAddress(f.abhaAddress || ''),
                    candidateAbhaHash: identityService.hashAbhaIdentity(f.abhaNumber, f.abhaAddress),
                    decision: idRes.decision,
                    reasons: idRes.reasons || [],
                    fieldComparisons: idRes.fieldComparisons,
                    patientSnapshot: idRes.patientSnapshot,
                    abdmSnapshot: idRes.abdmSnapshot,
                    pendingCandidateAbha: {
                        abhaNumber: f.abhaNumber || null,
                        abhaAddress: f.abhaAddress || null,
                        abhaName: f.name || null,
                        abhaGender: f.gender || null,
                        abhaYearOfBirth: f.yob || null,
                        fullDob: f.isoDob || null,
                        kycVerified: Boolean(f.kycVerified),
                    },
                    reviewStatus: 'PENDING_REVIEW',
                    createdBy: userId || null,
                });
                reviewId = auditDoc._id;
            } catch (auditErr) {
                console.warn('[ABHA] Review audit write warning:', auditErr.message);
            }
        }

        const msg = idRes.reasons && idRes.reasons.length
            ? `Identity verification blocked ABHA linking (${idRes.decision}): ${idRes.reasons.join('; ')}`
            : `Identity verification requires manual review (${idRes.decision}) before linking ABHA.`;
        const err = httpError(409, msg);
        err.code = idRes.decision === 'MISMATCH' ? 'ABHA_IDENTITY_MISMATCH' : 'ABHA_MANUAL_REVIEW_REQUIRED';
        err.decision = idRes.decision;
        err.reasons = idRes.reasons || [];
        err.reviewId = reviewId;
        err.comparison = {
            patientSnapshot: idRes.patientSnapshot,
            abdmSnapshot: idRes.abdmSnapshot,
            fieldComparisons: idRes.fieldComparisons,
        };
        throw err;
    }

    async auditExistingMappings(hospitalId = null) {
        if (hospitalId) await this._resolveHospitalOnly(hospitalId);
        return identityService.auditExistingMappings({ hospitalId });
    }

    async listManualReviews(hospitalId, { status = 'PENDING_REVIEW' } = {}) {
        await this._resolveHospitalOnly(hospitalId);
        const query = { hospitalId };
        if (status && status !== 'ALL') {
            query.reviewStatus = String(status).toUpperCase();
        }
        const reviews = await AbdmReviewAudit.find(query)
            .sort({ createdAt: -1 })
            .limit(100)
            .populate('patientId', '_id name phone patientId mrn patientUid gender dob age abdm.status abdm.isVerified')
            .populate('reviewedBy', '_id name role');
        return {
            success: true,
            reviews: reviews.map((r) => r.toJSON()),
        };
    }

    async resolveManualReview(hospitalId, reviewId, reviewerUserId, { decision, reason, actorRole = '' }) {
        await this._resolveHospitalOnly(hospitalId);
        const cleanDecision = String(decision || '').toUpperCase();
        if (!['APPROVED', 'REJECTED'].includes(cleanDecision)) {
            throw httpError(400, 'decision must be APPROVED or REJECTED');
        }
        const cleanReason = String(reason || '').trim();
        if (cleanReason.length < 5) {
            throw httpError(400, 'A documented review reason (minimum 5 characters) is required');
        }
        const roleLower = String(actorRole || '').toLowerCase();
        if (roleLower === 'patient') {
            throw httpError(403, 'Patients cannot self-approve manual identity verification overrides');
        }

        const review = await AbdmReviewAudit.findOne({ _id: reviewId, hospitalId, reviewStatus: 'PENDING_REVIEW' });
        if (!review) {
            throw httpError(404, 'Pending identity review record not found or already resolved');
        }

        if (cleanDecision === 'REJECTED') {
            const rejected = await AbdmReviewAudit.findOneAndUpdate(
                { _id: review._id, hospitalId, reviewStatus: 'PENDING_REVIEW' },
                {
                    $set: {
                        reviewStatus: 'REJECTED_LINK',
                        reviewedBy: reviewerUserId || null,
                        reviewerRole: String(actorRole || ''),
                        reviewedAt: new Date(),
                        reviewDecision: 'REJECTED',
                        reviewReason: cleanReason.slice(0, 500),
                    },
                },
                { new: true }
            );
            if (!rejected) throw httpError(409, 'Review was already processed by another staff member');
            return { success: true, message: 'ABHA link request rejected and logged', review: rejected.toJSON() };
        }

        if (!review.patientId) {
            throw httpError(400, 'Cannot approve linking without a saved patient record');
        }

        // Manual review must NOT bypass mandatory ABDM authentication or active consent
        if (AbdmConsentAgreement.db && AbdmConsentAgreement.db.readyState === 1) {
            const hasConsent = await AbdmConsentAgreement.hasActiveGrantedConsent({
                hospitalId,
                patientId: review.patientId,
                purpose: 'ABHA_VERIFICATION',
            }) || await AbdmConsentAgreement.hasActiveGrantedConsent({
                hospitalId,
                patientId: review.patientId,
                purpose: 'ABHA_CREATION_AADHAAR_OTP',
            }) || (review.sessionId && await AbdmConsentAgreement.exists({
                hospitalId,
                sessionId: review.sessionId,
                status: 'GRANTED',
            }));
            if (!hasConsent) {
                throw httpError(409, 'Active ABDM Consent v1.4 agreement is required before approving manual ABHA link.');
            }
        }

        const cand = review.pendingCandidateAbha || {};
        if (!cand.abhaNumber && !cand.abhaAddress) {
            throw httpError(400, 'No verified ABHA credentials retained on this review item; run a fresh ABDM OTP verification.');
        }

        const { patient, patientModel, tenantId } = await this._resolvePatientForTenant(hospitalId, review.patientId);
        const claimedLock = await AbdmReviewAudit.findOneAndUpdate(
            { _id: review._id, hospitalId, reviewStatus: 'PENDING_REVIEW' },
            {
                $set: {
                    reviewStatus: 'PROCESSING',
                    processingStartedAt: new Date(),
                    reviewedBy: reviewerUserId || null,
                    reviewerRole: String(actorRole || ''),
                },
            },
            { new: true }
        );
        if (!claimedLock) throw httpError(409, 'Review was already processed by another staff member');

        const approvalAt = new Date();
        const previousAbdm = this._clonePatientAbdmSnapshot(patient);
        let abha;
        try {
            abha = await this.persist(
                patient,
                {
                    ABHANumber: cand.abhaNumber,
                    preferredAbhaAddress: cand.abhaAddress,
                    name: cand.abhaName,
                    gender: cand.abhaGender,
                    yearOfBirth: cand.abhaYearOfBirth,
                    fullDob: cand.fullDob,
                    kycVerified: cand.kycVerified,
                },
                {
                    patientModel,
                    tenantId,
                    flow: review.flow || 'MANUAL_REVIEW',
                    txnId: review.txnId,
                    userId: reviewerUserId,
                    skipIdentityCheck: true,
                    manualReviewId: review._id,
                    reviewedBy: reviewerUserId,
                    reviewedAt: approvalAt,
                    matchReasons: [...(review.reasons || []), `Manual Review Approved: ${cleanReason}`],
                }
            );
        } catch (persistErr) {
            await AbdmReviewAudit.updateOne(
                { _id: review._id, hospitalId, reviewStatus: { $in: ['PROCESSING', 'PENDING_REVIEW'] } },
                {
                    $set: {
                        reviewStatus: 'PENDING_REVIEW',
                        processingStartedAt: null,
                        reviewedBy: null,
                        reviewerRole: '',
                        reviewedAt: null,
                        reviewDecision: null,
                        reviewReason: '',
                    },
                }
            ).catch(() => {});
            throw persistErr;
        }

        let approvedReview;
        try {
            approvedReview = await AbdmReviewAudit.findOneAndUpdate(
                { _id: review._id, hospitalId, reviewStatus: 'PROCESSING' },
                {
                    $set: {
                        reviewStatus: 'APPROVED_LINK',
                        processingStartedAt: null,
                        reviewedBy: reviewerUserId || null,
                        reviewerRole: String(actorRole || ''),
                        reviewedAt: approvalAt,
                        reviewDecision: 'APPROVED',
                        reviewReason: cleanReason.slice(0, 500),
                    },
                },
                { new: true }
            );
            if (!approvedReview) {
                throw httpError(409, 'Review status changed unexpectedly while finalizing approval');
            }
        } catch (finalErr) {
            patient.abdm = previousAbdm;
            await patient.save().catch(() => {});
            if (previousAbdm !== undefined) {
                await this._syncTenantUserAbdm(patient, patientModel, previousAbdm).catch(() => {});
            }
            await AbdmReviewAudit.updateOne(
                { _id: review._id, hospitalId, reviewStatus: { $in: ['PROCESSING', 'PENDING_REVIEW'] } },
                {
                    $set: {
                        reviewStatus: 'PENDING_REVIEW',
                        processingStartedAt: null,
                        reviewedBy: null,
                        reviewerRole: '',
                        reviewedAt: null,
                        reviewDecision: null,
                        reviewReason: '',
                    },
                }
            ).catch(() => {});
            throw finalErr;
        }

        return {
            success: true,
            message: 'Manual review approved and ABHA safely linked to patient',
            review: typeof approvedReview.toJSON === 'function' ? approvedReview.toJSON() : approvedReview,
            abha,
        };
    }

    _resolvePreRegFlow(mode) {
        const m = String(mode || '').toLowerCase().trim();
        if (m === 'create') return 'ENROL';
        if (m === 'link') return 'LOGIN';
        if (m === 'address') return 'LOGIN_PHR';
        if (m === 'aadhaar_login') return 'LOGIN_AADHAAR';
        if (m === 'find_mobile') return 'SEARCH_MOBILE';
        throw httpError(400, `Unsupported pre-registration ABHA mode: ${mode}`);
    }

    async initiatePreRegAbha(hospitalId, userId, payload = {}) {
        if (!client.isConfigured()) return notConfigured();
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanSessionId = String(payload.sessionId || '').trim();
        if (!cleanSessionId || cleanSessionId.length < 8) {
            throw httpError(400, 'Valid registration sessionId is required');
        }
        const flow = this._resolvePreRegFlow(payload.mode);
        let validatedAadhaar = null;
        if (flow === 'ENROL' || flow === 'LOGIN_AADHAAR') {
            validatedAadhaar = this._assertValidAadhaarInput(payload.aadhaarNumber);
        } else if (flow === 'LOGIN') {
            const digits = String(payload.abhaIdentifier || '').replace(/\D/g, '');
            if (digits.length !== 14) throw httpError(400, 'Enter the 14-digit ABHA number');
        } else if (flow === 'LOGIN_PHR') {
            const cleanAddr = String(payload.abhaAddress || '').trim().toLowerCase();
            if (!cleanAddr || !cleanAddr.includes('@')) throw httpError(400, 'Valid ABHA Address is required');
        } else if (flow === 'SEARCH_MOBILE') {
            if (!payload.txnId || payload.index === undefined || payload.index === null) {
                throw httpError(400, 'Search txnId and selected account index are required');
            }
        }

        const expectedConsentPurpose = flow === 'ENROL' ? 'ABHA_CREATION_AADHAAR_OTP' : 'ABHA_VERIFICATION';
        await this._assertConsentAuthorized({
            hospitalId: hospital._id,
            sessionId: cleanSessionId,
            consentAgreementId: payload.consentRecordId || null,
            expectedPurpose: expectedConsentPurpose,
        });

        const latestTxn = await this._assertCanSendOtp({ hospitalId: hospital._id, sessionId: cleanSessionId, flow });
        const reservation = await this._acquireOtpSendSlot({
            hospitalId: hospital._id,
            flow,
            sessionId: cleanSessionId,
            syncTxnLastSentAt: (latestTxn && latestTxn.status !== 'VERIFIED' && latestTxn.status !== 'CONSUMED')
                ? latestTxn.lastOtpSentAt
                : null,
        });

        let r;
        let meta = { mode: payload.mode, preReg: true };
        try {
            if (flow === 'ENROL') {
                r = await client.requestEnrolOtp({ aadhaar: validatedAadhaar });
                meta.isEnrolmentNew = true;
            } else if (flow === 'LOGIN') {
                const digits = String(payload.abhaIdentifier || '').replace(/\D/g, '');
                const abhaNumber = `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`;
                const viaAadhaar = String(payload.authMethod || 'AADHAAR_OTP').toUpperCase() !== 'MOBILE_OTP';
                meta.scope = viaAadhaar ? ['abha-login', 'aadhaar-verify'] : ['abha-login', 'mobile-verify'];
                r = await client.requestLoginOtp({ loginHint: 'abha-number', loginId: abhaNumber, otpSystem: viaAadhaar ? 'aadhaar' : 'abdm', scope: meta.scope });
            } else if (flow === 'LOGIN_PHR') {
                const cleanAddr = String(payload.abhaAddress || '').trim().toLowerCase();
                const viaAadhaar = String(payload.authMethod || 'MOBILE_OTP').toUpperCase() === 'AADHAAR_OTP';
                meta.scope = viaAadhaar ? ['abha-address-login', 'aadhaar-verify'] : ['abha-address-login', 'mobile-verify'];
                meta.abhaAddress = cleanAddr;
                r = await client.requestPhrLoginOtp({ abhaAddress: cleanAddr, otpSystem: viaAadhaar ? 'aadhaar' : 'abdm', scope: meta.scope });
            } else if (flow === 'LOGIN_AADHAAR') {
                meta.scope = ['abha-login', 'aadhaar-verify'];
                r = await client.requestLoginOtp({ loginHint: 'aadhaar', loginId: validatedAadhaar, otpSystem: 'aadhaar', scope: meta.scope });
            } else if (flow === 'SEARCH_MOBILE') {
                meta.scope = ['abha-login', 'search-abha', 'mobile-verify'];
                meta.verifyScope = ['abha-login', 'mobile-verify'];
                meta.index = String(payload.index).trim();
                r = await client.requestLoginOtp({
                    loginHint: 'index',
                    loginId: meta.index,
                    otpSystem: 'abdm',
                    scope: meta.scope,
                    txnId: String(payload.txnId).trim(),
                });
            }
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            if (flow === 'LOGIN_AADHAAR' && this._isAbhaNotFoundError(err)) {
                return {
                    success: true,
                    configured: true,
                    accountExists: false,
                    code: err.abdmCode || 'ABDM-1114',
                    message: 'No existing ABHA account found for the entered Aadhaar. Proceed to Create ABHA.',
                };
            }
            throw err;
        }

        try {
            await this.bindTxn({
                txnId: r.txnId,
                flow,
                hospitalId: hospital._id,
                patientId: null,
                patientModel: hospital.clinicType === 'clinic' ? 'ClinicPatient' : 'User',
                clinicType: hospital.clinicType || 'hospital',
                sessionId: cleanSessionId,
                consentAgreementId: payload.consentRecordId || null,
                userId,
                meta,
                resendCount: reservation.newResendCount,
            });
            await this._finalizeOtpSendSlot(reservation, r.txnId);
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }

        return {
            success: true,
            configured: true,
            accountExists: true,
            sessionId: cleanSessionId,
            txnId: r.txnId,
            message: r.message || 'OTP sent by ABDM',
        };
    }

    async resendPreRegAbha(hospitalId, userId, payload = {}) {
        if (!client.isConfigured()) return notConfigured();
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanSessionId = String(payload.sessionId || '').trim();
        if (!cleanSessionId || !payload.txnId) throw httpError(400, 'sessionId and txnId are required');

        const flow = this._resolvePreRegFlow(payload.mode);
        const tracked = await this.assertAndTrackResend({
            hospitalId: hospital._id,
            txnId: payload.txnId,
            flow,
            userId,
        });
        if (tracked.sessionId && tracked.sessionId !== cleanSessionId) {
            await this._rollbackFailedResend(tracked);
            throw httpError(403, 'Session mismatch for pre-registration resend');
        }

        let r;
        try {
            if (flow === 'ENROL') {
                const aadhaar = this._assertValidAadhaarInput(payload.aadhaarNumber);
                r = await client.requestEnrolOtp({ aadhaar, txnId: String(payload.txnId).trim() });
            } else if (flow === 'LOGIN') {
                const digits = String(payload.abhaIdentifier || '').replace(/\D/g, '');
                if (digits.length !== 14) throw httpError(400, '14-digit ABHA number required');
                const abhaNumber = `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}`;
                const viaAadhaar = String(payload.authMethod || 'AADHAAR_OTP').toUpperCase() !== 'MOBILE_OTP';
                const scope = (tracked.meta && tracked.meta.scope) || (viaAadhaar ? ['abha-login', 'aadhaar-verify'] : ['abha-login', 'mobile-verify']);
                r = await client.requestLoginOtp({ loginHint: 'abha-number', loginId: abhaNumber, otpSystem: viaAadhaar ? 'aadhaar' : 'abdm', scope, txnId: String(payload.txnId).trim() });
            } else if (flow === 'LOGIN_PHR') {
                const cleanAddr = String(payload.abhaAddress || '').trim().toLowerCase();
                if (!cleanAddr || !cleanAddr.includes('@')) throw httpError(400, 'Valid ABHA Address required');
                const viaAadhaar = String(payload.authMethod || 'MOBILE_OTP').toUpperCase() === 'AADHAAR_OTP';
                const scope = (tracked.meta && tracked.meta.scope) || (viaAadhaar ? ['abha-address-login', 'aadhaar-verify'] : ['abha-address-login', 'mobile-verify']);
                r = await client.requestPhrLoginOtp({ abhaAddress: cleanAddr, otpSystem: viaAadhaar ? 'aadhaar' : 'abdm', scope, txnId: String(payload.txnId).trim() });
            } else if (flow === 'LOGIN_AADHAAR') {
                const aadhaar = this._assertValidAadhaarInput(payload.aadhaarNumber);
                r = await client.requestLoginOtp({ loginHint: 'aadhaar', loginId: aadhaar, otpSystem: 'aadhaar', scope: ['abha-login', 'aadhaar-verify'], txnId: String(payload.txnId).trim() });
            } else if (flow === 'SEARCH_MOBILE') {
                const idx = (payload.index !== undefined && payload.index !== null && String(payload.index).trim() !== '')
                    ? String(payload.index).trim()
                    : ((tracked.meta && tracked.meta.index !== undefined && tracked.meta.index !== null) ? String(tracked.meta.index).trim() : '1');
                r = await client.requestLoginOtp({ loginHint: 'index', loginId: idx, otpSystem: 'abdm', scope: ['abha-login', 'search-abha', 'mobile-verify'], txnId: String(payload.txnId).trim() });
            }
        } catch (err) {
            await this._rollbackFailedResend(tracked);
            throw err;
        }

        return {
            success: true,
            configured: true,
            txnId: (r && r.txnId) || String(payload.txnId).trim(),
            resendCount: tracked.resendCount,
            maxResends: tracked.maxResends,
            message: (r && r.message) || 'OTP resent by ABDM',
        };
    }

    async verifyPreRegAbha(hospitalId, userId, payload = {}) {
        if (!client.isConfigured()) return notConfigured();
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanSessionId = String(payload.sessionId || '').trim();
        if (!cleanSessionId || !payload.txnId || !payload.otp) {
            throw httpError(400, 'sessionId, txnId, and otp are required');
        }
        const flow = this._resolvePreRegFlow(payload.mode);
        this._assertEncryptionConfigBeforeVerify({ requireTokenArchival: false });

        const claimed = await this.claimTxnForVerify({
            txnId: payload.txnId,
            flow,
            hospitalId: hospital._id,
            patientId: null,
            sessionId: cleanSessionId,
            userId,
        });

        const otpStr = String(payload.otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }

        const scopeUsed = (claimed.meta && claimed.meta.verifyScope)
            || (flow === 'SEARCH_MOBILE' ? ['abha-login', 'mobile-verify'] : null)
            || (claimed.meta && claimed.meta.scope)
            || (flow === 'ENROL' ? ['abha-enrol'] : ['abha-login', 'aadhaar-verify']);
        let profile = null;
        let tokens = null;
        let isNewEnrol = flow === 'ENROL';
        try {
            if (flow === 'ENROL') {
                const mob = String(payload.mobile || '').replace(/\D/g, '').slice(-10);
                if (mob.length !== 10) throw httpError(400, 'Valid 10-digit mobile number required for ABHA creation');
                const resp = await client.enrolByAadhaar({ txnId: payload.txnId, otp: otpStr, mobile: mob });
                profile = resp && resp.profile;
                tokens = (resp && resp.tokens) || null;
            } else if (flow === 'LOGIN_PHR') {
                const resp = await client.verifyPhrLogin({ txnId: String(payload.txnId).trim(), otp: otpStr, scope: scopeUsed });
                profile = resp && resp.profile;
                tokens = (resp && resp.tokens) || null;
                const xTok = tokens && (tokens.xToken || tokens.token);
                if (xTok && (!profile || !profile.name || (!profile.yearOfBirth && !profile.dob) || !profile.gender)) {
                    const full = await client.getPhrProfile({ xToken: xTok }).catch((e) => {
                        if (e && (e.isOutboundBlocked || e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw e;
                        return null;
                    });
                    if (full && full.profile) profile = { ...(profile || {}), ...full.profile };
                }
            } else {
                const resp = await client.verifyLogin({ txnId: String(payload.txnId).trim(), otp: otpStr, scope: scopeUsed });
                profile = (resp && resp.profile) || (resp && Array.isArray(resp.accounts) && resp.accounts[0]) || null;
                tokens = (resp && resp.tokens) || null;
            }
            const xTok = tokens && (tokens.xToken || tokens.token);
            if (xTok && (!profile || !profile.name || (!profile.yearOfBirth && !profile.dob) || !profile.gender) && typeof client.getProfileAccount === 'function') {
                const acc = await client.getProfileAccount({ xToken: xTok }).catch((e) => {
                    if (e && (e.isOutboundBlocked || e.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw e;
                    return null;
                });
                if (acc && acc.profile) profile = { ...(profile || {}), ...acc.profile };
            }
        } catch (err) {
            if (err.status === 400 && /10-digit/.test(err.message)) {
                await this._releaseFailedAttempt(claimed);
                throw err;
            }
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            if (flow === 'LOGIN_AADHAAR' && this._isAbhaNotFoundError(err)) {
                return { success: true, accountExists: false, code: err.abdmCode || 'ABDM-1114', message: 'No ABHA found for Aadhaar; proceed to Create ABHA.' };
            }
            throw err;
        }

        if (!profile) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw httpError(502, 'ABDM did not return verified ABHA details');
        }

        const f = identityService.extractAbdmProfileFields(profile);
        await this._markTxnVerified(claimed, { tokens, scope: scopeUsed });
        await AbdmTxn.updateOne(
            { _id: claimed._id },
            {
                $set: {
                    'meta.verifiedAbdmProfile': profile,
                    'meta.isEnrolmentNew': isNewEnrol,
                    'meta.preRegFinalized': false,
                },
            }
        );
        await this._clearOtpQuotaScope({ hospitalId: hospital._id, flow, sessionId: cleanSessionId, txnId: payload.txnId });

        // Check if this ABHA is already mapped in this facility
        const orClauses = [];
        if (f.abhaNumber) orClauses.push({ 'abdm.abhaNumber': f.abhaNumber });
        if (f.abhaAddress) orClauses.push({ 'abdm.abhaAddress': f.abhaAddress });
        let existingDoc = null;
        if (orClauses.length) {
            existingDoc = hospital.clinicType === 'clinic'
                ? await ClinicPatient.findOne({ clinicId: hospital._id, isActive: { $ne: false }, $or: orClauses }).select('_id name phone patientUid abdm').lean()
                : await User.findOne({ hospitalId: hospital._id, $or: orClauses }).select('_id name phone patientId mrn abdm').lean();
        }

        let identityCheck = null;
        const formD = payload.formDetails || {};
        if (formD.name && String(formD.name).trim()) {
            identityCheck = identityService.verifyIdentityMatch({
                patient: formD,
                abdmProfile: profile,
                isEnrolmentNew: isNewEnrol,
            });
        }

        const parts = f.name ? f.name.split(/\s+/) : [];
        const computedAge = f.yob ? Math.max(1, new Date().getFullYear() - f.yob) : null;

        return {
            success: true,
            accountExists: true,
            verified: true,
            sessionId: cleanSessionId,
            txnId: String(payload.txnId).trim(),
            existingPatient: existingDoc ? {
                _id: existingDoc._id,
                name: existingDoc.name,
                mrn: existingDoc.patientUid || existingDoc.patientId || existingDoc.mrn || 'N/A',
                patientType: hospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
                maskedPhone: this.maskMobile(existingDoc.phone),
            } : null,
            identityCheck: identityCheck ? {
                decision: identityCheck.decision,
                allowAutoLink: identityCheck.allowAutoLink,
                reasons: identityCheck.reasons,
                fieldComparisons: identityCheck.fieldComparisons,
            } : null,
            verifiedAbha: {
                maskedAbhaNumber: this.maskAbhaNumber(f.abhaNumber || ''),
                maskedAbhaAddress: this.maskAbhaAddress(f.abhaAddress || ''),
                preferredAbhaAddress: f.abhaAddress || null,
                abhaAddressList: f.abhaAddressList || [],
                abhaName: f.name,
                gender: f.gender === 'F' ? 'Female' : (f.gender === 'M' ? 'Male' : (f.gender === 'O' ? 'Other' : '')),
                dob: f.isoDob || '',
                yearOfBirth: f.yob,
                dayOfBirth: f.dayOfBirth || null,
                monthOfBirth: f.monthOfBirth || null,
                age: computedAge,
                maskedMobile: this.maskMobile(f.mobile),
                maskedAadhaar: f.maskedAadhaar || (f.aadhaarNumber ? `XXXX XXXX ${f.aadhaarNumber.slice(-4)}` : null),
                isAadhaarVerified: Boolean(f.aadhaarNumber),
                email: f.email || '',
                address: f.address || '',
                stateName: f.stateName || '',
                districtName: f.districtName || '',
                pincode: f.pincode || '',
                kycVerified: f.kycVerified,
                suggestedFormFill: {
                    firstName: parts[0] || '',
                    lastName: parts.slice(1).join(' ') || '',
                    fullName: f.name || '',
                    gender: f.gender === 'F' ? 'Female' : (f.gender === 'M' ? 'Male' : (f.gender === 'O' ? 'Other' : '')),
                    dob: f.isoDob || '',
                    age: computedAge ? String(computedAge) : '',
                    mobile: f.mobile || '',
                    aadhaarNumber: f.aadhaarNumber || '',
                    maskedAadhaar: f.maskedAadhaar || '',
                    isAadhaarVerified: Boolean(f.aadhaarNumber),
                    email: f.email || '',
                    address: [f.address, f.districtName, f.stateName, f.pincode].filter(Boolean).join(', '),
                    stateName: f.stateName || '',
                    districtName: f.districtName || '',
                    pincode: f.pincode || '',
                },
            },
        };
    }

    async _resolveVerifiedPreRegTxn(hospitalId, sessionId, { flow = null, txnId = null } = {}) {
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanSessionId = String(sessionId || '').trim();
        if (!cleanSessionId) throw httpError(400, 'Valid pre-registration sessionId is required');
        const q = {
            hospitalId: hospital._id,
            sessionId: cleanSessionId,
            status: 'VERIFIED',
            'meta.preRegFinalized': { $ne: true },
        };
        if (flow) q.flow = flow;
        if (txnId) q.txnId = String(txnId).trim();
        const txn = await AbdmTxn.findOne(q).sort({ verifiedAt: -1, createdAt: -1 });
        if (!txn) throw httpError(404, 'Verified pre-registration ABHA transaction not found or expired');
        return { hospital, txn, cleanSessionId };
    }

    async getPreRegAddressSuggestions(hospitalId, { sessionId, txnId = null } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const { txn } = await this._resolveVerifiedPreRegTxn(hospitalId, sessionId, { flow: 'ENROL', txnId });
        const res = await client.getEnrolAddressSuggestions({ txnId: txn.txnId });
        return {
            success: true,
            txnId: res.txnId || txn.txnId,
            abhaAddressList: res.abhaAddressList || [],
        };
    }

    async createPreRegAbhaAddress(hospitalId, { sessionId, txnId = null, abhaAddress, preferred = 1 } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const addrCheck = this.validateAbhaAddressFormat(abhaAddress);
        if (!addrCheck.valid) throw httpError(400, addrCheck.error);
        const cleanAddr = addrCheck.value;
        const { hospital, txn } = await this._resolveVerifiedPreRegTxn(hospitalId, sessionId, { flow: 'ENROL', txnId });

        let res;
        try {
            res = await client.createAbhaAddress({ txnId: txn.txnId, abhaAddress: cleanAddr, preferred });
        } catch (err) {
            const code = String((err && (err.abdmCode || err.code)) || '').toUpperCase();
            const msg = String((err && err.message) || '');
            if (code === 'ABDM-1040' || code === 'ABDM-1102' || /already\s*(exist|exists|taken|in\s*use|registered)|not\s*available/i.test(msg)) {
                throw Object.assign(new Error('ABHA address already exists.'), {
                    status: 409,
                    code: 'ABHA_ADDRESS_ALREADY_EXISTS',
                    abdmCode: err.abdmCode || code || 'ABHA_ADDRESS_ALREADY_EXISTS',
                });
            }
            throw err;
        }
        const finalAddr = String((res && res.preferredAbhaAddress) || cleanAddr).toLowerCase();
        const dup = hospital.clinicType === 'clinic'
            ? await ClinicPatient.findOne({ clinicId: hospital._id, isActive: { $ne: false }, 'abdm.abhaAddress': finalAddr }).select('_id').lean()
            : await User.findOne({ hospitalId: hospital._id, 'abdm.abhaAddress': finalAddr }).select('_id').lean();
        if (dup) throw httpError(409, 'ABHA address is already linked to another patient in this facility');

        const profile = { ...((txn.meta && txn.meta.verifiedAbdmProfile) || {}) };
        const existingPhr = Array.isArray(profile.phrAddress) ? profile.phrAddress : [];
        profile.preferredAbhaAddress = finalAddr;
        profile.phrAddress = Array.from(new Set([finalAddr, ...existingPhr]));
        if (res && res.healthIdNumber && !profile.ABHANumber && !profile.healthIdNumber) {
            profile.healthIdNumber = res.healthIdNumber;
        }
        await AbdmTxn.updateOne({ _id: txn._id }, { $set: { 'meta.verifiedAbdmProfile': profile } });

        return {
            success: true,
            txnId: (res && res.txnId) || txn.txnId,
            preferredAbhaAddress: finalAddr,
            maskedAbhaAddress: this.maskAbhaAddress(finalAddr),
            maskedAbhaNumber: (profile.ABHANumber || profile.healthIdNumber) ? this.maskAbhaNumber(profile.ABHANumber || profile.healthIdNumber) : null,
            abhaAddressList: profile.phrAddress,
            message: 'Preferred ABHA address created for pre-registration session',
        };
    }

    async startPreRegSecondaryMobileOtp(hospitalId, userId, { sessionId, txnId = null, mobile } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const cleanMobile = this._assertValidMobileInput(mobile);
        const { hospital, txn, cleanSessionId } = await this._resolveVerifiedPreRegTxn(hospitalId, sessionId, { flow: 'ENROL', txnId });
        const latestTxn = await this._assertCanSendOtp({ hospitalId: hospital._id, sessionId: cleanSessionId, flow: 'ENROL_MOBILE' });
        const reservation = await this._acquireOtpSendSlot({
            hospitalId: hospital._id,
            flow: 'ENROL_MOBILE',
            sessionId: cleanSessionId,
            syncTxnLastSentAt: (latestTxn && latestTxn.status !== 'VERIFIED' && latestTxn.status !== 'CONSUMED') ? latestTxn.lastOtpSentAt : null,
        });
        let r;
        try {
            r = await client.requestEnrolMobileOtp({ txnId: txn.txnId, mobile: cleanMobile });
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }
        try {
            await this.bindTxn({
                txnId: r.txnId,
                flow: 'ENROL_MOBILE',
                hospitalId: hospital._id,
                patientId: null,
                patientModel: hospital.clinicType === 'clinic' ? 'ClinicPatient' : 'User',
                clinicType: hospital.clinicType || 'hospital',
                sessionId: cleanSessionId,
                userId,
                meta: { preReg: true, parentTxnId: txn.txnId, targetMobile: cleanMobile, mobileMask: this.maskMobile(cleanMobile) },
                resendCount: reservation.newResendCount,
            });
            await this._finalizeOtpSendSlot(reservation, r.txnId);
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }
        return { success: true, configured: true, txnId: r.txnId, message: (r && r.message) || 'Secondary mobile OTP sent' };
    }

    async verifyPreRegSecondaryMobileOtp(hospitalId, userId, { sessionId, txnId, otp, mobile = null } = {}) {
        if (!client.isConfigured()) return notConfigured();
        if (!sessionId || !txnId || !otp) throw httpError(400, 'sessionId, txnId and otp are required');
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanSessionId = String(sessionId).trim();
        const claimed = await this.claimTxnForVerify({ txnId, flow: 'ENROL_MOBILE', hospitalId: hospital._id, patientId: null, sessionId: cleanSessionId, userId });
        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }
        try {
            const res = await client.verifyEnrolMobileOtp({ txnId: String(txnId).trim(), otp: otpStr });
            const verifiedMobile = String(res.mobile || mobile || (claimed.meta && claimed.meta.targetMobile) || '').replace(/\D/g, '').slice(-10) || null;
            if (verifiedMobile && claimed.meta && claimed.meta.parentTxnId) {
                await AbdmTxn.updateOne(
                    { hospitalId: hospital._id, sessionId: cleanSessionId, txnId: claimed.meta.parentTxnId, flow: 'ENROL' },
                    { $set: { 'meta.verifiedAbdmProfile.mobile': verifiedMobile } }
                ).catch(() => {});
            }
            await this._markTxnVerified(claimed, {});
            await this._clearOtpQuotaScope({ hospitalId: hospital._id, flow: 'ENROL_MOBILE', sessionId: cleanSessionId, txnId });
            return { success: true, txnId: res.txnId, maskedMobile: verifiedMobile ? this.maskMobile(verifiedMobile) : null, message: res.message || 'Mobile verified for ABHA enrolment' };
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }
    }

    async startPreRegEmailOtp(hospitalId, userId, { sessionId, txnId = null, email } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw httpError(400, 'A valid email address is required');
        const { hospital, txn, cleanSessionId } = await this._resolveVerifiedPreRegTxn(hospitalId, sessionId, { flow: 'ENROL', txnId });
        const latestTxn = await this._assertCanSendOtp({ hospitalId: hospital._id, sessionId: cleanSessionId, flow: 'ENROL_EMAIL' });
        const reservation = await this._acquireOtpSendSlot({
            hospitalId: hospital._id,
            flow: 'ENROL_EMAIL',
            sessionId: cleanSessionId,
            syncTxnLastSentAt: (latestTxn && latestTxn.status !== 'VERIFIED' && latestTxn.status !== 'CONSUMED') ? latestTxn.lastOtpSentAt : null,
        });
        let r;
        try {
            r = await client.requestEnrolEmailOtp({ txnId: txn.txnId, email: cleanEmail });
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }
        try {
            await this.bindTxn({
                txnId: r.txnId,
                flow: 'ENROL_EMAIL',
                hospitalId: hospital._id,
                patientId: null,
                patientModel: hospital.clinicType === 'clinic' ? 'ClinicPatient' : 'User',
                clinicType: hospital.clinicType || 'hospital',
                sessionId: cleanSessionId,
                userId,
                meta: { preReg: true, parentTxnId: txn.txnId, targetEmail: cleanEmail },
                resendCount: reservation.newResendCount,
            });
            await this._finalizeOtpSendSlot(reservation, r.txnId);
        } catch (err) {
            await this._rollbackOtpSendSlot(reservation);
            throw err;
        }
        return { success: true, configured: true, txnId: r.txnId, message: (r && r.message) || 'Email verification OTP sent' };
    }

    async verifyPreRegEmailOtp(hospitalId, userId, { sessionId, txnId, otp, email = null } = {}) {
        if (!client.isConfigured()) return notConfigured();
        if (!sessionId || !txnId || !otp) throw httpError(400, 'sessionId, txnId and otp are required');
        const hospital = await this._resolveHospitalOnly(hospitalId);
        const cleanSessionId = String(sessionId).trim();
        const claimed = await this.claimTxnForVerify({ txnId, flow: 'ENROL_EMAIL', hospitalId: hospital._id, patientId: null, sessionId: cleanSessionId, userId });
        const otpStr = String(otp).trim();
        if (!/^\d{6}$/.test(otpStr)) {
            const locked = await this._releaseFailedAttempt(claimed);
            throw httpError(locked ? 429 : 400, locked ? 'Maximum OTP attempts exceeded. Transaction locked.' : 'A valid 6-digit OTP is required');
        }
        try {
            const res = await client.verifyEnrolEmailOtp({ txnId: String(txnId).trim(), otp: otpStr });
            const verifiedEmail = String(res.email || email || (claimed.meta && claimed.meta.targetEmail) || '').trim().toLowerCase() || null;
            if (verifiedEmail && claimed.meta && claimed.meta.parentTxnId) {
                await AbdmTxn.updateOne(
                    { hospitalId: hospital._id, sessionId: cleanSessionId, txnId: claimed.meta.parentTxnId, flow: 'ENROL' },
                    { $set: { 'meta.verifiedAbdmProfile.email': verifiedEmail } }
                ).catch(() => {});
            }
            await this._markTxnVerified(claimed, {});
            await this._clearOtpQuotaScope({ hospitalId: hospital._id, flow: 'ENROL_EMAIL', sessionId: cleanSessionId, txnId });
            return { success: true, txnId: res.txnId, email: verifiedEmail, message: res.message || 'Email verified for ABHA profile' };
        } catch (err) {
            const locked = await this._releaseFailedAttempt(claimed);
            if (locked) throw httpError(429, 'Too many failed OTP attempts. Transaction temporarily locked.');
            throw err;
        }
    }

    async _executeWithPreRegXToken(hospitalId, sessionId, operationFn) {
        this._assertEncryptionConfigBeforeVerify({ requireTokenArchival: true });
        const { txn } = await this._resolveVerifiedPreRegTxn(hospitalId, sessionId);
        let xToken = null;
        try {
            xToken = txn.getTemporaryToken('x');
        } catch (xErr) {
            if (!xErr || (xErr.code !== 'ABDM_X_TOKEN_EXPIRED' && xErr.status !== 401)) throw xErr;
        }
        if (!xToken) {
            let rToken = null;
            try {
                rToken = txn.getTemporaryToken('r');
            } catch (rErr) {
                if (!rErr || (rErr.code !== 'ABDM_R_TOKEN_EXPIRED' && rErr.status !== 401)) throw rErr;
            }
            if (!rToken) {
                const err = httpError(409, 'Pre-registration ABHA session token unavailable. Please re-verify ABHA OTP.');
                err.code = 'ABHA_REAUTH_REQUIRED';
                throw err;
            }
            const refreshed = await client.refreshProfileToken({ rToken });
            const nextTokens = refreshed && refreshed.tokens;
            if (!nextTokens || (!nextTokens.xToken && !nextTokens.token)) {
                const err = httpError(409, 'Failed to refresh ABHA token. Please re-verify OTP.');
                err.code = 'ABHA_REAUTH_REQUIRED';
                throw err;
            }
            txn.setTemporaryTokens({
                ...nextTokens,
                rToken: nextTokens.rToken || nextTokens.refreshToken || rToken,
                preserveExistingRExpiry: !(nextTokens.rToken || nextTokens.refreshToken),
            });
            await txn.save().catch(() => {});
            xToken = txn.getTemporaryToken('x');
        }
        return operationFn(xToken, txn);
    }

    async getPreRegAbhaCard(hospitalId, sessionId, { format = 'auto' } = {}) {
        if (!client.isConfigured()) return notConfigured();
        const media = await this._executeWithPreRegXToken(hospitalId, sessionId, async (xToken, txn) => {
            if (txn.flow === 'LOGIN_PHR') return client.getPhrCard({ xToken, format });
            try {
                return await client.getAbhaCard({ xToken, format });
            } catch (cardErr) {
                if (cardErr.status === 404 || cardErr.status === 405 || cardErr.status === 406) {
                    return client.downloadAbhaCard({ xToken });
                }
                throw cardErr;
            }
        });
        return this._resolveMediaFileMeta(media, 'card');
    }

    async getPreRegAbhaQr(hospitalId, sessionId) {
        if (!client.isConfigured()) return notConfigured();
        const media = await this._executeWithPreRegXToken(hospitalId, sessionId, (xToken, txn) =>
            txn.flow === 'LOGIN_PHR' ? client.getPhrQrCode({ xToken }) : client.getQrCode({ xToken })
        );
        return this._resolveMediaFileMeta(media, 'qr');
    }

    async validatePreRegSessionBeforeRegistration({ hospitalId, sessionId, existingPatientId = null }) {
        const cleanSessionId = String(sessionId || '').trim();
        if (!cleanSessionId || !hospitalId) return { valid: true, skipped: true };
        const txn = await AbdmTxn.findOne({
            hospitalId,
            sessionId: cleanSessionId,
            status: 'VERIFIED',
            'meta.preRegFinalized': { $ne: true },
        }).sort({ verifiedAt: -1, createdAt: -1 }).lean();
        if (!txn || !txn.meta || !txn.meta.verifiedAbdmProfile) return { valid: true, notFound: true };

        const f = identityService.extractAbdmProfileFields(txn.meta.verifiedAbdmProfile);
        const dupOr = [];
        if (f.abhaNumber) dupOr.push({ 'abdm.abhaNumber': f.abhaNumber });
        if (f.abhaAddress) dupOr.push({ 'abdm.abhaAddress': f.abhaAddress });
        if (!dupOr.length) return { valid: true };

        const hospital = await Hospital.findById(hospitalId).select('clinicType').lean().catch(() => null);
        const dupFilter = existingPatientId ? { _id: { $ne: existingPatientId }, $or: dupOr } : { $or: dupOr };
        const existingDoc = hospital && hospital.clinicType === 'clinic'
            ? await ClinicPatient.findOne({ clinicId: hospitalId, isActive: { $ne: false }, ...dupFilter }).select('_id name patientUid abdm').lean()
            : await User.findOne({ hospitalId, ...dupFilter }).select('_id name patientId mrn abdm').lean();
        if (existingDoc) {
            const err = httpError(409, `This ABHA is already linked in this facility to patient ${existingDoc.name} (${existingDoc.patientUid || existingDoc.patientId || existingDoc.mrn || existingDoc._id}). Please select the existing patient instead of creating a duplicate.`);
            err.code = 'ABHA_ALREADY_LINKED_IN_FACILITY';
            err.existingPatient = {
                _id: existingDoc._id,
                name: existingDoc.name,
                mrn: existingDoc.patientUid || existingDoc.patientId || existingDoc.mrn || 'N/A',
                patientType: hospital && hospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
            };
            throw err;
        }
        return { valid: true, abhaFields: f };
    }

    async finalizePreRegAbhaLink({ hospitalId, patient, patientModel, sessionId, userId = null }) {
        const cleanSessionId = String(sessionId || '').trim();
        if (!cleanSessionId || !hospitalId || !patient || !patient._id) {
            return { linked: false, status: 'SKIPPED', message: 'No pre-registration ABHA session provided' };
        }
        const txn = await AbdmTxn.findOne({
            hospitalId,
            sessionId: cleanSessionId,
            status: 'VERIFIED',
            'meta.preRegFinalized': { $ne: true },
        }).sort({ verifiedAt: -1, createdAt: -1 });

        if (!txn || !txn.meta || !txn.meta.verifiedAbdmProfile) {
            return { linked: false, status: 'NOT_FOUND', message: 'Pre-registration ABHA verification expired or missing' };
        }

        // Link Consent v1.4 audit row once to this saved patientId if it was recorded on sessionId
        if (AbdmConsentAgreement.db && AbdmConsentAgreement.db.readyState === 1) {
            try {
                const sessionConsents = await AbdmConsentAgreement.find({
                    hospitalId,
                    sessionId: cleanSessionId,
                    patientId: null,
                });
                for (const cDoc of sessionConsents) {
                    cDoc.patientId = patient._id;
                    cDoc.patientModel = patientModel || 'User';
                    cDoc.txnId = cDoc.txnId || txn.txnId;
                    await cDoc.save();
                }
            } catch (cErr) {
                console.warn('[ABHA] Consent session patientId bind skipped:', cErr.message);
            }
        }

        try {
            const abha = await this.persist(patient, txn.meta.verifiedAbdmProfile, {
                patientModel,
                tenantId: hospitalId,
                flow: txn.flow,
                txnId: txn.txnId,
                sessionId: cleanSessionId,
                userId,
                isEnrolmentNew: Boolean(txn.meta.isEnrolmentNew),
            });

            await AbdmTxn.updateOne(
                { _id: txn._id },
                {
                    $set: {
                        patientId: patient._id,
                        patientModel: patientModel || 'User',
                        'meta.preRegFinalized': true,
                    },
                }
            );
            await this._archiveVerifiedTokensToVault({
                hospitalId,
                patientId: patient._id,
                patientModel: patientModel || 'User',
                flow: txn.flow,
                txnId: txn.txnId,
                encryptedSnapshot: {
                    encryptedXToken: txn.encryptedXToken,
                    xTokenExpiresAt: txn.xTokenExpiresAt,
                    encryptedRToken: txn.encryptedRToken,
                    rTokenExpiresAt: txn.rTokenExpiresAt,
                    encryptedTToken: txn.encryptedTToken,
                    tokenScope: txn.tokenScope,
                },
            }).catch(() => {});

            return { linked: true, status: 'MATCHED', abha };
        } catch (err) {
            await AbdmTxn.updateOne(
                { _id: txn._id },
                {
                    $set: {
                        encryptedXToken: null,
                        encryptedRToken: null,
                        encryptedTToken: null,
                        'meta.preRegFinalized': true,
                        'meta.blockedReason': err.message,
                    },
                }
            ).catch(() => {});
            return {
                linked: false,
                status: err.decision || (err.code === 'ABHA_IDENTITY_MISMATCH' ? 'MISMATCH' : 'BLOCKED'),
                code: err.code || 'LINK_BLOCKED',
                message: err.message,
                reasons: err.reasons || [err.message],
                reviewId: err.reviewId || null,
            };
        }
    }

    // ── shared ───────────────────────────────────────────────────────────────
    async persist(patient, profile, {
        patientModel = null,
        tenantId = null,
        flow = 'LOGIN',
        txnId = null,
        sessionId = null,
        userId = null,
        isEnrolmentNew = false,
        skipIdentityCheck = false,
        manualReviewId = null,
        reviewedBy = null,
        reviewedAt = null,
        matchReasons = [],
    } = {}) {
        const resolvedModel = patientModel || (patient.clinicId ? 'ClinicPatient' : 'User');
        const resolvedTenantId = tenantId || patient.clinicId || patient.hospitalId;

        const abhaNumber = profile.ABHANumber || profile.healthIdNumber || profile.abhaNumber || null;
        const abhaAddress = String(
            (profile.phrAddress && profile.phrAddress[0]) ||
            profile.preferredAbhaAddress ||
            profile.preferredAddress ||
            profile.abhaAddress ||
            ''
        ).toLowerCase() || null;
        if (!abhaNumber && !abhaAddress) throw httpError(502, 'ABDM did not return ABHA credentials');

        const dupOr = [];
        if (abhaNumber) dupOr.push({ 'abdm.abhaNumber': abhaNumber });
        if (abhaAddress) dupOr.push({ 'abdm.abhaAddress': abhaAddress });

        if (dupOr.length) {
            const dup = resolvedModel === 'ClinicPatient'
                ? await ClinicPatient.findOne({ clinicId: resolvedTenantId, _id: { $ne: patient._id }, $or: dupOr }).select('_id').lean()
                : await User.findOne({ hospitalId: resolvedTenantId, _id: { $ne: patient._id }, $or: dupOr }).select('_id').lean();
            if (dup) throw httpError(409, 'ABHA already linked to another patient in this facility');
        }

        let identityDecision = 'MATCHED';
        let matchScore = 100;
        let verifiedReasons = Array.isArray(matchReasons) ? matchReasons : [];

        if (!skipIdentityCheck) {
            const { identityResult } = await this._assertIdentityAndMaybeRecordReview({
                patient,
                patientModel: resolvedModel,
                tenantId: resolvedTenantId,
                profile,
                isEnrolmentNew,
                flow,
                txnId,
                sessionId,
                userId,
            });
            identityDecision = identityResult.decision;
            matchScore = identityResult.fieldComparisons?.score ?? 100;
            verifiedReasons = identityResult.reasons || [];
        } else {
            identityDecision = 'MANUAL_REVIEW';
        }

        const now = new Date();
        const f = identityService.extractAbdmProfileFields(profile);
        const name = f.name || profile.name || [profile.firstName, profile.middleName, profile.lastName].filter(Boolean).join(' ') || null;
        const yobMatch = String(profile.yearOfBirth || profile.dob || '').match(/(19|20)\d{2}/);
        const g = f.gender || (profile.gender ? String(profile.gender).trim()[0].toUpperCase() : null);

        const update = {
            abhaNumber,
            abhaAddress,
            preferredAbhaAddress: abhaAddress,
            ...(Array.isArray(f.abhaAddressList) && f.abhaAddressList.length ? { abhaAddressList: f.abhaAddressList } : {}),
            abhaName: name,
            abhaGender: g,
            abhaYearOfBirth: f.yob || (yobMatch ? Number(yobMatch[0]) : null),
            dayOfBirth: f.dayOfBirth || null,
            monthOfBirth: f.monthOfBirth || null,
            fullDob: f.isoDob || null,
            abhaMobile: f.mobile || null,
            abhaEmail: f.email || null,
            abhaAddressText: f.address || null,
            stateName: f.stateName || null,
            districtName: f.districtName || null,
            pincode: f.pincode || null,
            abhaStatus: f.abhaStatus || 'ACTIVE',
            mobileVerified: Boolean(f.mobile || isEnrolmentNew),
            emailVerified: Boolean(f.email),
            kycVerified: Boolean(profile.kycVerified),
            isVerified: true,
            verifiedAt: now,
            linkedAt: now,
            lastSyncedAt: now,
            status: 'Verified',
            identityStatus: identityDecision,
            matchScore,
            matchReasons: verifiedReasons,
            verifiedMethod: skipIdentityCheck ? 'MANUAL_OVERRIDE' : (flow || 'ABDM_OTP'),
            manualReviewId: manualReviewId || null,
            reviewedBy: reviewedBy || null,
            reviewedAt: reviewedAt || null,
        };
        const previousAbdm = this._clonePatientAbdmSnapshot(patient);
        patient.abdm = update;
        await patient.save();

        // Sync tenant DB copy only for multi-tenant Hospital patients (User model), never ClinicPatient
        // and only when MongoDB is actually connected (avoids 15s Atlas timeout during disconnected unit tests).
        try {
            await this._syncTenantUserAbdm(patient, resolvedModel, update);
        } catch (syncErr) {
            patient.abdm = previousAbdm;
            await patient.save().catch(() => {});
            throw syncErr;
        }

        return {
            status: 'Verified',
            isVerified: true,
            identityStatus: identityDecision,
            maskedAbhaNumber: this.maskAbhaNumber(abhaNumber),
            maskedAbhaAddress: this.maskAbhaAddress(abhaAddress),
        };
    }
}

module.exports = new AbhaService();
