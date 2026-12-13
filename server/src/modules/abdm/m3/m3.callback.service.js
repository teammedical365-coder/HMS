'use strict';
/**
 * m3.callback.service.js — Asynchronous HIU Gateway callback handlers & secure HIP data-push envelope intake.
 *
 * Security invariants:
 * - Tenant (hospitalId) is ALWAYS resolved from persisted M3 Master-DB records (requestId, consentRequestId,
 *   consentId, transactionId) — never trusted from unverified request body fields alone.
 * - Cross-verifies X-HIU-ID against persisted record hiuId when both exist.
 * - M3-E Fidelius Decryption Boundary: verifies peer data-push envelope AEAD/MD5 into encrypted
 *   M3E_VERIFIED_PLAINTEXT_BOUNDARY_V1 storage while stopping strictly before M3-F FHIR parsing
 *   or AbdmM3RetrievedRecord persistence.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const AbdmM3ConsentRequest = require('../../../models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../../../models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../../../models/abdmM3HealthInfoRequest.model');
const AbdmM3DataPushTxn = require('../../../models/abdmM3DataPushTxn.model');
const AbdmM3RetrievedRecord = require('../../../models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../../../models/abdmM3AuditEvent.model');
const Hospital = require('../../../models/hospital.model');
const abdmClient = require('../abdm.client');
const abdmRedisStore = require('../abdm.redisStore');
const m3Config = require('./m3.config');
const m3DataFlow = require('./m3.dataflow.service');
const m3Gateway = require('./m3.gateway.service');
const m3Validation = require('./m3.validation');

const TERMINAL_CONSENT_STATES = new Set(['GRANTED', 'DENIED', 'EXPIRED', 'REVOKED']);
const ACTIVE_DATAFLOW_STATUSES = new Set(['REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'PARTIAL_RECEIVED']);
const ALLOWED_DATA_PUSH_ALGORITHMS = Object.freeze(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256']);
const COMPACT_JWT_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DATA_PUSH_AUTH_SYMBOL = Symbol('M3DataPushVerifiedAuth');

let joseMod = null;
let cachedDataPushJwksUrl = null;
let cachedDataPushJwks = null;
let lastDataPushJwksResetAt = 0;
const lastDataPushKidRefreshAt = new Map();
const importedDataPushPemKeys = new Map();
// Bounded opt-in single-use JWT ID replay cache (used when ABDM_M3_DATA_PUSH_ENFORCE_JTI=true)
const MAX_JTI_CACHE_SIZE = 5000;
const dataPushJtiReplayCache = new Map();

function pruneDataPushJtiCache(nowMs = Date.now()) {
    for (const [key, expMs] of dataPushJtiReplayCache.entries()) {
        if (expMs <= nowMs) dataPushJtiReplayCache.delete(key);
    }
    while (dataPushJtiReplayCache.size >= MAX_JTI_CACHE_SIZE) {
        const oldestKey = dataPushJtiReplayCache.keys().next().value;
        if (oldestKey === undefined) break;
        dataPushJtiReplayCache.delete(oldestKey);
    }
}

async function getJose() {
    if (!joseMod) joseMod = await import('jose');
    return joseMod;
}

async function buildDataPushRemoteJwks(jwksUrl, forceReset = false) {
    const crypto = require('crypto');
    const abdmConfig = require('../abdm.config');
    const jose = await getJose();
    abdmClient.assertOutboundAllowed(jwksUrl, { method: 'GET', operation: 'm3DataPushJwksFetch' });
    if (forceReset || !cachedDataPushJwks || cachedDataPushJwksUrl !== jwksUrl) {
        cachedDataPushJwksUrl = jwksUrl;
        const options = {
            cooldownDuration: 30000,
            cacheMaxAge: 600000,
            timeoutDuration: 8000,
        };
        if (jwksUrl.includes('abdm.gov.in')) {
            try {
                if (abdmClient.isConfigured()) {
                    const gwToken = await abdmClient.getGatewayToken();
                    if (gwToken) options.headers = { Authorization: `Bearer ${gwToken}` };
                }
            } catch (err) {
                if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                    throw err;
                }
            }
            if (jose.customFetch) {
                options[jose.customFetch] = async (fetchUrl, fetchInit = {}) => {
                    const hdrs = new Headers(fetchInit.headers || {});
                    hdrs.set('REQUEST-ID', crypto.randomUUID());
                    hdrs.set('TIMESTAMP', new Date().toISOString());
                    hdrs.set('X-CM-ID', abdmConfig.xCmId || 'sbx');
                    if (abdmClient.isConfigured()) {
                        try {
                            const freshTok = await abdmClient.getGatewayToken();
                            if (freshTok) hdrs.set('Authorization', `Bearer ${freshTok}`);
                        } catch (_) {}
                    }
                    return fetch(fetchUrl, { ...fetchInit, headers: hdrs });
                };
            }
        }
        cachedDataPushJwks = jose.createRemoteJWKSet(new URL(jwksUrl), options);
    }
    return cachedDataPushJwks;
}

async function getDataPushPublicKeyMaterial(authCfg, alg) {
    const jose = await getJose();
    if (authCfg.jwksUrl) {
        return { kind: 'jwks', key: await buildDataPushRemoteJwks(authCfg.jwksUrl, false) };
    }
    if (authCfg.publicKeyPem) {
        try {
            crypto.createPublicKey(authCfg.publicKeyPem);
        } catch (_) {
            throw createCallbackError('Invalid ABDM_M3_DATA_PUSH_PUBLIC_KEY PEM configuration', {
                status: 503,
                code: 'DATA_PUSH_AUTH_MISCONFIGURED',
            });
        }
        const cacheKey = `${alg}:${authCfg.publicKeyPem}`;
        let imported = importedDataPushPemKeys.get(cacheKey);
        if (!imported) {
            if (importedDataPushPemKeys.size >= 24) importedDataPushPemKeys.clear();
            try {
                imported = await jose.importSPKI(authCfg.publicKeyPem, alg);
            } catch (_) {
                throw createCallbackError('Authorization Bearer JWT algorithm does not match configured peer verification key', {
                    status: 401,
                    code: 'INVALID_DATA_PUSH_TOKEN',
                });
            }
            importedDataPushPemKeys.set(cacheKey, imported);
        }
        return { kind: 'pem', key: imported };
    }
    throw createCallbackError(
        'Unresolved peer HIP data-push authentication protocol dependency: configure ABDM_M3_DATA_PUSH_JWKS_URL or ABDM_M3_DATA_PUSH_PUBLIC_KEY',
        { status: 503, code: 'DATA_PUSH_AUTH_UNCONFIGURED' }
    );
}

/**
 * Cryptographically verify incoming peer HIP -> HIU Authorization Bearer JWT.
 * - Rejects missing headers, length-only/arbitrary strings, unsigned JWTs, and HMAC/unsupported algs.
 * - Uses dedicated data-push JWKS / public key config (never falls back blindly to callback audience/keys).
 * - Fails closed (503) if trusted peer verification keys are not configured.
 */
