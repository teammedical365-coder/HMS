'use strict';
const crypto = require('crypto');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const defaultConfig = require('../abdm/abdm.config');
const defaultGateway = require('./hipGateway.adapter');
const defaultPatientResolver = require('./hipPatientResolver.service');
const { formatAbdmTimestamp } = require('./hipConstants');

const DEFAULT_OTP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_LOCK_DURATION_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;

function getDefaultModels() {
    const {
        HipCareContext,
        HipDiscoverySession,
    } = require('../../models/abdmHip');
    return { HipCareContext, HipDiscoverySession };
}

function hashOtp(linkRefNumber, salt, otp) {
    return crypto
        .createHash('sha256')
        .update(`${String(linkRefNumber)}:${String(salt)}:${String(otp)}`, 'utf8')
        .digest('hex');
}

function maskMobileLast4(phone10) {
    const clean = String(phone10 || '').replace(/\D/g, '').slice(-10);
    if (!clean) return '******';
    return `${'X'.repeat(Math.max(0, clean.length - 4))}${clean.slice(-4)}`;
}

async function execOne(model, query) {
    if (!model || typeof model.findOne !== 'function') return null;
    return await model.findOne(query);
}

async function execMany(model, query) {
    if (!model || typeof model.find !== 'function') return [];
    const res = await model.find(query);
    return Array.isArray(res) ? res : [];
}

function groupCareContextsByHiType(careContexts, patientReference, patientDisplay) {
    const byType = new Map();
    for (const cc of careContexts) {
        if (!byType.has(cc.hiType)) byType.set(cc.hiType, []);
        byType.get(cc.hiType).push({
            referenceNumber: cc.referenceNumber,
            display: cc.display,
        });
    }
    const groups = [];
    for (const [hiType, ccList] of byType.entries()) {
        groups.push({
            referenceNumber: patientReference,
            display: patientDisplay || patientReference,
            careContexts: ccList,
            hiType,
            count: ccList.length,
        });
    }
    return groups;
}

/**
 * Default non-destructive SMS OTP sender adapter wrapping HMS SMS providers.
 * Throws loudly in production when neither provider credentials nor an injected sender exist.
 */
