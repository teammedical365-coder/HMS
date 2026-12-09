'use strict';
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const defaultConfig = require('../abdm/abdm.config');
const defaultGateway = require('./hipGateway.adapter');
const { isMockLinkTokenEnabled, isMockCareContextLinkEnabled } = require('./hipGateway.adapter');
const { encryptToken } = require('../../models/abdmLinkToken.model');
const defaultPatientResolver = require('./hipPatientResolver.service');
const {
    HI_TYPES,
    formatAbdmTimestamp,
    validateGenerateTokenPayload,
    validateLinkCareContextPayload,
    sanitizeCareContextDisplay,
} = require('./hipConstants');

const HI_TYPE_PREFIX = Object.freeze({
    OPConsultation: 'OPD',
    Prescription: 'RX',
    DiagnosticReport: 'LAB',
    DischargeSummary: 'DS',
    HealthDocumentRecord: 'DOC',
    ImmunizationRecord: 'IMM',
    WellnessRecord: 'WEL',
    Invoice: 'INV',
});

function createServiceError(message, status = 400, code = 'ABDM_HIP_ERROR') {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
}

function getDefaultModels() {
    const {
        HipLinkToken,
        HipCareContext,
        HipSmsNotification,
    } = require('../../models/abdmHip');
    return { HipLinkToken, HipCareContext, HipSmsNotification };
}

function normalizeAbdmErrorCode(rawCode) {
    if (rawCode === undefined || rawCode === null || rawCode === '') return null;
    const str = String(rawCode).trim().replace(/[:\s]+$/g, '').toUpperCase();
    if (/^\d+$/.test(str)) return `ABDM-${str}`;
    return str;
}

function extractCallbackCorrRequestId(body) {
    if (!body || typeof body !== 'object') return null;
    const raw = (body.response && body.response.requestId) || (body.resp && body.resp.requestId) || null;
    const clean = raw ? String(raw).trim() : '';
    return clean || null;
}

function maskMobileLast4(phone10) {
    const clean = String(phone10 || '').replace(/\D/g, '').slice(-10);
    if (!clean) return '******';
    return `${'*'.repeat(Math.max(0, clean.length - 4))}${clean.slice(-4)}`;
}

function normalizeIndianMobile10(rawPhone) {
    let digits = String(rawPhone === undefined || rawPhone === null ? '' : rawPhone).replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
        digits = digits.slice(2);
    } else if (digits.length === 11 && digits.startsWith('0')) {
        digits = digits.slice(1);
    }
    return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

function extractGatewayErrorMessage(err) {
    if (!err) return null;
    const d = err.response && err.response.data;
    if (d && typeof d === 'object') {
        const msg = (d.error && (typeof d.error === 'string' ? d.error : d.error.message))
            || d.message
            || d.description
            || (Array.isArray(d.details) && d.details[0] && (d.details[0].message || d.details[0].description));
        if (msg) return String(msg);
    } else if (typeof d === 'string' && d.trim()) {
        return d.trim();
    }
    return err.message ? String(err.message) : null;
}

async function execOne(model, query, sortObj = null) {
    if (!model || typeof model.findOne !== 'function') return null;
    let q = model.findOne(query);
    if (sortObj && q && typeof q.sort === 'function') q = q.sort(sortObj);
    return await q;
}