async function verifyDataPushBearerToken(rawAuthHeader) {
    const authHeader = String(rawAuthHeader || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
        throw createCallbackError('Missing Authorization Bearer JWT token for peer data push', {
            status: 401,
            code: 'MISSING_DATA_PUSH_AUTH',
        });
    }
    if (!COMPACT_JWT_REGEX.test(token)) {
        throw createCallbackError('Invalid Authorization Bearer token format for peer data push', {
            status: 401,
            code: 'INVALID_DATA_PUSH_TOKEN_FORMAT',
        });
    }

    const jose = await getJose();
    let header;
    try {
        header = jose.decodeProtectedHeader(token);
    } catch (_) {
        throw createCallbackError('Malformed Authorization Bearer JWT header for peer data push', {
            status: 401,
            code: 'INVALID_DATA_PUSH_TOKEN_FORMAT',
        });
    }
    if (!header || typeof header.alg !== 'string' || !ALLOWED_DATA_PUSH_ALGORITHMS.includes(header.alg)) {
        throw createCallbackError('Unsupported or missing JWT signing algorithm for peer data push', {
            status: 401,
            code: 'UNSUPPORTED_DATA_PUSH_TOKEN_ALG',
        });
    }

    const authCfg = m3Config.resolveDataPushAuthConfig();
    if ((authCfg.jwksConfigured && !authCfg.jwksValid) || (authCfg.pemConfigured && !authCfg.pemValid)) {
        throw createCallbackError(
            authCfg.jwksReason || authCfg.pemReason || 'Invalid ABDM peer data-push verification key configuration',
            { status: 503, code: 'DATA_PUSH_AUTH_MISCONFIGURED' }
        );
    }
    if (!authCfg.configured) {
        throw createCallbackError(
            'Peer HIP data-push JWT verification is unconfigured (set ABDM_M3_DATA_PUSH_JWKS_URL or ABDM_M3_DATA_PUSH_PUBLIC_KEY)',
            { status: 503, code: 'DATA_PUSH_AUTH_UNCONFIGURED' }
        );
    }
    if (authCfg.isStrictNonTest && !authCfg.strictValid) {
        throw createCallbackError(
            `Peer HIP data-push JWT trust configuration incomplete for non-test environment (missing: ${authCfg.missingStrictFields.join(', ')})`,
            { status: 503, code: 'DATA_PUSH_AUTH_UNCONFIGURED' }
        );
    }

    const verifyOptions = {
        algorithms: ALLOWED_DATA_PUSH_ALGORITHMS,
        clockTolerance: 60,
        requiredClaims: authCfg.isStrictNonTest ? ['exp', 'iss', 'aud'] : ['exp'],
    };
    if (authCfg.issuers.length === 1) {
        verifyOptions.issuer = authCfg.issuers[0];
    } else if (authCfg.issuers.length > 1) {
        verifyOptions.issuer = authCfg.issuers;
    }
    if (authCfg.audience) {
        verifyOptions.audience = authCfg.audience;
    }

    let keySource;
    try {
        keySource = await getDataPushPublicKeyMaterial(authCfg, header.alg);
    } catch (keyErr) {
        if (keyErr && (keyErr.isOutboundBlocked || keyErr.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
            throw createCallbackError(keyErr.message || 'LOCAL_ABDM_OUTBOUND_BLOCKED', {
                status: 503,
                code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
            });
        }
        if (keyErr && keyErr.status) throw keyErr;
        throw createCallbackError('Invalid peer HIP verification key configuration', {
            status: 503,
            code: 'DATA_PUSH_AUTH_MISCONFIGURED',
        });
    }

    let verified;
    try {
        verified = await jose.jwtVerify(token, keySource.key, verifyOptions);
    } catch (sigErr) {
        if (sigErr && (sigErr.isOutboundBlocked || sigErr.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
            throw createCallbackError(sigErr.message || 'LOCAL_ABDM_OUTBOUND_BLOCKED', {
                status: 503,
                code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
            });
        }
        const isUnknownKid = Boolean(keySource.kind === 'jwks' && sigErr && sigErr.code === 'ERR_JWKS_NO_MATCHING_KEY');
        if (isUnknownKid) {
            const kidKey = header.kid ? String(header.kid) : '__default__';
            const now = Date.now();
            const prevKidRefresh = lastDataPushKidRefreshAt.get(kidKey) || 0;
            if (now - prevKidRefresh > 15000 && now - lastDataPushJwksResetAt > 2000) {
                lastDataPushJwksResetAt = now;
                if (lastDataPushKidRefreshAt.size >= 50) lastDataPushKidRefreshAt.clear();
                lastDataPushKidRefreshAt.set(kidKey, now);
                try {
                    const refreshedSet = await buildDataPushRemoteJwks(authCfg.jwksUrl, true);
                    verified = await jose.jwtVerify(token, refreshedSet, verifyOptions);
                } catch (refreshErr) {
                    if (refreshErr && (refreshErr.isOutboundBlocked || refreshErr.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                        throw createCallbackError(refreshErr.message || 'LOCAL_ABDM_OUTBOUND_BLOCKED', {
                            status: 503,
                            code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
                        });
                    }
                    throw createCallbackError('Invalid or expired Authorization Bearer JWT for peer data push', {
                        status: 401,
                        code: 'INVALID_DATA_PUSH_TOKEN',
                    });
                }
            } else {
                throw createCallbackError('Invalid or expired Authorization Bearer JWT for peer data push', {
                    status: 401,
                    code: 'INVALID_DATA_PUSH_TOKEN',
                });
            }
        } else {
            throw createCallbackError('Invalid or expired Authorization Bearer JWT for peer data push', {
                status: 401,
                code: 'INVALID_DATA_PUSH_TOKEN',
            });
        }
    }

    if (!verified || !verified.payload || typeof verified.payload.exp !== 'number') {
        throw createCallbackError('Data push Bearer JWT missing required exp claim', {
            status: 401,
            code: 'INVALID_DATA_PUSH_TOKEN',
        });
    }

    const explicitClientIds = [
        trimOrNull(verified.payload.clientId, 128),
        trimOrNull(verified.payload.azp, 128),
    ].filter(Boolean);
    const fallbackSub = trimOrNull(verified.payload.sub, 128);
    const tokenClientId = explicitClientIds[0] || fallbackSub;
    const hasAllowedClients = Array.isArray(authCfg.allowedClients) && authCfg.allowedClients.length > 0;
    if (authCfg.isStrictNonTest && !hasAllowedClients) {
        throw createCallbackError('Peer HIP data-push allowed client list is unconfigured', {
            status: 503,
            code: 'DATA_PUSH_AUTH_UNCONFIGURED',
        });
    }
    if (hasAllowedClients) {
        const hasUnauthorizedExplicitClaim = explicitClientIds.some((cid) => !authCfg.allowedClients.includes(cid));
        if (!tokenClientId || hasUnauthorizedExplicitClaim || !authCfg.allowedClients.includes(tokenClientId)) {
            throw createCallbackError('Data push Bearer JWT client identifier is not authorized in ABDM_M3_DATA_PUSH_ALLOWED_CLIENTS', {
                status: 403,
                code: 'DATA_PUSH_CLIENT_FORBIDDEN',
            });
        }
    }

    // Opt-in single-use jti replay deduplication (enabled when ABDM_M3_DATA_PUSH_ENFORCE_JTI=true after Sandbox confirmation)
    const tokenJti = trimOrNull(verified.payload.jti, 128);
    let jtiReplayMode = 'DISABLED';
    if (authCfg.enforceSingleUseJti) {
        if (!tokenJti) {
            throw createCallbackError('Data push Bearer JWT missing required jti claim under single-use JTI mode', {
                status: 401,
                code: 'INVALID_DATA_PUSH_TOKEN',
            });
        }
        const nowMs = Date.now();
        const ttlMs = Math.max(60000, verified.payload.exp * 1000 + 60000 - nowMs);
        const jtiDigestKey = crypto.createHash('sha256').update(tokenJti).digest('hex');

        if (abdmRedisStore.isRedisConfigured()) {
            let claimed;
            try {
                claimed = await abdmRedisStore.acquireReplayNonce({
                    namespace: 'm3:jti',
                    key: jtiDigestKey,
                    ttlMs,
                    value: String(verified.payload.exp),
                });
            } catch (_) {
                throw createCallbackError('Cluster-safe Redis JTI replay protection store is unavailable', {
                    status: 503,
                    code: 'DATA_PUSH_REPLAY_STORE_UNAVAILABLE',
                });
            }
            if (!claimed || !claimed.acquired) {
                throw createCallbackError('Replayed peer data-push Bearer JWT jti detected', {
                    status: 401,
                    code: 'DATA_PUSH_TOKEN_REPLAYED',
                });
            }
            jtiReplayMode = 'REDIS_CLUSTER';
        } else if (abdmRedisStore.isMultiInstanceCluster()) {
            // Fail closed in multi-instance PM2/cluster mode when shared Redis replay store is absent
            throw createCallbackError('Shared Redis JTI replay store is required in multi-instance cluster mode', {
                status: 503,
                code: 'DATA_PUSH_REPLAY_STORE_UNAVAILABLE',
            });
        } else {
            pruneDataPushJtiCache(nowMs);
            const existingExpMs = dataPushJtiReplayCache.get(tokenJti);
            if (existingExpMs && existingExpMs > nowMs) {
                throw createCallbackError('Replayed peer data-push Bearer JWT jti detected', {
                    status: 401,
                    code: 'DATA_PUSH_TOKEN_REPLAYED',
                });
            }
            dataPushJtiReplayCache.set(tokenJti, Math.max(nowMs + 60000, verified.payload.exp * 1000 + 60000));
            jtiReplayMode = 'SINGLE_INSTANCE_MEMORY';
        }
    }

    const result = {
        [DATA_PUSH_AUTH_SYMBOL]: true,
        sub: verified.payload.sub || null,
        iss: verified.payload.iss || null,
        aud: verified.payload.aud || null,
        clientId: tokenClientId || null,
        jti: tokenJti || null,
        jtiReplayMode,
        exp: verified.payload.exp,
    };
    return result;
}

function hasLiveOrMockedQuery(Model, methodName) {
    if (!Model || typeof Model[methodName] !== 'function') return false;
    if (mongoose.connection && mongoose.connection.readyState === 1) return true;
    return Model[methodName] !== mongoose.Model[methodName];
}

async function purgeKeyVaultForHiReq({ hospitalId, healthInfoRequestId, reason = 'CONSENT_TERMINATED' }) {
    if (!hospitalId || !healthInfoRequestId) return;
    if (!hasLiveOrMockedQuery(AbdmM3DataPushTxn, 'updateMany')) return;
    await AbdmM3DataPushTxn.updateMany(
        {
            hospitalId,
            healthInfoRequestId,
            recordType: 'EPHEMERAL_KEY_VAULT',
            decryptionStatus: { $ne: 'PURGED' },
        },
        {
            $set: {
                ephemeralPrivateKeyEncrypted: null,
                receiverNonceEncrypted: null,
                decryptionStatus: 'PURGED',
                processingError: reason,
            },
        }
    ).catch(() => {});
}

async function purgeKeyVaultsForConsentIds({ hospitalId, consentIds = [], reason = 'CONSENT_TERMINATED' }) {
    const cleanIds = Array.isArray(consentIds) ? consentIds.filter(Boolean) : [];
    if (!hospitalId || cleanIds.length === 0) return;

    const purgeNow = new Date();
    if (hasLiveOrMockedQuery(AbdmM3HealthInfoRequest, 'find') && hasLiveOrMockedQuery(AbdmM3DataPushTxn, 'updateMany')) {
        const q = AbdmM3HealthInfoRequest.find({
            hospitalId,
            consentId: { $in: cleanIds },
        });
        const reqDocs = q && typeof q.select === 'function' ? await q.select('_id').lean() : await q;
        const reqIds = Array.isArray(reqDocs) ? reqDocs.map((d) => d && d._id).filter(Boolean) : [];
        if (reqIds.length > 0) {
            await AbdmM3DataPushTxn.updateMany(
                {
                    hospitalId,
                    healthInfoRequestId: { $in: reqIds },
                    recordType: { $in: ['EPHEMERAL_KEY_VAULT', 'DATA_PUSH_PAGE'] },
                    decryptionStatus: { $ne: 'PURGED' },
                },
                {
                    $set: {
                        ephemeralPrivateKeyEncrypted: null,
                        receiverNonceEncrypted: null,
                        encryptedPayloadVault: null,
                        decryptionStatus: 'PURGED',
                        processingError: reason,
                    },
                }
            ).catch(() => {});
        }
    }

    if (hasLiveOrMockedQuery(AbdmM3RetrievedRecord, 'updateMany')) {
        await AbdmM3RetrievedRecord.updateMany(
            {
                hospitalId,
                consentId: { $in: cleanIds },
                purgedAt: null,
            },
            {
                $set: {
                    encryptedFhirBundle: null,
                    checksumMd5: null,
                    fhirBundleId: null,
                    purgedAt: purgeNow,
                    purgeReason: reason,
                    summary: {
                        title: '',
                        documentCount: 0,
                        authorNames: [],
                        sectionTitles: [],
                        chiefComplaint: '',
                    },
                },
            }
        ).catch(() => {});
    }
}

function trimOrNull(v, max = 128) {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    return s ? s.slice(0, max) : null;
}

function createCallbackError(message, { status = 400, code = 'M3_CALLBACK_ERROR', unhandled = false } = {}) {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    err.unhandled = unhandled;
    return err;
}

/**
 * Safely extract sanitized X-HIU-ID from Express request headers or structured callback body fields.
 */
function extractSafeHiuId(req) {
    if (!req) return null;
    const headerVal = typeof req.get === 'function'
        ? req.get('X-HIU-ID')
        : (req.headers && (req.headers['x-hiu-id'] || req.headers['X-HIU-ID']));
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const candidate =
        headerVal ||
        body.hiuId ||
        (body.hiu && body.hiu.id) ||
        (body.metaData && body.metaData.hiuId) ||
        null;
    const cleaned = trimOrNull(candidate, 80);
    if (!cleaned) return null;
    // Allow standard facility/sandbox HIU identifier characters only
    return /^[a-zA-Z0-9._:-]{1,80}$/.test(cleaned) ? cleaned : null;
}

/**
 * Cross-verify incoming X-HIU-ID against persisted tenant record hiuId (fail closed on mismatch).
 */
async function assertHiuTenantConsistency({ record, hiuId, action }) {
    if (!record || !record.hospitalId) {
        throw createCallbackError('No matching persisted M3 tenant record found for callback correlation', {
            status: 404,
            code: 'UNKNOWN_M3_CORRELATION',
            unhandled: true,
        });
    }
    const incomingHiu = trimOrNull(hiuId, 80);
    const recordHiu = trimOrNull(record.hiuId || (record.hiu && record.hiu.id), 80);
    if (incomingHiu && recordHiu && incomingHiu.toLowerCase() !== recordHiu.toLowerCase()) {
        await AbdmM3AuditEvent.recordEvent({
            hospitalId: record.hospitalId,
            patientId: record.patientId || null,
            patientModel: record.patientModel || 'User',
            action: `${action}_REJECTED`,
            consentRequestId: record.consentRequestId || null,
            consentId: record.consentId || null,
            transactionId: record.transactionId || null,
            outcome: 'DENIED',
            reason: 'Incoming X-HIU-ID does not match persisted M3 tenant hiuId',
        }).catch(() => {});
        throw createCallbackError('X-HIU-ID mismatch against persisted M3 transaction', {
            status: 403,
            code: 'HIU_ID_TENANT_MISMATCH',
        });
    }
    return recordHiu || incomingHiu || '';
}

function safeRecordAudit(payload) {
    return AbdmM3AuditEvent.recordEvent(payload).catch(() => null);
}

/**
 * Gateway Callback 1: .../consent/v3/request/on-init
 * Binds gateway-assigned consentRequest.id onto persisted AbdmM3ConsentRequest via response.requestId.
 */
async function onConsentInit({ hiuId = null, body = {} } = {}) {
    const corrRequestId = trimOrNull(body.response && body.response.requestId);
    if (!corrRequestId) {
        throw createCallbackError('on-init callback missing response.requestId', { unhandled: true });
    }
    let reqDoc = await AbdmM3ConsentRequest.findOne({ requestId: corrRequestId });
    await assertHiuTenantConsistency({ record: reqDoc, hiuId, action: 'CONSENT_ON_INIT' });

    const now = new Date();
    const gatewayCrId = trimOrNull(body.consentRequest && body.consentRequest.id);
    const useAtomic = hasLiveOrMockedQuery(AbdmM3ConsentRequest, 'findOneAndUpdate');

    if (body.error || !gatewayCrId) {
        const errCode = trimOrNull(body.error && body.error.code, 64) || 'ON_INIT_ERROR';
        const errMsg = trimOrNull((body.error && body.error.message) || 'Consent request init rejected by gateway', 300);
        if (useAtomic) {
            const updated = await AbdmM3ConsentRequest.findOneAndUpdate(
                {
                    _id: reqDoc._id,
                    hospitalId: reqDoc.hospitalId,
                    status: { $in: m3Validation.getAllowedPredecessorsForConsentStatus('FAILED') },
                },
                {
                    $set: {
                        status: 'FAILED',
                        errorCode: errCode,
                        errorMessage: errMsg,
                        lastGatewayCallbackAt: now,
                    },
                },
                { new: true, runValidators: true }
            );
            if (updated) reqDoc = updated;
        } else {
            if (m3Validation.canTransitionConsentStatus(reqDoc.status, 'FAILED')) {
                reqDoc.status = 'FAILED';
                reqDoc.errorCode = errCode;
                reqDoc.errorMessage = errMsg;
            }
            reqDoc.lastGatewayCallbackAt = now;
            await reqDoc.save();
        }
    } else if (useAtomic) {
        const setFields = {
            status: 'REQUESTED',
            errorCode: null,
            errorMessage: null,
            lastGatewayCallbackAt: now,
        };
        if (!reqDoc.consentRequestId) setFields.consentRequestId = gatewayCrId;
        const updated = await AbdmM3ConsentRequest.findOneAndUpdate(
            {
                _id: reqDoc._id,
                hospitalId: reqDoc.hospitalId,
                status: { $in: m3Validation.getAllowedPredecessorsForConsentStatus('REQUESTED') },
            },
            { $set: setFields },
            { new: true, runValidators: true }
        );
        if (updated) {
            reqDoc = updated;
        } else {
            const fallbackSet = { lastGatewayCallbackAt: now };
            if (!reqDoc.consentRequestId) fallbackSet.consentRequestId = gatewayCrId;
            await AbdmM3ConsentRequest.updateOne(
                { _id: reqDoc._id, hospitalId: reqDoc.hospitalId },
                { $set: fallbackSet }
            ).catch(() => {});
            if (!reqDoc.consentRequestId) reqDoc.consentRequestId = gatewayCrId;
        }
    } else {
        if (!reqDoc.consentRequestId) reqDoc.consentRequestId = gatewayCrId;
        if (m3Validation.canTransitionConsentStatus(reqDoc.status, 'REQUESTED')) {
            reqDoc.status = 'REQUESTED';
        }
        reqDoc.errorCode = null;
        reqDoc.errorMessage = null;
        reqDoc.lastGatewayCallbackAt = now;
        await reqDoc.save();
    }

    await safeRecordAudit({
        hospitalId: reqDoc.hospitalId,
        patientId: reqDoc.patientId || null,
        patientModel: reqDoc.patientModel || 'User',
        action: 'CONSENT_ON_INIT',
        consentRequestId: reqDoc.consentRequestId || null,
        outcome: body.error ? 'FAILURE' : 'SUCCESS',
        reason: reqDoc.errorMessage || 'Consent request initialized on ABDM gateway',
        metadata: { status: reqDoc.status },
    });

    return {
        result: reqDoc.status,
        hospitalId: reqDoc.hospitalId,
        consentRequestId: reqDoc.consentRequestId || null,
    };
}

/**
 * Gateway Callback 2: .../consent/v3/request/on-status
 */
async function onConsentStatus({ hiuId = null, body = {} } = {}) {
    const corrRequestId = trimOrNull(body.response && body.response.requestId);
    const gatewayCrId = trimOrNull(body.consentRequest && body.consentRequest.id);
    let reqDoc = null;
    if (corrRequestId) {
        reqDoc = await AbdmM3ConsentRequest.findOne({ requestId: corrRequestId });
    }
    if (!reqDoc && gatewayCrId) {
        reqDoc = await AbdmM3ConsentRequest.findOne({ consentRequestId: gatewayCrId });
    }
    await assertHiuTenantConsistency({ record: reqDoc, hiuId, action: 'CONSENT_ON_STATUS' });

    const now = new Date();
    const cr = body.consentRequest || {};
    const nextStatus = trimOrNull(cr.status, 32) ? String(cr.status).trim().toUpperCase() : null;
    const incomingArtefactIds = Array.isArray(cr.consentArtefacts)
        ? cr.consentArtefacts.map((a) => trimOrNull(a && a.id)).filter(Boolean)
        : [];
    const useAtomic = hasLiveOrMockedQuery(AbdmM3ConsentRequest, 'findOneAndUpdate');

    if (body.error) {
        const errCode = trimOrNull(body.error.code, 64) || 'ON_STATUS_ERROR';
        const errMsg = trimOrNull(body.error.message, 300);
        if (useAtomic) {
            const updated = await AbdmM3ConsentRequest.findOneAndUpdate(
                { _id: reqDoc._id, hospitalId: reqDoc.hospitalId },
                {
                    $set: {
                        errorCode: errCode,
                        errorMessage: errMsg,
                        lastStatusSyncedAt: now,
                        lastGatewayCallbackAt: now,
                    },
                },
                { new: true, runValidators: true }
            );
            if (updated) reqDoc = updated;
        } else {
            reqDoc.errorCode = errCode;
            reqDoc.errorMessage = errMsg;
            reqDoc.lastStatusSyncedAt = now;
            reqDoc.lastGatewayCallbackAt = now;
            await reqDoc.save();
        }
    } else if (nextStatus && ['INITIATED', 'REQUESTED', ...TERMINAL_CONSENT_STATES, 'FAILED'].includes(nextStatus)) {
        if (useAtomic) {
            const updateDoc = {
                $set: {
                    lastStatusSyncedAt: now,
                    lastGatewayCallbackAt: now,
                },
            };
            if (body.timestamp && !Number.isNaN(new Date(body.timestamp).getTime())) {
                updateDoc.$set.lastGatewayTimestamp = new Date(body.timestamp);
            }
            if (nextStatus === 'GRANTED' && !reqDoc.grantedAt) updateDoc.$set.grantedAt = now;
            if (nextStatus === 'DENIED' && !reqDoc.deniedAt) updateDoc.$set.deniedAt = now;
            if (nextStatus === 'REVOKED' && !reqDoc.revokedAt) updateDoc.$set.revokedAt = now;
            if (nextStatus === 'EXPIRED' && !reqDoc.expiredAt) updateDoc.$set.expiredAt = now;
            if (incomingArtefactIds.length > 0) {
                updateDoc.$addToSet = { artefactIds: { $each: incomingArtefactIds } };
            }
            const updated = await AbdmM3ConsentRequest.findOneAndUpdate(
                {
                    _id: reqDoc._id,
                    hospitalId: reqDoc.hospitalId,
                    status: { $in: m3Validation.getAllowedPredecessorsForConsentStatus(nextStatus) },
                },
                {
                    ...updateDoc,
                    $set: { ...updateDoc.$set, status: nextStatus },
                },
                { new: true, runValidators: true }
            );
            if (updated) {
                reqDoc = updated;
            } else {
                const timestampSyncSet = {
                    lastStatusSyncedAt: now,
                    lastGatewayCallbackAt: now,
                };
                if (body.timestamp && !Number.isNaN(new Date(body.timestamp).getTime())) {
                    timestampSyncSet.lastGatewayTimestamp = new Date(body.timestamp);
                }
                await AbdmM3ConsentRequest.updateOne(
                    { _id: reqDoc._id, hospitalId: reqDoc.hospitalId },
                    {
                        $set: timestampSyncSet,
                        ...(updateDoc.$addToSet ? { $addToSet: updateDoc.$addToSet } : {}),
                    }
                ).catch(() => {});
                const reloaded = await AbdmM3ConsentRequest.findOne({ _id: reqDoc._id, hospitalId: reqDoc.hospitalId });
                if (reloaded) {
                    reqDoc = reloaded;
                } else if (incomingArtefactIds.length > 0) {
                    reqDoc.artefactIds = [...new Set([...(reqDoc.artefactIds || []), ...incomingArtefactIds])];
                }
            }
        } else {
            if (m3Validation.canTransitionConsentStatus(reqDoc.status, nextStatus)) {
                reqDoc.status = nextStatus;
                if (nextStatus === 'GRANTED' && !reqDoc.grantedAt) reqDoc.grantedAt = now;
                if (nextStatus === 'DENIED' && !reqDoc.deniedAt) reqDoc.deniedAt = now;
                if (nextStatus === 'REVOKED' && !reqDoc.revokedAt) reqDoc.revokedAt = now;
                if (nextStatus === 'EXPIRED' && !reqDoc.expiredAt) reqDoc.expiredAt = now;
            }
            if (incomingArtefactIds.length > 0) {
                reqDoc.artefactIds = [...new Set([...(reqDoc.artefactIds || []), ...incomingArtefactIds])];
            }
            if (body.timestamp && !Number.isNaN(new Date(body.timestamp).getTime())) {
                reqDoc.lastGatewayTimestamp = new Date(body.timestamp);
            }
            reqDoc.lastStatusSyncedAt = now;
            reqDoc.lastGatewayCallbackAt = now;
            await reqDoc.save();
        }

        if (nextStatus === 'GRANTED' && incomingArtefactIds.length > 0 && !['REVOKED', 'EXPIRED', 'DENIED'].includes(reqDoc.status)) {
            const useAtomicArtUpsert = hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'findOneAndUpdate');
            const hospitalDoc = await Hospital.findOne({ _id: reqDoc.hospitalId }).select('_id abdm').lean().catch(() => null);
            const effectiveHiuId = trimOrNull(
                (hospitalDoc && hospitalDoc.abdm && (hospitalDoc.abdm.hiuId || hospitalDoc.abdm.hipId)) || reqDoc.hiuId
            );
            for (const cId of incomingArtefactIds) {
                try {
                    let artRecord = null;
                    if (useAtomicArtUpsert) {
                        artRecord = await AbdmM3ConsentArtefact.findOneAndUpdate(
                            {
                                hospitalId: reqDoc.hospitalId,
                                consentId: cId,
                                status: { $nin: ['REVOKED', 'EXPIRED', 'DENIED'] },
                                revokedAt: null,
                            },
                            {
                                $set: {
                                    status: 'GRANTED',
                                    revokedAt: null,
                                    lastNotifiedAt: now,
                                },
                                $setOnInsert: {
                                    hospitalId: reqDoc.hospitalId,
                                    clinicType: reqDoc.clinicType,
                                    patientId: reqDoc.patientId || null,
                                    patientModel: reqDoc.patientModel || 'User',
                                    consentRequestRef: reqDoc._id,
                                    consentRequestId: reqDoc.consentRequestId || gatewayCrId,
                                    consentId: cId,
                                    patientAbhaAddress: reqDoc.patientAbhaAddress,
                                    hiu: { id: reqDoc.hiuId },
                                    purpose: reqDoc.purpose,
                                    hiTypes: reqDoc.hiTypes,
                                    permission: reqDoc.permission,
                                    grantedAt: reqDoc.grantedAt || now,
                                },
                            },
                            { upsert: true, new: true }
                        );
                    } else {
                        artRecord = await AbdmM3ConsentArtefact.findOne({ hospitalId: reqDoc.hospitalId, consentId: cId });
                        if (!artRecord) {
                            artRecord = new AbdmM3ConsentArtefact({
                                hospitalId: reqDoc.hospitalId,
                                clinicType: reqDoc.clinicType,
                                patientId: reqDoc.patientId || null,
                                patientModel: reqDoc.patientModel || 'User',
                                consentRequestRef: reqDoc._id,
                                consentRequestId: reqDoc.consentRequestId || gatewayCrId,
                                consentId: cId,
                                patientAbhaAddress: reqDoc.patientAbhaAddress,
                                hiu: { id: reqDoc.hiuId },
                                purpose: reqDoc.purpose,
                                hiTypes: reqDoc.hiTypes,
                                permission: reqDoc.permission,
                                status: 'GRANTED',
                                grantedAt: reqDoc.grantedAt || now,
                                lastNotifiedAt: now,
                            });
                            await artRecord.save();
                        }
                    }

                    if (
                        artRecord &&
                        !artRecord.fetchedAt &&
                        effectiveHiuId &&
                        m3Config.isM3Enabled() &&
                        process.env.ABDM_M3_AUTO_FETCH_ON_GRANT !== 'false' &&
                        typeof m3Gateway.fetchConsentArtefact === 'function'
                    ) {
                        const fetchCorrId = crypto.randomUUID();
                        await m3Gateway.fetchConsentArtefact({
                            hiuId: effectiveHiuId,
                            consentId: cId,
                            correlationId: fetchCorrId,
                        }).catch(() => {});
                        if (hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'updateOne')) {
                            await AbdmM3ConsentArtefact.updateOne(
                                { hospitalId: reqDoc.hospitalId, consentId: cId },
                                { $set: { fetchRequestId: fetchCorrId } }
                            ).catch(() => {});
                        }
                    }
                } catch (err) {
                    if (!err || err.code !== 11000) {
                        // Non-fatal: manual Fetch Artefact remains available if polling hydration fails
                    }
                }
            }
        }

        if (['REVOKED', 'EXPIRED', 'DENIED'].includes(nextStatus)) {
            const initialIds = [...new Set([
                ...(Array.isArray(reqDoc.artefactIds) ? reqDoc.artefactIds : []),
                ...incomingArtefactIds,
            ].filter(Boolean))];
            const orParts = [];
            if (initialIds.length > 0) orParts.push({ consentId: { $in: initialIds } });
            if (reqDoc.consentRequestId) orParts.push({ consentRequestId: reqDoc.consentRequestId });
            const baseMatchFilter = orParts.length > 0
                ? { hospitalId: reqDoc.hospitalId, $or: orParts }
                : { hospitalId: reqDoc.hospitalId, consentId: '__NONE__' };

            const artefactUpdateFilter = nextStatus === 'REVOKED'
                ? baseMatchFilter
                : { ...baseMatchFilter, status: { $ne: 'REVOKED' }, revokedAt: null };
            const updateSet = { status: nextStatus, lastNotifiedAt: now };
            if (nextStatus === 'REVOKED') updateSet.revokedAt = now;
            if (nextStatus === 'EXPIRED') updateSet.expiredAt = now;
            if (nextStatus === 'DENIED') updateSet.deniedAt = now;
            await AbdmM3ConsentArtefact.updateMany(artefactUpdateFilter, { $set: updateSet });

            let affectedArtefacts = [];
            if (hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'find')) {
                const fq = AbdmM3ConsentArtefact.find(baseMatchFilter);
                affectedArtefacts = fq && typeof fq.select === 'function'
                    ? await fq.select('consentId').lean()
                    : await fq;
            }
            const cIds = [...new Set([
                ...initialIds,
                ...(Array.isArray(affectedArtefacts) ? affectedArtefacts.map((a) => a && a.consentId).filter(Boolean) : []),
            ])];

            if (cIds.length > 0) {
                await AbdmM3HealthInfoRequest.updateMany(
                    {
                        hospitalId: reqDoc.hospitalId,
                        consentId: { $in: cIds },
                        status: { $in: ['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED', 'RECEIVED'] },
                    },
                    {
                        $set: {
                            status: 'FAILED',
                            errorCode: `CONSENT_${nextStatus}`,
                            errorMessage: `Governing consent request transitioned to ${nextStatus}`,
                        },
                    }
                );
                await purgeKeyVaultsForConsentIds({
                    hospitalId: reqDoc.hospitalId,
                    consentIds: cIds,
                    reason: `CONSENT_${nextStatus}`,
                });
            }
        }
    } else {
        reqDoc.lastStatusSyncedAt = now;
        reqDoc.lastGatewayCallbackAt = now;
        await reqDoc.save();
    }

    await safeRecordAudit({
        hospitalId: reqDoc.hospitalId,
        patientId: reqDoc.patientId || null,
        patientModel: reqDoc.patientModel || 'User',
        action: 'CONSENT_ON_STATUS',
        consentRequestId: reqDoc.consentRequestId || null,
        outcome: body.error ? 'FAILURE' : 'SUCCESS',
        reason: reqDoc.errorMessage || `Consent status updated to ${reqDoc.status}`,
        metadata: { status: reqDoc.status, artefactCount: (reqDoc.artefactIds || []).length },
    });

    return { result: reqDoc.status, hospitalId: reqDoc.hospitalId, consentRequestId: reqDoc.consentRequestId || null };
}