async function defaultSmsOtpSender({ phone, otp, config = defaultConfig }) {
    const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    const { isInPacificDemoSandbox } = require('../../config/pacificDemoConfig');

    if (isInPacificDemoSandbox()) {
        console.log(`[ABDM-HIP-SMS] [DEMO SAFEGUARD] Suppressed external SMS in Pacific Demo sandbox for ${maskMobileLast4(cleanPhone)}`);
        return { sent: true, mode: 'demo_safeguard' };
    }

    const fixedOtp = config && config.env === 'sandbox' && (config.sandboxFixedOtp || process.env.ABDM_SANDBOX_FIXED_OTP);
    if (fixedOtp && (!process.env.OTP_PROVIDER || process.env.OTP_PROVIDER === 'console')) {
        console.log(`[ABDM-HIP-SMS] [SANDBOX] Fixed OTP active for ${maskMobileLast4(cleanPhone)}`);
        return { sent: true, mode: 'sandbox_fixed_otp' };
    }

    const provider = String(process.env.OTP_PROVIDER || '').trim().toLowerCase();

    if (provider === 'msg91' || (process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID)) {
        const authKey = process.env.MSG91_AUTH_KEY;
        const templateId = process.env.MSG91_TEMPLATE_ID;
        if (!authKey || !templateId) {
            throw new Error('MSG91_AUTH_KEY or MSG91_TEMPLATE_ID not configured for ABDM linking OTP');
        }
        const resp = await axios.post('https://control.msg91.com/api/v5/otp', {
            template_id: templateId,
            mobile: `91${cleanPhone}`,
            otp,
        }, {
            headers: { authkey: authKey, 'Content-Type': 'application/json' },
            timeout: 8000,
        });
        if (resp.data && resp.data.type === 'success') return { sent: true, mode: 'msg91' };
        throw new Error((resp.data && resp.data.message) || 'MSG91 OTP send failed');
    }

    if (provider === 'twilio' || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER)) {
        const accountSid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const from = process.env.TWILIO_PHONE_NUMBER;
        if (!accountSid || !authToken || !from) {
            throw new Error('Twilio credentials not configured for ABDM linking OTP');
        }
        const resp = await axios.post(
            `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
            new URLSearchParams({
                From: from,
                To: `+91${cleanPhone}`,
                Body: `Your Medical365 ABDM record-linking OTP is ${otp}. Valid for 10 minutes.`,
            }),
            { auth: { username: accountSid, password: authToken }, timeout: 8000 }
        );
        if (resp.data && resp.data.sid) return { sent: true, mode: 'twilio' };
        throw new Error('Twilio OTP send failed');
    }

    if (!config.isProdOrStaging && process.env.NODE_ENV !== 'production') {
        const otpService = require('../../utils/otpService');
        if (otpService && typeof otpService.sendOTP === 'function') {
            console.log(`[ABDM-HIP-SMS] [DEV CONSOLE] Simulated record-linking OTP dispatch to ${maskMobileLast4(cleanPhone)}`);
            return { sent: true, mode: 'dev_console' };
        }
    }

    throw new Error('ABDM_SMS_NOT_CONFIGURED: Configure SMS provider or inject smsSender for ABDM User-Initiated Linking');
}

function createHipDiscoveryService({
    models = null,
    gateway = defaultGateway,
    patientResolver = defaultPatientResolver,
    smsSender = null,
    config = defaultConfig,
    idGenerator = uuidv4,
} = {}) {
    let cachedModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    const sendOtp = async (params) => {
        if (typeof smsSender === 'function') {
            return await smsSender(params);
        }
        return await defaultSmsOtpSender({ ...params, config });
    };

    /**
     * Journey 2 Step 1: Handle `/v3/hip/patient/care-context/discover`
     * Searches User + ClinicPatient strictly within `hospitalId`, returns ONLY unlinked care contexts
     * grouped by singular `hiType`, or sends `ABDM-1006` error reply.
     */
    async function handleDiscover({ hospitalId, hipId, requestId, payload } = {}) {
        const body = payload || {};
        const transactionId = body.transactionId ? String(body.transactionId).trim() : null;
        const p = body.patient || {};

        const hospital = hospitalId ? await patientResolver.resolveActiveHospitalById(hospitalId) : null;
        const effectiveHipId = (hospital && hospital.abdm && hospital.abdm.hipId) || hipId;
        if (!hospital || !effectiveHipId || !transactionId) {
            if (effectiveHipId) {
                await gateway.sendOnDiscover({
                    hipId: effectiveHipId,
                    body: {
                        transactionId,
                        response: { requestId },
                        error: { code: 'ABDM-1006', message: 'Patient or facility not found' },
                    },
                });
            }
            return { matched: false, errorCode: 'ABDM-1006' };
        }

        const match = await patientResolver.discoverMatchingPatient({
            hospitalId,
            abhaAddress: p.id || null,
            abhaNumber: p.abhaNumber || null,
            verifiedIdentifiers: p.verifiedIdentifiers || [],
            unverifiedIdentifiers: p.unverifiedIdentifiers || [],
            name: p.name || null,
            gender: p.gender || null,
            yearOfBirth: p.yearOfBirth || null,
        });

        if (!match || !match.patient) {
            await gateway.sendOnDiscover({
                hipId: effectiveHipId,
                body: {
                    transactionId,
                    response: { requestId },
                    error: { code: 'ABDM-1006', message: 'Patient not found' },
                },
            });
            return { matched: false, errorCode: 'ABDM-1006' };
        }

        const { HipCareContext, HipDiscoverySession } = getModels();
        const unlinkedContexts = await execMany(HipCareContext, {
            hospitalId,
            patientId: match.patient.patientId,
            patientModel: match.patient.patientModel,
            linkStatus: { $in: ['CREATED', 'FAILED'] },
        });

        if (unlinkedContexts.length === 0) {
            await gateway.sendOnDiscover({
                hipId: effectiveHipId,
                body: {
                    transactionId,
                    response: { requestId },
                    error: { code: 'ABDM-1006', message: 'No unlinked care contexts available for this patient' },
                },
            });
            return { matched: true, careContextsCount: 0, errorCode: 'ABDM-1006' };
        }

        const groupedPatient = groupCareContextsByHiType(
            unlinkedContexts,
            match.patient.patientReference,
            match.patient.name
        );

        const resolvedAbhaAddress = String(p.id || match.patient.abhaAddress || 'unknown@abdm').toLowerCase().trim();
        await HipDiscoverySession.findOneAndUpdate(
            { hospitalId, transactionId },
            {
                $set: {
                    hospitalId,
                    hipId: effectiveHipId,
                    transactionId,
                    discoverRequestId: requestId || null,
                    abhaAddress: resolvedAbhaAddress,
                    patientId: match.patient.patientId,
                    patientModel: match.patient.patientModel,
                    patientReference: match.patient.patientReference,
                    matchedBy: match.matchedBy,
                    discoveredCareContextRefs: unlinkedContexts.map((c) => c.referenceNumber),
                    status: 'DISCOVERED',
                    error: { code: null, message: null },
                },
            },
            { upsert: true, new: true }
        );

        await gateway.sendOnDiscover({
            hipId: effectiveHipId,
            body: {
                transactionId,
                patient: groupedPatient,
                matchedBy: match.matchedBy,
                response: { requestId },
            },
        });

        return {
            matched: true,
            careContextsCount: unlinkedContexts.length,
            matchedBy: match.matchedBy,
            patient: groupedPatient,
        };
    }

    /**
     * Journey 2 Step 2: Handle `/v3/hip/link/care-context/init`
     * Validates session + patient ownership of requested care contexts, generates hashed OTP,
     * sends SMS, and replies via `/user-initiated-linking/v3/link/care-context/on-init`.
     */
    async function handleLinkInit({ hospitalId, hipId, requestId, payload } = {}) {
        const body = payload || {};
        const transactionId = body.transactionId ? String(body.transactionId).trim() : null;
        const p = body.patient || {};
        const requestedRefs = (Array.isArray(p.careContexts) ? p.careContexts : [])
            .map((c) => String((c && c.referenceNumber) || '').trim())
            .filter(Boolean);

        const { HipDiscoverySession, HipCareContext } = getModels();
        const session = transactionId
            ? await execOne(HipDiscoverySession, { hospitalId, transactionId })
            : null;

        const effectiveHipId = (session && session.hipId) || hipId;

        if (!hospitalId || !session || session.status !== 'DISCOVERED' || requestedRefs.length === 0) {
            if (effectiveHipId) {
                await gateway.sendOnLinkInit({
                    hipId: effectiveHipId,
                    body: {
                        transactionId,
                        response: { requestId },
                        error: { code: 'ABDM-1006', message: 'Invalid discovery session or empty careContexts' },
                    },
                });
            }
            return { ok: false, errorCode: 'ABDM-1006' };
        }

        if (p.referenceNumber && String(p.referenceNumber).trim() !== String(session.patientReference)) {
            await gateway.sendOnLinkInit({
                hipId: effectiveHipId,
                body: {
                    transactionId,
                    response: { requestId },
                    error: { code: 'ABDM-1006', message: 'Patient reference mismatch for discovery session' },
                },
            });
            return { ok: false, errorCode: 'ABDM-1006' };
        }

        const ownedUnlinked = await execMany(HipCareContext, {
            hospitalId,
            patientId: session.patientId,
            patientModel: session.patientModel,
            referenceNumber: { $in: requestedRefs },
            linkStatus: { $in: ['CREATED', 'FAILED'] },
        });

        const ownedSet = new Set(ownedUnlinked.map((c) => c.referenceNumber));
        if (ownedUnlinked.length !== requestedRefs.length || !requestedRefs.every((r) => ownedSet.has(r))) {
            await gateway.sendOnLinkInit({
                hipId: effectiveHipId,
                body: {
                    transactionId,
                    response: { requestId },
                    error: { code: 'ABDM-1026', message: 'One or more requested care contexts are invalid or already linked' },
                },
            });
            return { ok: false, errorCode: 'ABDM-1026' };
        }

        const patient = await patientResolver.resolvePatientById({
            hospitalId,
            patientId: session.patientId,
            patientModel: session.patientModel,
        });
        const phone10 = patient ? String(patient.phone || '').replace(/\D/g, '').slice(-10) : '';
        if (!patient || phone10.length !== 10) {
            await gateway.sendOnLinkInit({
                hipId: effectiveHipId,
                body: {
                    transactionId,
                    response: { requestId },
                    error: { code: 'ABDM-2406', message: 'Patient mobile number missing for OTP verification' },
                },
            });
            return { ok: false, errorCode: 'ABDM-2406' };
        }

        const cfgFixed = config && config.env === 'sandbox'
            ? (process.env.ABDM_SANDBOX_FIXED_OTP || config.sandboxFixedOtp)
            : '';
        const otp = cfgFixed && /^\d{6}$/.test(String(cfgFixed).trim())
            ? String(cfgFixed).trim()
            : String(crypto.randomInt(100000, 1000000));

        const linkRefNumber = idGenerator();
        const otpSalt = crypto.randomBytes(16).toString('hex');
        const otpHash = hashOtp(linkRefNumber, otpSalt, otp);
        const otpExpiresAt = new Date(Date.now() + DEFAULT_OTP_TTL_MS);
        const maskedMobile = maskMobileLast4(phone10);

        await sendOtp({
            phone: phone10,
            otp,
            maskedMobile,
            hospitalId: String(hospitalId),
            patientId: String(session.patientId),
        });

        session.initRequestId = requestId || null;
        session.linkRefNumber = linkRefNumber;
        session.otpHash = otpHash;
        session.otpSalt = otpSalt;
        session.otpExpiresAt = otpExpiresAt;
        session.attempts = 0;
        session.maxAttempts = session.maxAttempts || DEFAULT_MAX_ATTEMPTS;
        session.lockedUntil = null;
        session.selectedCareContextRefs = requestedRefs;
        session.status = 'INIT_SENT';
        session.error = { code: null, message: null };
        await session.save();

        await gateway.sendOnLinkInit({
            hipId: effectiveHipId,
            body: {
                transactionId,
                link: {
                    referenceNumber: linkRefNumber,
                    authenticationType: 'DIRECT',
                    meta: {
                        communicationMedium: 'MOBILE',
                        communicationHint: maskedMobile,
                        communicationExpiry: formatAbdmTimestamp(otpExpiresAt),
                    },
                },
                response: { requestId },
            },
        });

        return {
            ok: true,
            linkRefNumber,
            status: 'INIT_SENT',
            communicationHint: maskedMobile,
            expiresAt: otpExpiresAt,
        };
    }

    /**
     * Journey 2 Step 3: Handle `/v3/hip/link/care-context/confirm`
     * Verifies OTP with timing-safe hash check, expiry + 5-attempt lockout,
     * marks care contexts `LINKED` (`USER_INITIATED`), and replies via `on-confirm`.
     */
    async function handleLinkConfirm({ hospitalId, hipId, requestId, payload } = {}) {
        const body = payload || {};
        const confirmation = body.confirmation || {};
        const linkRefNumber = confirmation.linkRefNumber ? String(confirmation.linkRefNumber).trim() : '';
        const otp = confirmation.token ? String(confirmation.token).trim() : '';

        const { HipDiscoverySession, HipCareContext } = getModels();
        const session = linkRefNumber && hospitalId
            ? await execOne(HipDiscoverySession, { hospitalId, linkRefNumber })
            : null;

        const effectiveHipId = (session && session.hipId) || hipId;

        if (!session || !['INIT_SENT', 'LOCKED'].includes(session.status)) {
            if (effectiveHipId) {
                await gateway.sendOnLinkConfirm({
                    hipId: effectiveHipId,
                    body: {
                        response: { requestId },
                        error: { code: 'ABDM-1006', message: 'Invalid or non-existent link reference number' },
                    },
                });
            }
            return { confirmed: false, errorCode: 'ABDM-1006' };
        }

        const nowMs = Date.now();
        if (session.status === 'LOCKED' || (session.lockedUntil && new Date(session.lockedUntil).getTime() > nowMs)) {
            await gateway.sendOnLinkConfirm({
                hipId: effectiveHipId,
                body: {
                    response: { requestId },
                    error: { code: 'ABDM-1031', message: 'OTP verification locked due to repeated invalid attempts' },
                },
            });
            return { confirmed: false, status: 'LOCKED', errorCode: 'ABDM-1031' };
        }

        if (session.otpExpiresAt && new Date(session.otpExpiresAt).getTime() <= nowMs) {
            session.status = 'EXPIRED';
            session.error = { code: 'ABDM-1031', message: 'OTP has expired' };
            await session.save();
            await gateway.sendOnLinkConfirm({
                hipId: effectiveHipId,
                body: {
                    response: { requestId },
                    error: { code: 'ABDM-1031', message: 'OTP has expired' },
                },
            });
            return { confirmed: false, status: 'EXPIRED', errorCode: 'ABDM-1031' };
        }

        const candidateBuf = Buffer.from(hashOtp(linkRefNumber, session.otpSalt || '', otp), 'hex');
        const storedBuf = Buffer.from(String(session.otpHash || ''), 'hex');
        const otpMatches = Boolean(otp)
            && candidateBuf.length > 0
            && candidateBuf.length === storedBuf.length
            && crypto.timingSafeEqual(candidateBuf, storedBuf);

        if (!otpMatches) {
            session.attempts = Number(session.attempts || 0) + 1;
            const maxAttempts = Number(session.maxAttempts || DEFAULT_MAX_ATTEMPTS);
            if (session.attempts >= maxAttempts) {
                session.status = 'LOCKED';
                session.lockedUntil = new Date(nowMs + DEFAULT_LOCK_DURATION_MS);
            }
            const errMessage = session.status === 'LOCKED'
                ? 'Maximum OTP verification attempts exceeded, session locked'
                : 'Invalid OTP provided';
            session.error = { code: 'ABDM-1031', message: errMessage };
            await session.save();

            await gateway.sendOnLinkConfirm({
                hipId: effectiveHipId,
                body: {
                    response: { requestId },
                    error: { code: 'ABDM-1031', message: errMessage },
                },
            });
            return {
                confirmed: false,
                status: session.status,
                attempts: session.attempts,
                errorCode: 'ABDM-1031',
            };
        }

        const selectedRefs = Array.isArray(session.selectedCareContextRefs) ? session.selectedCareContextRefs : [];
        const confirmedAt = new Date(nowMs);

        await HipCareContext.updateMany(
            {
                hospitalId,
                patientId: session.patientId,
                patientModel: session.patientModel,
                referenceNumber: { $in: selectedRefs },
            },
            {
                $set: {
                    linkStatus: 'LINKED',
                    linkMethod: 'USER_INITIATED',
                    abhaAddress: session.abhaAddress,
                    linkedAt: confirmedAt,
                    lastRequestId: requestId || session.initRequestId || null,
                    error: { code: null, message: null },
                },
            }
        );

        const confirmedDocs = await execMany(HipCareContext, {
            hospitalId,
            patientId: session.patientId,
            patientModel: session.patientModel,
            referenceNumber: { $in: selectedRefs },
        });

        const patient = await patientResolver.resolvePatientById({
            hospitalId,
            patientId: session.patientId,
            patientModel: session.patientModel,
        });
        const groupedPatient = groupCareContextsByHiType(
            confirmedDocs,
            session.patientReference,
            (patient && patient.name) || session.patientReference
        );

        session.status = 'CONFIRMED';
        session.confirmRequestId = requestId || null;
        session.error = { code: null, message: null };
        await session.save();

        await gateway.sendOnLinkConfirm({
            hipId: effectiveHipId,
            body: {
                patient: groupedPatient,
                response: { requestId },
            },
        });

        return {
            confirmed: true,
            status: 'CONFIRMED',
            careContextsLinked: confirmedDocs.length,
            patient: groupedPatient,
        };
    }

    return {
        handleDiscover,
        handleLinkInit,
        handleLinkConfirm,
    };
}

const defaultService = createHipDiscoveryService();

module.exports = {
    createHipDiscoveryService,
    defaultSmsOtpSender,
    ...defaultService,
};