async function execMany(model, query, sortObj = null) {
    if (!model || typeof model.find !== 'function') return [];
    let q = model.find(query);
    if (sortObj && q && typeof q.sort === 'function') q = q.sort(sortObj);
    const res = await q;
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

function createHipLinkingService({
    models = null,
    gateway = defaultGateway,
    patientResolver = defaultPatientResolver,
    config = defaultConfig,
    idGenerator = uuidv4,
} = {}) {
    let cachedModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    /**
     * Step 1: Register or idempotently upsert a single care context for a finalized clinical record.
     * Never downgrades an already LINKED or LINK_REQUESTED care context.
     */
    async function createOrUpsertCareContext({
        hospitalId,
        patientId,
        patientModel = 'User',
        hiType,
        sourceDb = 'master',
        sourceModel,
        sourceRecordId,
        recordDate,
        display,
        metadata = {},
    } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required', 400, 'VALIDATION_ERROR');
        if (!patientId) throw createServiceError('patientId is required', 400, 'VALIDATION_ERROR');
        if (!HI_TYPES.includes(hiType)) {
            throw createServiceError(`Unsupported hiType: '${hiType}'`, 400, 'INVALID_HI_TYPE');
        }
        if (!sourceModel || !sourceRecordId) {
            throw createServiceError('sourceModel and sourceRecordId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            throw createServiceError('ABDM is not enabled or HIP ID is missing for this facility', 409, 'ABDM_NOT_ENABLED');
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }

        const parsedDate = recordDate ? new Date(recordDate) : new Date();
        if (Number.isNaN(parsedDate.getTime())) {
            throw createServiceError('Invalid recordDate provided', 400, 'VALIDATION_ERROR');
        }

        const shortPrefix = HI_TYPE_PREFIX[hiType] || 'REC';
        const referenceNumber = `CC-${shortPrefix}-${String(sourceRecordId).trim()}`;
        const defaultLabel = `${hiType} - ${parsedDate.toISOString().slice(0, 10)}`;
        const safeDisplay = sanitizeCareContextDisplay(display || defaultLabel);

        const { HipCareContext } = getModels();
        const existing = await execOne(HipCareContext, { hospitalId, referenceNumber });

        if (existing) {
            // Preserve existing linkStatus (never downgrade LINKED or LINK_REQUESTED)
            existing.display = safeDisplay;
            existing.recordDate = parsedDate;
            existing.patientReference = patient.patientReference;
            if (!existing.abhaAddress && patient.abhaAddress) {
                existing.abhaAddress = patient.abhaAddress;
            }
            if (metadata && typeof metadata === 'object' && Object.keys(metadata).length > 0) {
                existing.metadata = { ...(existing.metadata || {}), ...metadata };
            }
            await existing.save();
            return { careContext: existing, created: false };
        }

        const createdDoc = await HipCareContext.create({
            hospitalId,
            hipId: hospital.abdm.hipId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
            patientReference: patient.patientReference,
            referenceNumber,
            display: safeDisplay,
            hiType,
            sourceDb,
            sourceModel: String(sourceModel).trim(),
            sourceRecordId: String(sourceRecordId).trim(),
            recordDate: parsedDate,
            linkStatus: 'CREATED',
            linkMethod: null,
            abhaAddress: patient.abhaAddress || null,
            metadata: metadata && typeof metadata === 'object' ? metadata : {},
        });

        return { careContext: createdDoc, created: true };
    }

    /**
     * Step 2: Generate (or reuse an existing 180-day READY) HIP Link Token for a verified ABHA patient.
     */
    async function generateLinkToken({
        hospitalId,
        patientId,
        patientModel = 'User',
        forceRefresh = false,
    } = {}) {
        if (!hospitalId || !patientId) {
            throw createServiceError('hospitalId and patientId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            throw createServiceError('ABDM is not enabled or HIP ID is missing for this facility', 409, 'ABDM_NOT_ENABLED');
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }
        if (!patient.abhaVerified || !patient.abhaAddress) {
            throw createServiceError('Patient does not have a verified ABHA address', 400, 'ABHA_NOT_VERIFIED');
        }

        const { HipLinkToken } = getModels();

        if (!forceRefresh) {
            const existingToken = await execOne(
                HipLinkToken,
                { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, status: 'READY' },
                { issuedAt: -1, updatedAt: -1 }
            );
            const existingNotExpired = Boolean(
                existingToken && (!existingToken.expiresAt || new Date(existingToken.expiresAt).getTime() > Date.now())
            );
            const mockTokenReusable = Boolean(
                isMockLinkTokenEnabled(config) &&
                existingToken &&
                existingToken.status === 'READY' &&
                existingNotExpired &&
                existingToken.tokenHash
            );
            const existingUsable = Boolean(
                existingToken &&
                ((typeof existingToken.isUsable === 'function' && existingToken.isUsable()) || mockTokenReusable)
            );
            if (existingUsable) {
                return {
                    reused: true,
                    status: 'READY',
                    tokenStatus: 'READY',
                    issuedAt: existingToken.issuedAt || null,
                    expiresAt: existingToken.expiresAt || null,
                    abhaAddress: existingToken.abhaAddress || patient.abhaAddress,
                };
            }
        }

        const tokenPayload = {
            abhaNumber: patient.abhaNumber,
            abhaAddress: patient.abhaAddress,
            name: patient.name,
            gender: patient.gender,
            yearOfBirth: patient.yearOfBirth,
        };
        validateGenerateTokenPayload(tokenPayload);

        const requestId = idGenerator();

        if (isMockLinkTokenEnabled(config)) {
            const mockTtlDays = Number(HipLinkToken.DEFAULT_LINK_TOKEN_TTL_DAYS) || 180;
            const mockTtlMs = Number(HipLinkToken.DEFAULT_LINK_TOKEN_TTL_MS) || (mockTtlDays * 24 * 60 * 60 * 1000);
            const issuedAt = new Date();
            const expiresAt = new Date(issuedAt.getTime() + mockTtlMs);
            const mockPlainToken = `mock-abdm-link-token-${requestId}`;
            const tokenHash = crypto.createHash('sha256').update(mockPlainToken, 'utf8').digest('hex');

            let tokenEncrypted = null;
            try {
                tokenEncrypted = encryptToken(mockPlainToken);
            } catch (encErr) {
                console.warn(
                    '[ABDM-HIP LinkToken] [MOCK MODE] Skipping token encryption for local persistence:',
                    encErr.message
                );
            }

            await HipLinkToken.findOneAndUpdate(
                { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
                {
                    $set: {
                        hospitalId,
                        hipId: hospital.abdm.hipId,
                        patientId: patient.patientId,
                        patientModel: patient.patientModel,
                        abhaNumber: patient.abhaNumber || null,
                        abhaAddress: patient.abhaAddress,
                        requestId,
                        tokenHash,
                        tokenEncrypted,
                        encryptionVersion: 'v2',
                        issuedAt,
                        expiresAt,
                        revokedAt: null,
                        status: 'READY',
                        error: { code: null, message: null },
                    },
                },
                { upsert: true, new: true, setDefaultsOnInsert: true }
            );

            console.log(
                '[ABDM-HIP LinkToken] [MOCK MODE] Skipping outbound ABDM Sandbox generate-token call (ABDM_MOCK_LINK_TOKEN=true, NODE_ENV=%s)',
                String(process.env.NODE_ENV || 'development'),
                {
                    hospitalId: String(hospitalId),
                    hipId: hospital.abdm.hipId,
                    patientId: String(patient.patientId),
                    patientModel: patient.patientModel,
                    abhaAddress: patient.abhaAddress,
                    requestId,
                    issuedAt: issuedAt.toISOString(),
                    expiresAt: expiresAt.toISOString(),
                    mocked: true,
                }
            );

            return {
                reused: false,
                mocked: true,
                note: 'Local development mock link token returned (ABDM_MOCK_LINK_TOKEN=true); outbound ABDM Sandbox call skipped.',
                status: 'READY',
                tokenStatus: 'READY',
                token: mockPlainToken,
                linkToken: mockPlainToken,
                requestId,
                hipId: hospital.abdm.hipId,
                issuedAt: issuedAt.toISOString(),
                expiresAt: expiresAt.toISOString(),
                ttlDays: mockTtlDays,
                abhaAddress: patient.abhaAddress,
                abhaNumber: patient.abhaNumber,
            };
        }

        await HipLinkToken.findOneAndUpdate(
            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel },
            {
                $set: {
                    hospitalId,
                    hipId: hospital.abdm.hipId,
                    patientId: patient.patientId,
                    patientModel: patient.patientModel,
                    abhaNumber: patient.abhaNumber || null,
                    abhaAddress: patient.abhaAddress,
                    requestId,
                    tokenHash: null,
                    tokenEncrypted: null,
                    issuedAt: null,
                    expiresAt: null,
                    revokedAt: null,
                    status: 'PENDING',
                    error: { code: null, message: null },
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        try {
            await gateway.generateLinkToken({
                hipId: hospital.abdm.hipId,
                body: tokenPayload,
                requestId,
            });
        } catch (gwErr) {
            await HipLinkToken.findOneAndUpdate(
                { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, requestId },
                {
                    $set: {
                        status: 'FAILED',
                        error: {
                            code: gwErr.code || 'GATEWAY_ERROR',
                            message: String(gwErr.message || 'Gateway link-token request failed').slice(0, 300),
                        },
                    },
                }
            ).catch(() => {});
            throw gwErr;
        }

        return {
            reused: false,
            status: 'PENDING',
            tokenStatus: 'PENDING',
            requestId,
            issuedAt: null,
            expiresAt: null,
            abhaAddress: patient.abhaAddress,
        };
    }

    /**
     * Step 3: Callback handler for `/v3/hip/token/on-generate-token`.
     */
    async function handleOnGenerateToken({ hospitalId, hipId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        const abhaAddress = body.abhaAddress ? String(body.abhaAddress).toLowerCase().trim() : null;
        const plainToken = body.linkToken || body.token || null;
        const err = body.error || null;

        const { HipLinkToken } = getModels();
        let tokenDoc = corrRequestId
            ? await execOne(HipLinkToken, { hospitalId, requestId: corrRequestId })
            : null;
        if (!tokenDoc && abhaAddress) {
            tokenDoc = await execOne(HipLinkToken, { hospitalId, abhaAddress, status: 'PENDING' }, { updatedAt: -1 });
        }
        if (!tokenDoc) {
            return { handled: false, result: 'TOKEN_RECORD_NOT_FOUND' };
        }

        if (err || !plainToken) {
            tokenDoc.status = 'FAILED';
            tokenDoc.error = {
                code: normalizeAbdmErrorCode(err && err.code) || 'ABDM-1056',
                message: String((err && err.message) || 'No linkToken returned by ABDM gateway').slice(0, 300),
            };
            await tokenDoc.save();
            return { handled: true, status: 'FAILED', error: tokenDoc.error };
        }

        tokenDoc.encryptLinkToken(String(plainToken));
        if (hipId) tokenDoc.hipId = hipId;
        if (abhaAddress && !tokenDoc.abhaAddress) tokenDoc.abhaAddress = abhaAddress;
        await tokenDoc.save();

        return {
            handled: true,
            status: 'READY',
            expiresAt: tokenDoc.expiresAt,
            requestId: tokenDoc.requestId,
        };
    }

    /**
     * Step 4: Submit unlinked care contexts grouped by singular `hiType` to `/hip/v3/link/carecontext`.
     * Transitions care contexts ONLY to LINK_REQUESTED (never LINKED on HTTP 202).
     */
    async function linkCareContexts({
        hospitalId,
        patientId,
        patientModel = 'User',
        careContextRefs = null,
    } = {}) {
        if (!hospitalId || !patientId) {
            throw createServiceError('hospitalId and patientId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            throw createServiceError('ABDM is not enabled or HIP ID is missing for this facility', 409, 'ABDM_NOT_ENABLED');
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }
        if (!patient.abhaVerified || !patient.abhaAddress) {
            throw createServiceError('Patient does not have a verified ABHA address', 400, 'ABHA_NOT_VERIFIED');
        }

        const { HipLinkToken, HipCareContext } = getModels();
        const tokenDoc = await execOne(
            HipLinkToken,
            { hospitalId, patientId: patient.patientId, patientModel: patient.patientModel, status: 'READY' },
            { issuedAt: -1, updatedAt: -1 }
        );
        const mockCareContextLink = isMockCareContextLinkEnabled(config);
        const tokenNotExpired = Boolean(
            tokenDoc && (!tokenDoc.expiresAt || new Date(tokenDoc.expiresAt).getTime() > Date.now())
        );
        const mockUsable = Boolean(
            mockCareContextLink &&
            tokenDoc &&
            tokenDoc.status === 'READY' &&
            tokenNotExpired &&
            tokenDoc.tokenHash
        );
        const standardUsable = Boolean(
            tokenDoc && typeof tokenDoc.isUsable === 'function' && tokenDoc.isUsable()
        );

        if (!tokenDoc || (!standardUsable && !mockUsable)) {
            throw createServiceError(
                'Valid ABDM link token is required before linking care contexts; invoke generateLinkToken first',
                409,
                'LINK_TOKEN_REQUIRED'
            );
        }

        let decryptedLinkToken = standardUsable ? tokenDoc.decryptLinkToken() : null;
        if (!decryptedLinkToken && mockUsable) {
            decryptedLinkToken = `mock-abdm-link-token-${tokenDoc.requestId || 'local'}`;
        }
        if (!decryptedLinkToken) {
            throw createServiceError('Unable to decrypt ABDM link token', 409, 'LINK_TOKEN_REQUIRED');
        }

        const ccQuery = {
            hospitalId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
            linkStatus: { $in: ['CREATED', 'FAILED'] },
        };
        if (Array.isArray(careContextRefs) && careContextRefs.length > 0) {
            ccQuery.referenceNumber = { $in: careContextRefs.map((r) => String(r).trim()) };
        }

        const contexts = await execMany(HipCareContext, ccQuery, { recordDate: 1 });
        if (contexts.length === 0) {
            return {
                accepted: false,
                status: 'NO_CARE_CONTEXTS',
                requested: 0,
                careContextRefs: [],
            };
        }

        const patientGroups = groupCareContextsByHiType(contexts, patient.patientReference, patient.name);
        const body = {
            abhaNumber: patient.abhaNumber,
            abhaAddress: patient.abhaAddress,
            patient: patientGroups,
        };
        validateLinkCareContextPayload(body);

        const requestId = idGenerator();
        const sentRefs = contexts.map((c) => c.referenceNumber);

        if (isMockCareContextLinkEnabled(config)) {
            const now = new Date();
            await HipCareContext.updateMany(
                { hospitalId, referenceNumber: { $in: sentRefs } },
                {
                    $set: {
                        linkStatus: 'LINKED',
                        linkMethod: 'HIP_INITIATED',
                        linkedAt: now,
                        lastRequestId: requestId,
                        abhaAddress: patient.abhaAddress,
                        error: { code: null, message: null },
                    },
                }
            );

            tokenDoc.lastUsedAt = now;
            await tokenDoc.save();

            console.log(
                '[ABDM-HIP LinkCareContext] [MOCK MODE] Skipping outbound ABDM Sandbox link/carecontext call (NODE_ENV=%s)',
                String(process.env.NODE_ENV || 'development'),
                {
                    hospitalId: String(hospitalId),
                    hipId: hospital.abdm.hipId,
                    patientId: String(patient.patientId),
                    patientModel: patient.patientModel,
                    abhaAddress: patient.abhaAddress,
                    requestId,
                    linked: sentRefs.length,
                    careContextRefs: sentRefs,
                    linkedAt: now.toISOString(),
                    mocked: true,
                }
            );

            return {
                accepted: true,
                mocked: true,
                note: 'Local development mock care context linking completed; outbound ABDM Sandbox link call skipped.',
                status: 'LINKED',
                linkStatus: 'LINKED',
                linkMethod: 'HIP_INITIATED',
                linkedAt: now.toISOString(),
                requestId,
                requested: sentRefs.length,
                linked: sentRefs.length,
                careContextRefs: sentRefs,
            };
        }

        const gwRes = await gateway.linkCareContext({
            hipId: hospital.abdm.hipId,
            linkToken: decryptedLinkToken,
            body,
            requestId,
        });

        const sentRequestId = (gwRes && gwRes.requestId) || requestId;

        await HipCareContext.updateMany(
            { hospitalId, referenceNumber: { $in: sentRefs } },
            {
                $set: {
                    linkStatus: 'LINK_REQUESTED',
                    lastRequestId: sentRequestId,
                    abhaAddress: patient.abhaAddress,
                    error: { code: null, message: null },
                },
            }
        );

        tokenDoc.lastUsedAt = new Date();
        await tokenDoc.save();

        return {
            accepted: true,
            status: 'LINK_REQUESTED',
            requestId: sentRequestId,
            requested: sentRefs.length,
            careContextRefs: sentRefs,
        };
    }

    /**
     * Step 5: Callback handler for `/v3/link/on_carecontext`.
     * Strictly tenant-scoped by `{ hospitalId, lastRequestId }`.
     */
    async function handleOnCareContextLinked({ hospitalId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        if (!corrRequestId) {
            return { handled: false, result: 'MISSING_CORRELATION_ID', updated: 0 };
        }

        const { HipCareContext, HipLinkToken } = getModels();
        const matchedContexts = await execMany(HipCareContext, { hospitalId, lastRequestId: corrRequestId });
        if (matchedContexts.length === 0) {
            return { handled: true, result: 'NO_MATCHING_CONTEXTS', matched: 0, updated: 0 };
        }

        const errObj = body.error || null;
        const statusText = String(
            (body.acknowledgement && body.acknowledgement.status) || body.status || ''
        ).trim();
        const explicitFailure = !errObj && statusText && !/success|ok|accepted|linked/i.test(statusText);
        const now = new Date();

        if (!errObj && !explicitFailure) {
            const res = await HipCareContext.updateMany(
                { hospitalId, lastRequestId: corrRequestId },
                {
                    $set: {
                        linkStatus: 'LINKED',
                        linkMethod: 'HIP_INITIATED',
                        linkedAt: now,
                        error: { code: null, message: null },
                    },
                }
            );
            return {
                handled: true,
                result: 'LINKED',
                matched: matchedContexts.length,
                updated: (res && (res.modifiedCount ?? res.nModified)) || matchedContexts.length,
            };
        }

        const errCode = normalizeAbdmErrorCode(errObj && errObj.code) || 'ABDM-9999';
        const errMsg = String((errObj && errObj.message) || statusText || 'Care context linking failed').slice(0, 300);

        if (errCode === 'ABDM-1056') {
            for (const doc of matchedContexts) {
                doc.linkStatus = 'LINKED';
                doc.linkMethod = 'HIP_INITIATED';
                doc.linkedAt = doc.linkedAt || now;
                doc.error = { code: null, message: null };
                doc.metadata = {
                    ...(doc.metadata || {}),
                    reconciledFrom: 'ABDM-1056',
                    reconciledAt: now.toISOString(),
                };
                await doc.save();
            }
            return {
                handled: true,
                result: 'LINKED',
                reconciledFrom: 'ABDM-1056',
                matched: matchedContexts.length,
                updated: matchedContexts.length,
            };
        }

        if (errCode === 'ABDM-1026' || errCode === 'ABDM-1038') {
            const patientKeys = new Map();
            for (const c of matchedContexts) {
                patientKeys.set(`${c.patientId}:${c.patientModel}`, {
                    patientId: c.patientId,
                    patientModel: c.patientModel,
                });
            }
            for (const pKey of patientKeys.values()) {
                const tok = await execOne(
                    HipLinkToken,
                    {
                        hospitalId,
                        patientId: pKey.patientId,
                        patientModel: pKey.patientModel,
                        status: { $in: ['READY', 'PENDING'] },
                    },
                    { updatedAt: -1 }
                );
                if (tok) {
                    if (errCode === 'ABDM-1026') {
                        tok.status = 'EXPIRED';
                        tok.error = { code: 'ABDM-1026', message: errMsg };
                    } else {
                        tok.status = 'REVOKED';
                        tok.revokedAt = now;
                        tok.error = { code: 'ABDM-1038', message: errMsg };
                    }
                    await tok.save();
                }
            }
        }

        const failRes = await HipCareContext.updateMany(
            { hospitalId, lastRequestId: corrRequestId },
            {
                $set: {
                    linkStatus: 'FAILED',
                    error: { code: errCode, message: errMsg },
                },
            }
        );

        return {
            handled: true,
            result: 'FAILED',
            errorCode: errCode,
            matched: matchedContexts.length,
            updated: (failRes && (failRes.modifiedCount ?? failRes.nModified)) || matchedContexts.length,
        };
    }

    /**
     * Step 6A: Notify gateway when new clinical data is added to an existing LINKED care context.
     */
    async function notifyCareContextUpdated({ hospitalId, careContextReference, date } = {}) {
        if (!hospitalId || !careContextReference) {
            throw createServiceError('hospitalId and careContextReference are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            throw createServiceError('ABDM is not enabled or HIP ID is missing for this facility', 409, 'ABDM_NOT_ENABLED');
        }

        const { HipCareContext } = getModels();
        const cc = await execOne(HipCareContext, {
            hospitalId,
            referenceNumber: String(careContextReference).trim(),
        });
        if (!cc) {
            throw createServiceError('Care context not found for this facility', 404, 'CARE_CONTEXT_NOT_FOUND');
        }
        if (cc.linkStatus !== 'LINKED') {
            throw createServiceError('Care context must be LINKED before sending context/notify', 409, 'CARE_CONTEXT_NOT_LINKED');
        }

        let patient = null;
        if (!cc.abhaAddress) {
            patient = await patientResolver.resolvePatientById({
                hospitalId,
                patientId: cc.patientId,
                patientModel: cc.patientModel,
            });
        }
        const abhaAddress = cc.abhaAddress || (patient && patient.abhaAddress);
        if (!abhaAddress) {
            throw createServiceError('Patient ABHA address is missing on linked care context', 409, 'ABHA_ADDRESS_MISSING');
        }

        const requestId = idGenerator();
        const notifyBody = {
            notification: {
                patient: { id: abhaAddress },
                careContext: {
                    patientReference: cc.patientReference,
                    careContextReference: cc.referenceNumber,
                },
                hiTypes: [cc.hiType],
                date: formatAbdmTimestamp(date || new Date()),
                hip: { id: hospital.abdm.hipId },
            },
        };

        const gwRes = await gateway.notifyContextUpdated({
            hipId: hospital.abdm.hipId,
            body: notifyBody,
            requestId,
        });

        cc.lastNotifyRequestId = (gwRes && gwRes.requestId) || requestId;
        await cc.save();

        return {
            accepted: true,
            status: 'NOTIFY_REQUESTED',
            requestId: cc.lastNotifyRequestId,
            careContextReference: cc.referenceNumber,
        };
    }

    /**
     * Step 6B: Callback handler for `/v3/hip/links/context/on-notify`.
     */
    async function handleOnContextNotify({ hospitalId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        if (!corrRequestId) {
            return { handled: false, result: 'MISSING_CORRELATION_ID' };
        }

        const { HipCareContext } = getModels();
        const cc = await execOne(HipCareContext, { hospitalId, lastNotifyRequestId: corrRequestId });
        if (!cc) {
            return { handled: true, result: 'NO_MATCHING_CONTEXT' };
        }

        const errObj = body.error || null;
        const statusText = String(
            (body.acknowledgement && body.acknowledgement.status) || body.status || ''
        ).trim();
        const explicitFailure = !errObj && statusText && /error|fail/i.test(statusText);
        const failed = Boolean(errObj || explicitFailure);

        cc.metadata = {
            ...(cc.metadata || {}),
            lastContextNotify: {
                status: failed ? 'FAILED' : 'ACKNOWLEDGED',
                error: failed
                    ? {
                        code: normalizeAbdmErrorCode(errObj && errObj.code) || 'ABDM-9999',
                        message: String((errObj && errObj.message) || statusText || 'Notify failed').slice(0, 300),
                    }
                    : null,
                acknowledgedAt: new Date().toISOString(),
            },
        };
        await cc.save();

        return {
            handled: true,
            result: failed ? 'FAILED' : 'ACKNOWLEDGED',
            careContextReference: cc.referenceNumber,
        };
    }

    /**
     * Step 7A: Trigger ABDM SMS deep-link invitation (`POST /hip/v3/link/patient/links/sms/notify2`).
     */
    async function sendSmsDeepLink({ hospitalId, patientId, patientModel = 'User', careContextInfo, phoneNo = null, mobile = null } = {}) {
        if (!hospitalId || !patientId) {
            throw createServiceError('hospitalId and patientId are required', 400, 'VALIDATION_ERROR');
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            throw createServiceError('ABDM is not enabled or HIP ID is missing for this facility', 409, 'ABDM_NOT_ENABLED');
        }

        const patient = await patientResolver.resolvePatientById({ hospitalId, patientId, patientModel });
        if (!patient) {
            throw createServiceError('Patient not found within this facility', 404, 'PATIENT_NOT_FOUND');
        }

        const overrideRaw = (phoneNo !== undefined && phoneNo !== null && String(phoneNo).trim() !== '')
            ? phoneNo
            : mobile;
        const rawPhone = (overrideRaw !== undefined && overrideRaw !== null && String(overrideRaw).trim() !== '')
            ? overrideRaw
            : patient.phone;
        const phone10 = normalizeIndianMobile10(rawPhone);
        if (!phone10) {
            throw createServiceError(
                'Valid 10-digit Indian patient mobile number is required for SMS deep link',
                400,
                'PHONE_REQUIRED'
            );
        }

        const phoneE164 = `+91${phone10}`;
        const phoneNoMasked = maskMobileLast4(phone10);
        const safeCareContextInfo = sanitizeCareContextDisplay(careContextInfo || `${hospital.name} Health Records`);
        const requestId = idGenerator();

        const { HipSmsNotification } = getModels();

        if (isMockLinkTokenEnabled(config)) {
            const now = new Date();
            await HipSmsNotification.create({
                hospitalId,
                hipId: hospital.abdm.hipId,
                patientId: patient.patientId,
                patientModel: patient.patientModel,
                requestId,
                phoneNoMasked,
                careContextInfo: safeCareContextInfo,
                status: 'ACKNOWLEDGED',
                error: { code: null, message: null },
                notifiedAt: now,
            });

            console.log(
                '[ABDM-HIP SmsDeepLink] [MOCK MODE] Skipping outbound ABDM Sandbox sms/notify2 call (ABDM_MOCK_LINK_TOKEN=true, NODE_ENV=%s)',
                String(process.env.NODE_ENV || 'development'),
                {
                    hospitalId: String(hospitalId),
                    hipId: hospital.abdm.hipId,
                    patientId: String(patient.patientId),
                    patientModel: patient.patientModel,
                    requestId,
                    phoneNoMasked,
                    mocked: true,
                }
            );

            return {
                accepted: true,
                mocked: true,
                requestId,
                status: 'ACKNOWLEDGED',
                phoneNoMasked,
                message: 'SMS deep-link queued (Local Mock Mode)',
            };
        }

        const smsDoc = await HipSmsNotification.create({
            hospitalId,
            hipId: hospital.abdm.hipId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
            requestId,
            phoneNoMasked,
            careContextInfo: safeCareContextInfo,
            status: 'REQUESTED',
            notifiedAt: new Date(),
        });

        let gwRes = null;
        try {
            gwRes = await gateway.sendSmsNotify({
                hipId: hospital.abdm.hipId,
                requestId,
                body: {
                    notification: {
                        phoneNo: phoneE164,
                        hip: {
                            id: hospital.abdm.hipId,
                            name: hospital.name,
                        },
                    },
                },
            });
        } catch (gwErr) {
            const d = gwErr && gwErr.response && gwErr.response.data;
            const errCode = (d && typeof d === 'object' && ((d.error && d.error.code) || d.code))
                || (gwErr && (gwErr.abdmCode || gwErr.code))
                || 'ABDM_GATEWAY_ERROR';
            const errMsg = extractGatewayErrorMessage(gwErr) || 'SMS deep-link gateway request failed';
            smsDoc.status = 'FAILED';
            smsDoc.error = {
                code: String(errCode).slice(0, 64),
                message: String(errMsg).slice(0, 300),
            };
            smsDoc.notifiedAt = new Date();
            try {
                await smsDoc.save();
            } catch (_) {
                // Preserve original gateway error if DB status update fails
            }
            throw gwErr;
        }

        if (gwRes && gwRes.mocked) {
            smsDoc.status = 'ACKNOWLEDGED';
            smsDoc.error = { code: null, message: null };
            smsDoc.notifiedAt = new Date();
            await smsDoc.save();
            return {
                accepted: true,
                mocked: true,
                requestId,
                status: 'ACKNOWLEDGED',
                phoneNoMasked,
                message: 'SMS deep-link queued (Local Mock Mode)',
            };
        }

        return {
            accepted: true,
            requestId,
            status: smsDoc.status,
            phoneNoMasked,
        };
    }

    /**
     * Step 7B: Callback handler for `/v3/hip/patients/sms/on-notify`.
     */
    async function handleOnSmsNotify({ hospitalId, payload } = {}) {
        if (!hospitalId) throw createServiceError('hospitalId is required for callback handling', 400, 'VALIDATION_ERROR');
        const body = payload || {};
        const corrRequestId = extractCallbackCorrRequestId(body);
        if (!corrRequestId) {
            return { handled: false, result: 'MISSING_CORRELATION_ID' };
        }

        const { HipSmsNotification } = getModels();
        const smsDoc = await execOne(HipSmsNotification, { hospitalId, requestId: corrRequestId });
        if (!smsDoc) {
            return { handled: true, result: 'NO_MATCHING_NOTIFICATION' };
        }

        const errObj = body.error || null;
        const statusText = String(
            (body.acknowledgement && body.acknowledgement.status) || body.status || ''
        ).trim();
        const explicitFailure = !errObj && statusText && /error|fail/i.test(statusText);

        if (errObj || explicitFailure) {
            smsDoc.status = 'FAILED';
            smsDoc.error = {
                code: normalizeAbdmErrorCode(errObj && errObj.code) || 'ABDM-9999',
                message: String((errObj && errObj.message) || statusText || 'SMS deep-link notification failed').slice(0, 300),
            };
        } else {
            smsDoc.status = 'ACKNOWLEDGED';
            smsDoc.error = { code: null, message: null };
        }
        smsDoc.notifiedAt = new Date();
        await smsDoc.save();

        return {
            handled: true,
            result: smsDoc.status,
            requestId: corrRequestId,
        };
    }

    return {
        createOrUpsertCareContext,
        generateLinkToken,
        handleOnGenerateToken,
        linkCareContexts,
        handleOnCareContextLinked,
        notifyCareContextUpdated,
        handleOnContextNotify,
        sendSmsDeepLink,
        handleOnSmsNotify,
    };
}

const defaultService = createHipLinkingService();

module.exports = {
    createHipLinkingService,
    ...defaultService,
};