/**
 * Gateway Callback 3: .../consent/v3/request/hiu/notify
 * Handles GRANTED, DENIED, EXPIRED, and REVOKED consent notifications, updates artefacts & fails closed in-flight transfers.
 */
async function onConsentHiuNotify({ hiuId = null, requestId = null, body = {}, autoAck = true } = {}) {
    const n = body.notification || {};
    const status = String(n.status || '').trim().toUpperCase();
    const consentRequestId = trimOrNull(n.consentRequestId);
    const artefacts = Array.isArray(n.consentArtefacts) ? n.consentArtefacts : [];
    const artefactIds = artefacts.map((a) => trimOrNull(a && a.id)).filter(Boolean);
    const fallbackConsentId = trimOrNull(n.consentId);
    if (fallbackConsentId && !artefactIds.includes(fallbackConsentId)) artefactIds.push(fallbackConsentId);

    const safeHiu = trimOrNull(hiuId, 80);
    let reqDoc = consentRequestId ? await AbdmM3ConsentRequest.findOne({ consentRequestId }) : null;
    let existingArtefact = null;
    if (!reqDoc && artefactIds.length > 0) {
        const scopedFilter = { consentId: artefactIds[0] };
        if (safeHiu) scopedFilter['hiu.id'] = safeHiu;
        existingArtefact = await AbdmM3ConsentArtefact.findOne(scopedFilter);
        if (!existingArtefact && safeHiu) {
            existingArtefact = await AbdmM3ConsentArtefact.findOne({ consentId: artefactIds[0] });
        }
        // Fallback correlation when Gateway notification omits n.consentRequestId (common on standalone REVOKED/EXPIRED alerts)
        if (existingArtefact) {
            if (existingArtefact.consentRequestRef) {
                reqDoc = await AbdmM3ConsentRequest.findOne({
                    _id: existingArtefact.consentRequestRef,
                    hospitalId: existingArtefact.hospitalId,
                });
            } else if (existingArtefact.consentRequestId) {
                reqDoc = await AbdmM3ConsentRequest.findOne({
                    consentRequestId: existingArtefact.consentRequestId,
                    hospitalId: existingArtefact.hospitalId,
                });
            }
        }
    }

    const anchorRecord = reqDoc || existingArtefact;
    const effectiveHiuId = await assertHiuTenantConsistency({
        record: anchorRecord,
        hiuId,
        action: 'CONSENT_HIU_NOTIFY',
    });

    const hospitalId = anchorRecord.hospitalId;
    const now = new Date();
    const gwTimestamp = (body.timestamp && !Number.isNaN(new Date(body.timestamp).getTime()))
        ? new Date(body.timestamp)
        : null;
    const statusTimestampPatch = {};
    if (status === 'GRANTED') statusTimestampPatch.grantedAt = now;
    if (status === 'DENIED') statusTimestampPatch.deniedAt = now;
    if (status === 'REVOKED') statusTimestampPatch.revokedAt = now;
    if (status === 'EXPIRED') statusTimestampPatch.expiredAt = now;

    if (reqDoc) {
        const priorStatus = reqDoc.status;
        const priorArtefactIds = Array.isArray(reqDoc.artefactIds) ? [...reqDoc.artefactIds] : [];
        const hasVersionEditChange = Boolean(
            priorStatus === 'GRANTED' &&
            status === 'GRANTED' &&
            artefactIds.length > 0 &&
            priorArtefactIds.length > 0 &&
            artefactIds.some((id) => !priorArtefactIds.includes(id))
        );
        const useAtomicReq = hasLiveOrMockedQuery(AbdmM3ConsentRequest, 'findOneAndUpdate');
        if (useAtomicReq) {
            const updateReq = { $set: { lastGatewayCallbackAt: now } };
            if (gwTimestamp) updateReq.$set.lastGatewayTimestamp = gwTimestamp;
            if (artefactIds.length > 0) {
                updateReq.$addToSet = { artefactIds: { $each: artefactIds } };
            }
            if (hasVersionEditChange) {
                updateReq.$inc = { version: 1 };
                updateReq.$push = {
                    previousVersions: {
                        version: reqDoc.version || 1,
                        modifiedAt: now,
                        status: priorStatus,
                        hiTypes: reqDoc.hiTypes || [],
                        permission: reqDoc.permission || null,
                        artefactIds: priorArtefactIds,
                        reason: 'PHR_CONSENT_MODIFIED_NOTIFY',
                    },
                };
            }
            if (TERMINAL_CONSENT_STATES.has(status) || status === 'FAILED') {
                const terminalSet = { ...updateReq.$set, status };
                if (status === 'GRANTED' && !reqDoc.grantedAt) terminalSet.grantedAt = now;
                if (status === 'DENIED' && !reqDoc.deniedAt) terminalSet.deniedAt = now;
                if (status === 'REVOKED' && !reqDoc.revokedAt) terminalSet.revokedAt = now;
                if (status === 'EXPIRED' && !reqDoc.expiredAt) terminalSet.expiredAt = now;
                const updated = await AbdmM3ConsentRequest.findOneAndUpdate(
                    {
                        _id: reqDoc._id,
                        hospitalId,
                        status: { $in: m3Validation.getAllowedPredecessorsForConsentStatus(status) },
                    },
                    {
                        ...updateReq,
                        $set: terminalSet,
                    },
                    { new: true, runValidators: true }
                );
                if (updated) {
                    reqDoc = updated;
                } else {
                    await AbdmM3ConsentRequest.updateOne(
                        { _id: reqDoc._id, hospitalId },
                        updateReq
                    ).catch(() => {});
                    // HIGH-CONC-01: Always reload authoritative DB state when atomic conditional update fails due to concurrent transition
                    const reloadedReq = await AbdmM3ConsentRequest.findOne({ _id: reqDoc._id, hospitalId });
                    if (reloadedReq) {
                        reqDoc = reloadedReq;
                    } else if (artefactIds.length > 0) {
                        reqDoc.artefactIds = [...new Set([...(reqDoc.artefactIds || []), ...artefactIds])];
                    }
                }
            } else {
                const updated = await AbdmM3ConsentRequest.findOneAndUpdate(
                    { _id: reqDoc._id, hospitalId },
                    updateReq,
                    { new: true, runValidators: true }
                );
                if (updated) {
                    reqDoc = updated;
                } else {
                    const reloadedReq = await AbdmM3ConsentRequest.findOne({ _id: reqDoc._id, hospitalId });
                    if (reloadedReq) reqDoc = reloadedReq;
                }
            }
        } else {
            if ((TERMINAL_CONSENT_STATES.has(status) || status === 'FAILED') &&
                m3Validation.canTransitionConsentStatus(reqDoc.status, status)) {
                reqDoc.status = status;
                if (status === 'GRANTED' && !reqDoc.grantedAt) reqDoc.grantedAt = now;
                if (status === 'DENIED' && !reqDoc.deniedAt) reqDoc.deniedAt = now;
                if (status === 'REVOKED' && !reqDoc.revokedAt) reqDoc.revokedAt = now;
                if (status === 'EXPIRED' && !reqDoc.expiredAt) reqDoc.expiredAt = now;
            }
            if (hasVersionEditChange) {
                reqDoc.previousVersions = Array.isArray(reqDoc.previousVersions) ? reqDoc.previousVersions : [];
                reqDoc.previousVersions.push({
                    version: reqDoc.version || 1,
                    modifiedAt: now,
                    status: priorStatus,
                    hiTypes: reqDoc.hiTypes || [],
                    permission: reqDoc.permission || null,
                    artefactIds: priorArtefactIds,
                    reason: 'PHR_CONSENT_MODIFIED_NOTIFY',
                });
                reqDoc.version = (reqDoc.version || 1) + 1;
            }
            if (artefactIds.length > 0) {
                reqDoc.artefactIds = [...new Set([...(reqDoc.artefactIds || []), ...artefactIds])];
            }
            if (gwTimestamp) reqDoc.lastGatewayTimestamp = gwTimestamp;
            reqDoc.lastGatewayCallbackAt = now;
            await reqDoc.save();
            const reloadedReq = await AbdmM3ConsentRequest.findOne({ _id: reqDoc._id, hospitalId });
            if (reloadedReq) reqDoc = reloadedReq;
        }
    }

    if (status === 'GRANTED' && reqDoc) {
        let reqAlreadyTerminal = ['REVOKED', 'EXPIRED', 'DENIED'].includes(reqDoc.status);
        if (!reqAlreadyTerminal) {
            const useAtomicArtUpsert = hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'findOneAndUpdate');
            for (const cId of artefactIds) {
                // Pre-upsert race barrier against concurrent REVOKED/EXPIRED/DENIED transitions
                const latestReqBefore = await AbdmM3ConsentRequest.findOne({ _id: reqDoc._id, hospitalId });
                if (latestReqBefore) reqDoc = latestReqBefore;
                if (['REVOKED', 'EXPIRED', 'DENIED'].includes(reqDoc.status)) {
                    reqAlreadyTerminal = true;
                    break;
                }

                try {
                    if (useAtomicArtUpsert) {
                        await AbdmM3ConsentArtefact.findOneAndUpdate(
                            {
                                hospitalId,
                                consentId: cId,
                                status: { $nin: ['REVOKED', 'EXPIRED', 'DENIED'] },
                                revokedAt: null,
                            },
                            {
                                $set: {
                                    status: 'GRANTED',
                                    revokedAt: null,
                                    lastNotifiedAt: now,
                                },
                                $setOnInsert: {
                                    hospitalId,
                                    clinicType: reqDoc.clinicType,
                                    patientId: reqDoc.patientId || null,
                                    patientModel: reqDoc.patientModel || 'User',
                                    consentRequestRef: reqDoc._id,
                                    consentRequestId: reqDoc.consentRequestId || consentRequestId,
                                    consentId: cId,
                                    grantedAt: now,
                                    patientAbhaAddress: reqDoc.patientAbhaAddress,
                                    hiu: { id: reqDoc.hiuId },
                                    purpose: reqDoc.purpose,
                                    hiTypes: reqDoc.hiTypes,
                                    permission: reqDoc.permission,
                                },
                            },
                            { upsert: true, new: true }
                        );
                    } else {
                        const curArt = await AbdmM3ConsentArtefact.findOne({ hospitalId, consentId: cId });
                        if (!curArt) {
                            const createdArt = new AbdmM3ConsentArtefact({
                                hospitalId,
                                clinicType: reqDoc.clinicType,
                                patientId: reqDoc.patientId || null,
                                patientModel: reqDoc.patientModel || 'User',
                                consentRequestRef: reqDoc._id,
                                consentRequestId: reqDoc.consentRequestId || consentRequestId,
                                consentId: cId,
                                patientAbhaAddress: reqDoc.patientAbhaAddress,
                                hiu: { id: reqDoc.hiuId },
                                purpose: reqDoc.purpose,
                                hiTypes: reqDoc.hiTypes,
                                permission: reqDoc.permission,
                                status: 'GRANTED',
                                revokedAt: null,
                                lastNotifiedAt: now,
                            });
                            await createdArt.save();
                        } else if (!['REVOKED', 'EXPIRED', 'DENIED'].includes(curArt.status) && !curArt.revokedAt) {
                            curArt.status = 'GRANTED';
                            curArt.lastNotifiedAt = now;
                            await curArt.save();
                        }
                    }
                } catch (upsertErr) {
                    // Out-of-order GRANTED collision with already REVOKED/EXPIRED/DENIED artefact is intentionally ignored
                    if (!upsertErr || upsertErr.code !== 11000) throw upsertErr;
                }

                // Post-upsert race barrier: if REVOKED/EXPIRED/DENIED landed between request update & artefact upsert, immediately demote & purge
                const latestReqAfter = await AbdmM3ConsentRequest.findOne({ _id: reqDoc._id, hospitalId });
                if (latestReqAfter && ['REVOKED', 'EXPIRED', 'DENIED'].includes(latestReqAfter.status)) {
                    const terminalStatus = latestReqAfter.status;
                    reqDoc = latestReqAfter;
                    reqAlreadyTerminal = true;
                    const demoteFilter = terminalStatus === 'REVOKED'
                        ? { hospitalId, consentId: cId }
                        : { hospitalId, consentId: cId, status: { $ne: 'REVOKED' }, revokedAt: null };
                    const demoteSet = { status: terminalStatus, lastNotifiedAt: now };
                    if (terminalStatus === 'REVOKED') demoteSet.revokedAt = now;
                    await AbdmM3ConsentArtefact.updateMany(demoteFilter, { $set: demoteSet });
                    await AbdmM3HealthInfoRequest.updateMany(
                        {
                            hospitalId,
                            consentId: cId,
                            status: { $in: ['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED', 'RECEIVED'] },
                        },
                        {
                            $set: {
                                status: 'FAILED',
                                errorCode: `CONSENT_${terminalStatus}`,
                                errorMessage: `Governing consent artefact transitioned concurrently to ${terminalStatus}`,
                            },
                        }
                    );
                    await purgeKeyVaultsForConsentIds({
                        hospitalId,
                        consentIds: [cId],
                        reason: `CONCURRENT_${terminalStatus}`,
                    });
                    break;
                }
            }
        }
    } else if (['REVOKED', 'EXPIRED', 'DENIED'].includes(status)) {
        const baseArtefactMatch = { hospitalId };
        if (artefactIds.length > 0 && consentRequestId) {
            baseArtefactMatch.$or = [{ consentId: { $in: artefactIds } }, { consentRequestId }];
        } else if (artefactIds.length > 0) {
            baseArtefactMatch.consentId = { $in: artefactIds };
        } else if (consentRequestId) {
            baseArtefactMatch.consentRequestId = consentRequestId;
        } else {
            baseArtefactMatch.consentId = '__NONE__';
        }
        const updateFilter = status === 'REVOKED'
            ? baseArtefactMatch
            : { ...baseArtefactMatch, status: { $ne: 'REVOKED' }, revokedAt: null };
        const updateSet = { status, lastNotifiedAt: now };
        if (status === 'REVOKED') updateSet.revokedAt = now;
        if (status === 'EXPIRED') updateSet.expiredAt = now;
        if (status === 'DENIED') updateSet.deniedAt = now;
        await AbdmM3ConsentArtefact.updateMany(updateFilter, { $set: updateSet });

        const fq = AbdmM3ConsentArtefact.find(baseArtefactMatch);
        const affectedArtefacts = fq && typeof fq.select === 'function' ? await fq.select('consentId').lean() : await fq;
        const revokedConsentIds = [...new Set([
            ...artefactIds,
            ...(Array.isArray(affectedArtefacts) ? affectedArtefacts : []).map((a) => a && a.consentId).filter(Boolean),
        ])];
        if (revokedConsentIds.length > 0) {
            // Fail closed any pending/in-flight health info requests referencing revoked/expired artefacts
            await AbdmM3HealthInfoRequest.updateMany(
                {
                    hospitalId,
                    consentId: { $in: revokedConsentIds },
                    status: { $in: ['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED', 'RECEIVED'] },
                },
                {
                    $set: {
                        status: 'FAILED',
                        errorCode: `CONSENT_${status}`,
                        errorMessage: `Governing consent artefact transitioned to ${status}`,
                    },
                }
            );
            await purgeKeyVaultsForConsentIds({
                hospitalId,
                consentIds: revokedConsentIds,
                reason: `CONSENT_${status}`,
            });
        }
    }

    await safeRecordAudit({
        hospitalId,
        patientId: anchorRecord.patientId || null,
        patientModel: anchorRecord.patientModel || 'User',
        action: 'CONSENT_HIU_NOTIFY',
        consentRequestId: consentRequestId || anchorRecord.consentRequestId || null,
        consentId: artefactIds[0] || null,
        outcome: 'SUCCESS',
        reason: `Consent notification processed (${status || 'UNKNOWN'})`,
        metadata: { status: status || 'UNKNOWN', artefactCount: artefactIds.length },
    });

    let ackResult = null;
    if (autoAck && requestId && artefactIds.length > 0 && effectiveHiuId) {
        ackResult = await m3Gateway.acknowledgeConsentHiuNotify({
            hiuId: effectiveHiuId,
            callbackRequestId: requestId,
            acknowledgement: artefactIds.map((cId) => ({ status: 'OK', consentId: cId })),
        });
    }

    // Best-effort auto-fetch of granted artefacts on real Gateway callbacks so careContexts & signatures hydrate immediately
    if (
        autoAck &&
        requestId &&
        status === 'GRANTED' &&
        artefactIds.length > 0 &&
        effectiveHiuId &&
        m3Config.isM3Enabled() &&
        process.env.ABDM_M3_AUTO_FETCH_ON_GRANT !== 'false'
    ) {
        for (const cId of artefactIds) {
            try {
                const fetchCorrId = crypto.randomUUID();
                await m3Gateway.fetchConsentArtefact({
                    hiuId: effectiveHiuId,
                    consentId: cId,
                    correlationId: fetchCorrId,
                });
                if (hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'updateOne')) {
                    await AbdmM3ConsentArtefact.updateOne(
                        { hospitalId, consentId: cId },
                        { $set: { fetchRequestId: fetchCorrId } }
                    ).catch(() => {});
                }
            } catch (_) {
                // Non-fatal: manual Fetch Artefact in dashboard remains available if auto-fetch fails
            }
        }
    }

    return {
        result: status || 'NOTIFIED',
        hospitalId,
        artefactIds,
        acknowledged: Boolean(ackResult),
    };
}

/**
 * Gateway Callback 4: .../consent/v3/on-fetch
 * Encrypts & persists signed consent artefact JSON via AbdmLinkToken vault.
 */
async function onConsentFetch({ hiuId = null, body = {} } = {}) {
    const corrRequestId = trimOrNull(body.response && body.response.requestId);
    const consentPayload = body.consent || {};
    const detail = consentPayload.consentDetail || consentPayload;
    const consentId = trimOrNull(detail.consentId || consentPayload.id || body.consentId);
    const consentRequestId = trimOrNull(detail.consentRequestId || consentPayload.consentRequestId);
    const safeHiu = trimOrNull(hiuId, 80);

    let reqDoc = consentRequestId
        ? await AbdmM3ConsentRequest.findOne({ consentRequestId })
        : null;

    let artefact = null;
    if (reqDoc && consentId) {
        artefact = await AbdmM3ConsentArtefact.findOne({ hospitalId: reqDoc.hospitalId, consentId });
    }
    if (!artefact && consentId) {
        const scopedByConsent = { consentId };
        if (reqDoc) scopedByConsent.hospitalId = reqDoc.hospitalId;
        else if (safeHiu) scopedByConsent['hiu.id'] = safeHiu;
        artefact = await AbdmM3ConsentArtefact.findOne(scopedByConsent);
        if (!artefact && !reqDoc && safeHiu) {
            artefact = await AbdmM3ConsentArtefact.findOne({ consentId });
        }
    }
    if (!artefact && corrRequestId) {
        const scopedByFetch = { fetchRequestId: corrRequestId };
        if (reqDoc) scopedByFetch.hospitalId = reqDoc.hospitalId;
        else if (safeHiu) scopedByFetch['hiu.id'] = safeHiu;
        artefact = await AbdmM3ConsentArtefact.findOne(scopedByFetch);
        if (!artefact && !reqDoc && safeHiu) {
            artefact = await AbdmM3ConsentArtefact.findOne({ fetchRequestId: corrRequestId });
        }
    }

    const anchorRecord = artefact || reqDoc;
    const effectiveHiuId = await assertHiuTenantConsistency({
        record: anchorRecord,
        hiuId,
        action: 'CONSENT_ON_FETCH',
    });

    if (!reqDoc && artefact) {
        if (artefact.consentRequestRef) {
            reqDoc = await AbdmM3ConsentRequest.findOne({ _id: artefact.consentRequestRef, hospitalId: artefact.hospitalId });
        } else if (artefact.consentRequestId) {
            reqDoc = await AbdmM3ConsentRequest.findOne({ consentRequestId: artefact.consentRequestId, hospitalId: artefact.hospitalId });
        }
    }
    const detailHiuId = trimOrNull(detail.hiu && detail.hiu.id, 80);
    if (detailHiuId && effectiveHiuId && detailHiuId.toLowerCase() !== effectiveHiuId.toLowerCase()) {
        await assertHiuTenantConsistency({
            record: anchorRecord,
            hiuId: detailHiuId,
            action: 'CONSENT_ON_FETCH',
        });
    }

    const hospitalId = anchorRecord.hospitalId;
    if (body.error || !consentId) {
        await safeRecordAudit({
            hospitalId,
            patientId: anchorRecord.patientId || null,
            patientModel: anchorRecord.patientModel || 'User',
            action: 'CONSENT_ON_FETCH',
            consentRequestId: consentRequestId || anchorRecord.consentRequestId || null,
            consentId: consentId || null,
            outcome: 'FAILURE',
            reason: trimOrNull(body.error && body.error.message, 300) || 'Consent artefact fetch failed',
        });
        return { result: 'FETCH_FAILED', hospitalId, consentId: consentId || null };
    }

    const mappedStatus = String(consentPayload.status || detail.status || (artefact && artefact.status) || 'GRANTED').trim().toUpperCase();
    const doc = artefact || new AbdmM3ConsentArtefact({
        hospitalId,
        clinicType: (reqDoc && reqDoc.clinicType) || 'hospital',
        patientId: (reqDoc && reqDoc.patientId) || null,
        patientModel: (reqDoc && reqDoc.patientModel) || 'User',
        consentRequestRef: (reqDoc && reqDoc._id) || null,
        consentRequestId: consentRequestId || (reqDoc && reqDoc.consentRequestId) || null,
        consentId,
        hiu: { id: effectiveHiuId || (detail.hiu && detail.hiu.id) || 'UNKNOWN_HIU' },
    });

    const nextStatus = m3Validation.CONSENT_ARTEFACT_STATUSES.includes(mappedStatus) ? mappedStatus : 'GRANTED';
    if (!artefact) {
        doc.status = nextStatus;
    } else if (['REVOKED', 'EXPIRED', 'DENIED'].includes(artefact.status) || artefact.revokedAt) {
        // Monotonic consent guard: out-of-order fetch/GRANTED must never revive REVOKED/EXPIRED/DENIED artefacts
        if (['REVOKED', 'EXPIRED', 'DENIED'].includes(nextStatus) && artefact.status !== 'REVOKED') {
            doc.status = nextStatus;
        }
    } else {
        doc.status = nextStatus;
    }
    if (doc.status === 'GRANTED' && !doc.grantedAt) doc.grantedAt = new Date();
    if (doc.status === 'REVOKED' && !doc.revokedAt) doc.revokedAt = new Date();
    if (doc.status === 'EXPIRED' && !doc.expiredAt) doc.expiredAt = new Date();
    if (doc.status === 'DENIED' && !doc.deniedAt) doc.deniedAt = new Date();

    const nowFetch = new Date();
    const sameHiTypesSet = (a = [], b = []) => {
        const sa = new Set(Array.isArray(a) ? a : []);
        const sb = new Set(Array.isArray(b) ? b : []);
        if (sa.size !== sb.size) return false;
        for (const t of sa) {
            if (!sb.has(t)) return false;
        }
        return true;
    };
    const isRefetchEdit = Boolean(artefact && artefact.fetchedAt);
    const hasPostGrantReplacement = Boolean(
        !isRefetchEdit &&
        reqDoc &&
        reqDoc.status === 'GRANTED' &&
        Array.isArray(reqDoc.artefactIds) &&
        reqDoc.artefactIds.length > 0 &&
        Array.isArray(reqDoc.previousVersions) &&
        reqDoc.previousVersions.some((pv) => pv && pv.reason === 'PHR_CONSENT_MODIFIED_NOTIFY')
    );
    const baselineHiTypes = (isRefetchEdit || hasPostGrantReplacement)
        ? (Array.isArray(reqDoc && reqDoc.hiTypes) && reqDoc.hiTypes.length > 0
            ? reqDoc.hiTypes
            : (Array.isArray(doc.hiTypes) ? doc.hiTypes : []))
        : (Array.isArray(reqDoc && reqDoc.requestedHiTypes) && reqDoc.requestedHiTypes.length > 0
            ? reqDoc.requestedHiTypes
            : (Array.isArray(reqDoc && reqDoc.hiTypes) && reqDoc.hiTypes.length > 0
                ? reqDoc.hiTypes
                : (Array.isArray(doc.hiTypes) ? doc.hiTypes : [])));
    const baselinePermission = (isRefetchEdit || hasPostGrantReplacement)
        ? ((reqDoc && reqDoc.permission) || doc.permission || null)
        : ((reqDoc && (reqDoc.requestedPermission || reqDoc.permission)) || doc.permission || null);

    const allowedHiTypesSet = new Set(Array.isArray(m3Validation.ALL_HI_TYPES) ? m3Validation.ALL_HI_TYPES : []);
    const sanitizedIncomingHiTypes = Array.isArray(detail.hiTypes)
        ? [...new Set(detail.hiTypes.map((ht) => String(ht || '').trim()).filter((ht) => allowedHiTypesSet.has(ht)))]
        : [];
    const incomingHiTypes = sanitizedIncomingHiTypes.length > 0 ? sanitizedIncomingHiTypes : baselineHiTypes;
    const baseFrom = baselinePermission && baselinePermission.dateRange && baselinePermission.dateRange.from ? new Date(baselinePermission.dateRange.from).getTime() : null;
    const baseTo = baselinePermission && baselinePermission.dateRange && baselinePermission.dateRange.to ? new Date(baselinePermission.dateRange.to).getTime() : null;
    const baseErase = baselinePermission && baselinePermission.dataEraseAt ? new Date(baselinePermission.dataEraseAt).getTime() : null;
    const baseFreq = (baselinePermission && baselinePermission.frequency) || {};

    const incomingFrom = detail.permission && detail.permission.dateRange && detail.permission.dateRange.from ? new Date(detail.permission.dateRange.from).getTime() : baseFrom;
    const incomingTo = detail.permission && detail.permission.dateRange && detail.permission.dateRange.to ? new Date(detail.permission.dateRange.to).getTime() : baseTo;
    const incomingErase = detail.permission && detail.permission.dataEraseAt ? new Date(detail.permission.dataEraseAt).getTime() : baseErase;
    const incomingFreq = (detail.permission && detail.permission.frequency) || baseFreq;

    const hiTypesChanged = Array.isArray(detail.hiTypes) && detail.hiTypes.length > 0 && !sameHiTypesSet(baselineHiTypes, incomingHiTypes);
    const accessModeChanged = Boolean(
        detail.permission && detail.permission.accessMode && baselinePermission && detail.permission.accessMode !== baselinePermission.accessMode
    );
    const dateRangeChanged = Boolean(
        (incomingFrom !== null && baseFrom !== null && incomingFrom !== baseFrom) ||
        (incomingTo !== null && baseTo !== null && incomingTo !== baseTo)
    );
    const dataEraseAtChanged = Boolean(incomingErase !== null && baseErase !== null && incomingErase !== baseErase);
    const frequencyChanged = Boolean(
        detail.permission && detail.permission.frequency && (
            String(incomingFreq.unit || 'HOUR').toUpperCase() !== String(baseFreq.unit || 'HOUR').toUpperCase() ||
            Number(incomingFreq.value ?? 1) !== Number(baseFreq.value ?? 1) ||
            Number(incomingFreq.repeats ?? 0) !== Number(baseFreq.repeats ?? 0)
        )
    );
    const permissionChanged = Boolean(accessModeChanged || dateRangeChanged || dataEraseAtChanged || frequencyChanged);
    const hasEditDiff = Boolean(hiTypesChanged || permissionChanged);
    const editReason = isRefetchEdit ? 'PHR_CONSENT_EDITED_ON_FETCH' : 'PHR_CONSENT_EDITED_ON_INITIAL_GRANT';

    if (hasEditDiff) {
        doc.previousVersions = Array.isArray(doc.previousVersions) ? doc.previousVersions : [];
        doc.previousVersions.push({
            version: doc.version || 1,
            modifiedAt: nowFetch,
            status: (artefact && artefact.status) || 'REQUESTED',
            hiTypes: baselineHiTypes,
            permission: baselinePermission,
            careContextsCount: Array.isArray(artefact && artefact.careContexts) ? artefact.careContexts.length : 0,
            reason: editReason,
        });
        doc.version = (doc.version || 1) + 1;
        doc.lastModifiedAt = nowFetch;
    }

    if (corrRequestId) doc.fetchRequestId = corrRequestId;
    if (detail.patient && detail.patient.id) doc.patientAbhaAddress = String(detail.patient.id).trim().toLowerCase();
    if (detail.hip) {
        doc.hip = {
            id: trimOrNull(detail.hip.id, 64),
            name: trimOrNull(detail.hip.name, 160),
        };
    }
    if (sanitizedIncomingHiTypes.length > 0) doc.hiTypes = sanitizedIncomingHiTypes;
    if (Array.isArray(detail.careContexts)) {
        doc.careContexts = detail.careContexts.map((cc) => ({
            patientReference: trimOrNull(cc && cc.patientReference, 128),
            careContextReference: trimOrNull(cc && cc.careContextReference, 128),
        })).filter((cc) => cc.careContextReference);
    }
    if (detail.permission) {
        const currentPerm = doc.permission || {};
        doc.permission = {
            accessMode: detail.permission.accessMode || currentPerm.accessMode || 'VIEW',
            dateRange: {
                from: (detail.permission.dateRange && detail.permission.dateRange.from) || (currentPerm.dateRange && currentPerm.dateRange.from),
                to: (detail.permission.dateRange && detail.permission.dateRange.to) || (currentPerm.dateRange && currentPerm.dateRange.to),
            },
            dataEraseAt: detail.permission.dataEraseAt || currentPerm.dataEraseAt,
            frequency: detail.permission.frequency || currentPerm.frequency || { unit: 'HOUR', value: 1, repeats: 0 },
        };
    }
    if (consentPayload.signature) {
        doc.artefactSignature = String(consentPayload.signature);
        doc.signaturePresent = true;
        doc.signatureVerificationStatus = 'UNVERIFIED_PENDING_SANDBOX_LOCK';
    } else {
        doc.signaturePresent = Boolean(doc.signaturePresent);
        if (!doc.signaturePresent) doc.signatureVerificationStatus = 'NONE';
    }
    doc.setRawArtefact(consentPayload);
    doc.fetchedAt = nowFetch;
    const hasConnectedDb = Boolean(mongoose.connection && mongoose.connection.readyState === 1);
    if (artefact && hasConnectedDb && doc.status === 'GRANTED') {
        const guardedUpdate = await AbdmM3ConsentArtefact.findOneAndUpdate(
            {
                _id: artefact._id,
                hospitalId,
                status: { $nin: ['REVOKED', 'EXPIRED', 'DENIED'] },
                revokedAt: null,
            },
            {
                $set: {
                    status: 'GRANTED',
                    grantedAt: doc.grantedAt || nowFetch,
                    fetchRequestId: doc.fetchRequestId || null,
                    patientAbhaAddress: doc.patientAbhaAddress,
                    hip: doc.hip,
                    hiTypes: doc.hiTypes,
                    careContexts: doc.careContexts,
                    permission: doc.permission,
                    version: doc.version || 1,
                    previousVersions: doc.previousVersions || [],
                    lastModifiedAt: doc.lastModifiedAt || null,
                    artefactSignature: doc.artefactSignature || null,
                    signaturePresent: Boolean(doc.signaturePresent),
                    signatureVerificationStatus: doc.signatureVerificationStatus,
                    rawArtefactEncrypted: doc.rawArtefactEncrypted,
                    fetchedAt: doc.fetchedAt,
                },
            },
            { new: true, runValidators: true }
        );
        if (guardedUpdate) {
            doc.status = guardedUpdate.status;
        } else {
            const latestArt = await AbdmM3ConsentArtefact.findOne({ _id: artefact._id, hospitalId });
            if (latestArt) doc.status = latestArt.status;
        }
    } else {
        await doc.save();
    }

    // Supersede older GRANTED artefacts for the SAME HIP + ConsentRequest if PHR generated a replacement consentId
    if (
        doc.status === 'GRANTED' &&
        doc.consentRequestRef &&
        doc.hip &&
        doc.hip.id &&
        hasLiveOrMockedQuery(AbdmM3ConsentArtefact, 'updateMany')
    ) {
        await AbdmM3ConsentArtefact.updateMany(
            {
                hospitalId,
                consentRequestRef: doc.consentRequestRef,
                'hip.id': doc.hip.id,
                consentId: { $ne: doc.consentId },
                status: 'GRANTED',
                revokedAt: null,
            },
            {
                $set: {
                    status: 'EXPIRED',
                    expiredAt: nowFetch,
                    supersededByConsentId: doc.consentId,
                    lastModifiedAt: nowFetch,
                },
            }
        ).catch(() => {});
    }

    // Sync edited scope onto parent ConsentRequest safely without dropping originally requested or previous versions
    if (hasEditDiff && reqDoc && hasLiveOrMockedQuery(AbdmM3ConsentRequest, 'updateOne')) {
        const preserveRequestedHiTypes = (Array.isArray(reqDoc.requestedHiTypes) && reqDoc.requestedHiTypes.length > 0)
            ? reqDoc.requestedHiTypes
            : (reqDoc.hiTypes || []);
        const preserveRequestedPerm = reqDoc.requestedPermission || reqDoc.permission || null;
        const reqUpdateQuery = {
            $set: {
                hiTypes: doc.hiTypes,
                permission: doc.permission,
                requestedHiTypes: preserveRequestedHiTypes,
                requestedPermission: preserveRequestedPerm,
                lastGatewayCallbackAt: nowFetch,
            },
        };
        if (!hasPostGrantReplacement) {
            reqUpdateQuery.$inc = { version: 1 };
            reqUpdateQuery.$push = {
                previousVersions: {
                    version: reqDoc.version || 1,
                    modifiedAt: nowFetch,
                    status: reqDoc.status,
                    hiTypes: reqDoc.hiTypes || [],
                    permission: reqDoc.permission || null,
                    artefactIds: reqDoc.artefactIds || [],
                    reason: editReason,
                },
            };
        }
        await AbdmM3ConsentRequest.updateOne(
            { _id: reqDoc._id, hospitalId, status: { $nin: ['REVOKED', 'EXPIRED', 'DENIED'] } },
            reqUpdateQuery,
            { runValidators: true }
        ).catch(() => {});

        const baseSet = new Set(baselineHiTypes || []);
        const incSet = new Set(doc.hiTypes || []);
        await safeRecordAudit({
            hospitalId,
            patientId: doc.patientId || null,
            patientModel: doc.patientModel || 'User',
            action: 'CONSENT_EDITED',
            consentRequestId: doc.consentRequestId || null,
            consentId: doc.consentId,
            outcome: 'SUCCESS',
            reason: `Patient modified consent scope in PHR (${editReason})`,
            metadata: {
                version: doc.version || 2,
                initialGrantEdit: !isRefetchEdit,
                addedHiTypes: Array.from(incSet).filter((t) => !baseSet.has(t)),
                removedHiTypes: Array.from(baseSet).filter((t) => !incSet.has(t)),
                accessModeChanged,
                dateRangeChanged,
                dataEraseAtChanged,
                frequencyChanged,
            },
        });
    }

    await safeRecordAudit({
        hospitalId,
        patientId: doc.patientId || null,
        patientModel: doc.patientModel || 'User',
        action: 'CONSENT_ON_FETCH',
        consentRequestId: doc.consentRequestId || null,
        consentId: doc.consentId,
        outcome: 'SUCCESS',
        reason: 'Consent artefact fetched and stored encrypted at rest',
        metadata: { status: doc.status, careContextCount: (doc.careContexts || []).length },
    });

    return { result: 'ARTEFACT_STORED', hospitalId, consentId: doc.consentId, status: doc.status };
}

/**
 * Gateway Callback 5: .../data-flow/v3/health-information/hiu/on-request
 * Associates ABDM transactionId with both AbdmM3HealthInfoRequest and its EPHEMERAL_KEY_VAULT entry.
 */
async function onHealthInfoHiuRequest({ hiuId = null, body = {} } = {}) {
    const corrRequestId = trimOrNull(body.response && body.response.requestId);
    if (!corrRequestId) {
        throw createCallbackError('hiu/on-request callback missing response.requestId', { unhandled: true });
    }
    const hiReq = await AbdmM3HealthInfoRequest.findOne({ requestId: corrRequestId });
    await assertHiuTenantConsistency({ record: hiReq, hiuId, action: 'HI_ON_REQUEST' });

    const hi = body.hiRequest || {};
    const transactionId = trimOrNull(hi.transactionId);
    const sessionStatus = trimOrNull(hi.sessionStatus, 32);
    const normalizedStatus = sessionStatus ? sessionStatus.toUpperCase() : null;

    if (hiReq.status === 'COMPLETED') {
        await safeRecordAudit({
            hospitalId: hiReq.hospitalId,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            action: 'HI_ON_REQUEST_DUPLICATE_IGNORED',
            consentId: hiReq.consentId,
            transactionId: hiReq.transactionId || transactionId || null,
            outcome: 'SUCCESS',
            reason: 'Ignored late hiu/on-request callback on already COMPLETED transaction',
        });
        return {
            result: 'IGNORED_ALREADY_COMPLETED',
            hospitalId: hiReq.hospitalId,
            transactionId: hiReq.transactionId || null,
            status: hiReq.status,
        };
    }

    if (body.error || !transactionId || normalizedStatus === 'FAILED') {
        hiReq.status = 'FAILED';
        hiReq.errorCode = trimOrNull(body.error && body.error.code, 64) || 'HI_ON_REQUEST_FAILED';
        hiReq.errorMessage = trimOrNull((body.error && body.error.message) || 'Health info request failed at gateway', 300);
        if (transactionId && !hiReq.transactionId) hiReq.transactionId = transactionId;
        await purgeKeyVaultForHiReq({
            hospitalId: hiReq.hospitalId,
            healthInfoRequestId: hiReq._id,
            reason: hiReq.errorCode || 'HI_ON_REQUEST_FAILED',
        });
    } else {
        // Acknowledgement callback NEVER marks RECEIVED or COMPLETED
        hiReq.transactionId = transactionId;
        if (!['FAILED', 'EXPIRED', 'COMPLETED', 'RECEIVED', 'STAGED_UNVERIFIED'].includes(hiReq.status)) {
            hiReq.status = 'ACKNOWLEDGED';
        }
        hiReq.errorCode = null;
        hiReq.errorMessage = null;
        await AbdmM3DataPushTxn.updateOne(
            { hospitalId: hiReq.hospitalId, healthInfoRequestId: hiReq._id, recordType: 'EPHEMERAL_KEY_VAULT' },
            { $set: { transactionId } }
        );
    }
    await hiReq.save();

    await safeRecordAudit({
        hospitalId: hiReq.hospitalId,
        patientId: hiReq.patientId || null,
        patientModel: hiReq.patientModel || 'User',
        action: 'HI_ON_REQUEST',
        consentId: hiReq.consentId,
        transactionId: hiReq.transactionId || null,
        outcome: hiReq.status === 'FAILED' ? 'FAILURE' : 'SUCCESS',
        reason: hiReq.errorMessage || `Health info request ${hiReq.status}`,
        metadata: { status: hiReq.status },
    });

    return {
        result: hiReq.status,
        hospitalId: hiReq.hospitalId,
        transactionId: hiReq.transactionId || null,
    };
}

/**
 * Direct Peer HIP -> HIU Encrypted Data Push Foundation (POST /api/abdm/m3/data-push).
 * - Step 1: Cryptographic JWT/JWKS authentication (fail-closed; zero length-based trust).
 * - Step 2: Mandatory REQUEST-ID UUID and TIMESTAMP anti-replay window checks.
 * - Step 3: Payload bounds/SPKI validation + correlated HealthInfoRequest & consent checks.
 * - Step 4: Replay/idempotency check (no overwrite of claimed page/request slots).
 * - Step 5: Pre-M3-E staging ONLY (decryptionStatus/status = 'STAGED_UNVERIFIED', NEVER 'RECEIVED'/'COMPLETED').
 */
async function handleDataPush({ headers = {}, body = {}, correlationRequestId = null, _verifiedAuth = null } = {}) {
    if (!m3Config.isM3Enabled()) {
        throw createCallbackError('ABDM M3 HIU data-push endpoint is disabled in this environment', {
            status: 503,
            code: 'ABDM_M3_DISABLED',
        });
    }
    let verifiedAuth;
    if (_verifiedAuth && _verifiedAuth[DATA_PUSH_AUTH_SYMBOL] === true) {
        verifiedAuth = _verifiedAuth;
    } else {
        verifiedAuth = await verifyDataPushBearerToken(headers.authorization || headers.Authorization);
    }

    const rawReqId = headers['request-id'] !== undefined
        ? headers['request-id']
        : headers['REQUEST-ID'];
    const reqIdCheck = m3Validation.validatePushRequestId(rawReqId);
    if (!reqIdCheck.ok) {
        throw createCallbackError(reqIdCheck.reason, { status: 400, code: 'MISSING_OR_INVALID_REQUEST_ID' });
    }
    const pushRequestId = reqIdCheck.value;

    const rawTs = headers.timestamp !== undefined
        ? headers.timestamp
        : headers.TIMESTAMP;
    const replayCheck = m3Validation.validateReplayWindow(rawTs);
    if (!replayCheck.ok) {
        throw createCallbackError(replayCheck.reason, { status: 400, code: 'DATA_PUSH_REPLAY_WINDOW' });
    }

    // Validate structural + strict Wei25519 keyMaterial up-front (expiry semantics checked below so 403 SENDER_KEY_EXPIRED triggers accurately)
    const pushCheck = m3Validation.validateDataPushPayload(body, { requireFutureKeyExpiry: false });
    if (!pushCheck.ok) {
        throw createCallbackError(pushCheck.errors.join('; '), { status: 400, code: 'INVALID_DATA_PUSH_PAYLOAD' });
    }

    const { transactionId, pageNumber, pageCount, keyMaterial, entryCount } = pushCheck.value;
    const hiReq = await AbdmM3HealthInfoRequest.findOne({ transactionId });
    if (!hiReq) {
        throw createCallbackError('Unknown data-flow transactionId', { status: 404, code: 'UNKNOWN_TRANSACTION_ID' });
    }

    const incomingHiu = trimOrNull(headers['x-hiu-id'] || headers['X-HIU-ID'], 80);
    if (incomingHiu) {
        await assertHiuTenantConsistency({
            record: hiReq,
            hiuId: incomingHiu,
            action: 'DATA_PUSH',
        });
    }

    const artefact = await AbdmM3ConsentArtefact.findOne({
        _id: hiReq.consentArtefactRef,
        hospitalId: hiReq.hospitalId,
        'hiu.id': hiReq.hiuId,
    });
    const now = new Date();
    if (!artefact || !artefact.isUsableAt(now)) {
        hiReq.status = 'FAILED';
        hiReq.errorCode = 'CONSENT_REVOKED_OR_EXPIRED';
        hiReq.errorMessage = 'Data push rejected because governing consent artefact is revoked or expired';
        await hiReq.save();
        await purgeKeyVaultForHiReq({
            hospitalId: hiReq.hospitalId,
            healthInfoRequestId: hiReq._id,
            reason: 'CONSENT_REVOKED_OR_EXPIRED',
        });
        await safeRecordAudit({
            hospitalId: hiReq.hospitalId,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            action: 'DATA_PUSH_REJECTED',
            consentId: hiReq.consentId,
            transactionId,
            outcome: 'DENIED',
            reason: 'Rejected peer data push due to revoked or expired consent artefact',
        });
        throw createCallbackError('Consent artefact revoked or expired', { status: 403, code: 'CONSENT_REVOKED_OR_EXPIRED' });
    }

    if (['FAILED', 'EXPIRED', 'COMPLETED'].includes(hiReq.status)) {
        throw createCallbackError(`Health info transaction is not open for data push (status: ${hiReq.status})`, {
            status: 409,
            code: 'INACTIVE_DATAFLOW_SESSION',
        });
    }

    const canonicalPayloadJson = JSON.stringify(body);
    const payloadSha256 = crypto.createHash('sha256').update(canonicalPayloadJson, 'utf8').digest('hex');

    // Replay & idempotency check by trusted transactionId + REQUEST-ID BEFORE any state mutation
    const existingByReqId = await AbdmM3DataPushTxn.findOne({
        hospitalId: hiReq.hospitalId,
        transactionId,
        recordType: 'DATA_PUSH_PAGE',
        pushRequestId,
    });
    if (existingByReqId && existingByReqId.recordType === 'DATA_PUSH_PAGE') {
        if (existingByReqId.pageNumber === pageNumber && existingByReqId.payloadChecksumSha256 === payloadSha256) {
            return {
                duplicate: true,
                hospitalId: hiReq.hospitalId,
                transactionId,
                pageNumber,
                pageCount,
                status: hiReq.status,
                decryptionStatus: existingByReqId.decryptionStatus,
                requestId: pushRequestId,
                fideliusStatus: existingByReqId.decryptionStatus === 'DECRYPTED' ? 'DECRYPTED_VERIFIED' : 'PENDING_M3E_CRYPTO',
                fhirValidationStatus: existingByReqId.decryptionStatus === 'DECRYPTED' ? 'PENDING_M3F_FHIR_VALIDATION' : null,
            };
        }
        await safeRecordAudit({
            hospitalId: hiReq.hospitalId,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            action: 'DATA_PUSH_REPLAY_REJECTED',
            consentId: hiReq.consentId,
            transactionId,
            outcome: 'DENIED',
            reason: 'Rejected replayed REQUEST-ID with conflicting page or payload',
            metadata: { pageNumber },
        });
        throw createCallbackError('Replayed REQUEST-ID cannot reuse or overwrite another data-push payload', {
            status: 409,
            code: 'REPLAYED_REQUEST_ID',
        });
    }

    // Idempotency / conflict check by transactionId + pageNumber
    const existingByPage = await AbdmM3DataPushTxn.findOne({
        hospitalId: hiReq.hospitalId,
        transactionId,
        recordType: 'DATA_PUSH_PAGE',
        pageNumber,
    });
    if (existingByPage && existingByPage.recordType === 'DATA_PUSH_PAGE') {
        if (
            existingByPage.payloadChecksumSha256 === payloadSha256 &&
            (!hiReq.expectedPageCount || hiReq.expectedPageCount === pageCount)
        ) {
            return {
                duplicate: true,
                hospitalId: hiReq.hospitalId,
                transactionId,
                pageNumber,
                pageCount,
                status: hiReq.status,
                decryptionStatus: existingByPage.decryptionStatus,
                requestId: correlationRequestId || pushRequestId,
                fideliusStatus: existingByPage.decryptionStatus === 'DECRYPTED' ? 'DECRYPTED_VERIFIED' : 'PENDING_M3E_CRYPTO',
                fhirValidationStatus: existingByPage.decryptionStatus === 'DECRYPTED' ? 'PENDING_M3F_FHIR_VALIDATION' : null,
            };
        }
        await safeRecordAudit({
            hospitalId: hiReq.hospitalId,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            action: 'DATA_PUSH_PAGE_CONFLICT',
            consentId: hiReq.consentId,
            transactionId,
            outcome: 'DENIED',
            reason: 'Rejected conflicting payload for already-staged pageNumber',
            metadata: { pageNumber },
        });
        throw createCallbackError(`Page ${pageNumber} already exists with different content or pageCount`, {
            status: 409,
            code: 'PAGE_CONFLICT_OR_REPLAY',
        });
    }

    if (!ACTIVE_DATAFLOW_STATUSES.has(hiReq.status)) {
        throw createCallbackError(`Health info transaction is not open for data push (status: ${hiReq.status})`, {
            status: 409,
            code: 'INACTIVE_DATAFLOW_SESSION',
        });
    }
    if (hiReq.expectedPageCount && hiReq.expectedPageCount !== pageCount) {
        throw createCallbackError(`Conflicting pageCount (${pageCount} vs expected ${hiReq.expectedPageCount})`, {
            status: 409,
            code: 'PAGE_COUNT_MISMATCH',
        });
    }

    const vaultQuery = AbdmM3DataPushTxn.findOne({
        hospitalId: hiReq.hospitalId,
        healthInfoRequestId: hiReq._id,
        recordType: 'EPHEMERAL_KEY_VAULT',
    });
    const keyVault = vaultQuery && typeof vaultQuery.select === 'function'
        ? await vaultQuery.select('+ephemeralPrivateKeyEncrypted +receiverNonceEncrypted')
        : await vaultQuery;
    if (!keyVault) {
        throw createCallbackError('Missing HIU ephemeral key vault for transactionId', { status: 409, code: 'MISSING_KEY_VAULT' });
    }

    const readiness = m3Config.getM3ReadinessReport();
    const fideliusVerified = Boolean(readiness && readiness.fideliusInteropVerified);

    if (keyMaterial && keyMaterial.dhPublicKey && keyMaterial.dhPublicKey.expiry &&
        new Date(keyMaterial.dhPublicKey.expiry).getTime() <= now.getTime()) {
        await safeRecordAudit({
            hospitalId: hiReq.hospitalId,
            patientId: hiReq.patientId || null,
            patientModel: hiReq.patientModel || 'User',
            action: 'DATA_PUSH_DECRYPTION_FAILED',
            consentId: hiReq.consentId,
            transactionId,
            outcome: 'FAILURE',
            reason: 'Sender ephemeral public key has already expired',
            metadata: { pageNumber, pageCount, errorCode: 'SENDER_KEY_EXPIRED' },
        });
        throw createCallbackError('keyMaterial.dhPublicKey.expiry has already expired', {
            status: 403,
            code: 'SENDER_KEY_EXPIRED',
        });
    }

    if (!fideliusVerified) {
        const allowedContexts = new Set();
        const hiSelected = Array.isArray(hiReq.selectedCareContexts) ? hiReq.selectedCareContexts : [];
        const artContexts = Array.isArray(artefact.careContexts) ? artefact.careContexts : [];
        for (const ctx of (hiSelected.length > 0 ? hiSelected : artContexts)) {
            if (ctx && ctx.careContextReference) allowedContexts.add(String(ctx.careContextReference).trim());
        }
        const entries = Array.isArray(body && body.entries) ? body.entries : [];
        if (allowedContexts.size === 0 || entries.some((entry) => !allowedContexts.has(String((entry && entry.careContextReference) || '').trim()))) {
            throw createCallbackError('Care context is not authorized by active consent/request scope', {
                status: 403,
                code: 'UNAUTHORIZED_CARE_CONTEXT',
            });
        }
    }

    let decResult = null;
    if (fideliusVerified) {
        try {
            decResult = await m3DataFlow.decryptAndVerifyDataPushPage({
                hiReq,
                artefact,
                keyVault,
                body,
                now,
            });
        } catch (decErr) {
            await safeRecordAudit({
                hospitalId: hiReq.hospitalId,
                patientId: hiReq.patientId || null,
                patientModel: hiReq.patientModel || 'User',
                action: 'DATA_PUSH_DECRYPTION_FAILED',
                consentId: hiReq.consentId,
                transactionId,
                outcome: 'FAILURE',
                reason: decErr.message || 'Fidelius decryption failed',
                metadata: {
                    pageNumber,
                    pageCount,
                    errorCode: decErr.code || 'M3E_DECRYPTION_FAILED',
                },
            });
            throw decErr;
        }
    }

    const pageDecryptionStatus = fideliusVerified ? 'DECRYPTED' : 'STAGED_UNVERIFIED';

    const pageDoc = new AbdmM3DataPushTxn({
        hospitalId: hiReq.hospitalId,
        healthInfoRequestId: hiReq._id,
        transactionId,
        recordType: 'DATA_PUSH_PAGE',
        pageNumber,
        pageCount,
        pushRequestId,
        senderKeyMaterial: {
            cryptoAlg: keyMaterial.cryptoAlg,
            curve: keyMaterial.curve,
            publicKeyValue: keyMaterial.dhPublicKey.keyValue,
            keyExpiry: keyMaterial.dhPublicKey.expiry,
            nonceBase64: keyMaterial.nonce,
        },
        entryCount,
        decryptionStatus: pageDecryptionStatus,
        processedAt: fideliusVerified ? now : null,
        processingError: null,
    });
    pageDoc.setEncryptedPushPayload(fideliusVerified ? decResult.canonicalBoundaryJson : canonicalPayloadJson);
    // Preserve raw inbound HTTP envelope SHA-256 so idempotent duplicate deliveries still match safely
    pageDoc.payloadChecksumSha256 = payloadSha256;
    pageDoc.bindExpiresAtToDataEraseAt(artefact.permission.dataEraseAt);

    try {
        await pageDoc.save();
    } catch (err) {
        if (err && err.code === 11000) {
            const raceExisting = await AbdmM3DataPushTxn.findOne({
                hospitalId: hiReq.hospitalId,
                transactionId,
                recordType: 'DATA_PUSH_PAGE',
                pageNumber,
            });
            if (raceExisting && raceExisting.payloadChecksumSha256 === payloadSha256) {
                return {
                    duplicate: true,
                    hospitalId: hiReq.hospitalId,
                    transactionId,
                    pageNumber,
                    pageCount,
                    status: hiReq.status,
                    decryptionStatus: raceExisting.decryptionStatus,
                    requestId: correlationRequestId || pushRequestId,
                    fideliusStatus: raceExisting.decryptionStatus === 'DECRYPTED' ? 'DECRYPTED_VERIFIED' : 'PENDING_M3E_CRYPTO',
                    fhirValidationStatus: raceExisting.decryptionStatus === 'DECRYPTED' ? 'PENDING_M3F_FHIR_VALIDATION' : null,
                };
            }
            throw createCallbackError('Duplicate or conflicting data-push page/REQUEST-ID rejected', {
                status: 409,
                code: 'PAGE_CONFLICT_OR_REPLAY',
            });
        }
        throw err;
    }

    const updatedReq = await AbdmM3HealthInfoRequest.findOneAndUpdate(
        { _id: hiReq._id, hospitalId: hiReq.hospitalId },
        {
            $set: { expectedPageCount: pageCount },
            $addToSet: { receivedPages: pageNumber },
        },
        { new: true }
    );
    const receivedSet = new Set(
        (updatedReq && Array.isArray(updatedReq.receivedPages) ? updatedReq.receivedPages : [pageNumber]).map(Number)
    );
    const hasAllContiguousPages = receivedSet.size >= pageCount &&
        Array.from({ length: pageCount }, (_, i) => i).every((p) => receivedSet.has(p));
    const completedTransferStatus = fideliusVerified ? 'RECEIVED' : 'STAGED_UNVERIFIED';
    const updatedStatus = hasAllContiguousPages ? completedTransferStatus : 'TRANSFERRING';
    await AbdmM3HealthInfoRequest.updateOne(
        {
            _id: hiReq._id,
            hospitalId: hiReq.hospitalId,
            status: { $nin: ['RECEIVED', 'COMPLETED', 'FAILED', 'EXPIRED'] },
        },
        { $set: { status: updatedStatus } }
    );

    await safeRecordAudit({
        hospitalId: hiReq.hospitalId,
        patientId: hiReq.patientId || null,
        patientModel: hiReq.patientModel || 'User',
        action: fideliusVerified ? 'DATA_PUSH_PAGE_DECRYPTED' : 'DATA_PUSH_STAGED_UNVERIFIED',
        consentId: hiReq.consentId,
        transactionId,
        outcome: 'SUCCESS',
        reason: fideliusVerified
            ? `Decrypted and verified HIP data-push page ${pageNumber + 1}/${pageCount} (awaiting M3-F FHIR validation)`
            : `Staged unverified encrypted push page ${pageNumber + 1}/${pageCount} awaiting M3-E Fidelius verification`,
        metadata: {
            pageNumber,
            pageCount,
            entryCount,
            verifiedEntryCount: decResult ? decResult.verifiedEntryCount : 0,
            status: updatedStatus,
            decryptionStatus: pageDecryptionStatus,
            fhirValidationStatus: decResult ? decResult.fhirValidationStatus : null,
            jtiDigest: verifiedAuth && verifiedAuth.jti
                ? crypto.createHash('sha256').update(String(verifiedAuth.jti)).digest('hex').slice(0, 12)
                : null,
        },
    });

    return {
        duplicate: false,
        hospitalId: hiReq.hospitalId,
        transactionId,
        pageNumber,
        pageCount,
        status: updatedStatus,
        decryptionStatus: pageDecryptionStatus,
        requestId: pushRequestId || correlationRequestId || null,
        fideliusStatus: fideliusVerified ? 'DECRYPTED_VERIFIED' : 'PENDING_M3E_CRYPTO',
        fhirValidationStatus: decResult ? decResult.fhirValidationStatus : null,
        verifiedEntryCount: decResult ? decResult.verifiedEntryCount : 0,
    };
}

function clearDataPushJtiReplayCache() {
    dataPushJtiReplayCache.clear();
}

module.exports = {
    extractSafeHiuId,
    assertHiuTenantConsistency,
    verifyDataPushBearerToken,
    clearDataPushJtiReplayCache,
    onConsentInit,
    onConsentStatus,
    onConsentHiuNotify,
    onConsentFetch,
    onHealthInfoHiuRequest,
    handleDataPush,
};
