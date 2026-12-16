'use strict';
/**
 * abdm.callbacks.js - the PUBLIC callback layer ABDM posts to (your "bridge").
 *
 * Mount in app.js BEFORE tenantResolver and BEFORE the /api generalLimiter:
 *   const { ABDM_CALLBACK_PATH, abdmCallbackLimiter, verifyAbdmCallback, abdmCallbackHandler } =
 *       require('./modules/abdm/abdm.callbacks');
 *   app.post(ABDM_CALLBACK_PATH, abdmCallbackLimiter, verifyAbdmCallback, abdmCallbackHandler);
 *
 * Contract: verify -> persist (idempotent) -> reply 202 immediately -> process in background.
 */
const rateLimit = require('express-rate-limit');
const config = require('./abdm.config');
const AbdmInbox = require('../../models/abdmInbox.model');
const {
    buildAbdmStore,
    validateAbdmRateLimiterConfig,
    registerAbdmStoreResetListener,
} = require('../../middleware/rateLimiter');

// Matches /v3/.., /api/v3/.., /callbacks/v3/.., /api/callbacks/v3/.., /v0.5/.., /hip/..,
// /user-initiated-linking/.., /consent/v3/.., /data-flow/.., /patient-share/.., and
// /api/hiecm/(patient-share|hip|user-initiated-linking|consent|data-flow|v3|v0.5)/.. (plus /hiecm/..).
// Suffix routing happens in abdm.inbox.processor.js.
const ABDM_CALLBACK_PATH = /^\/(?:(?:api\/)?(?:(?:callbacks|hiecm)\/)?(?:v3\/|v0\.5\/|hip\/|hiu\/|user-initiated-linking\/|consent\/(?:v3\/|request\/|hiu\/|(?:hip\/)?on-fetch|on-notify)|data-flow\/|patient-share\/|links?\/|health-information\/))/;
const PATIENT_SHARE_CALLBACK_SUFFIX = /(?:\/patient\/share|\/patient-share\/v3\/share|\/patients\/profile\/share)$/i;
// Official ABDM HIE-CM v3 async response & notification callbacks (HIP & HIU)
// may be sent by ABDM Gateway with REQUEST-ID, TIMESTAMP, X-HIP-ID/X-HIU-ID and Bearer JWT while omitting X-CM-ID.
const OPTIONAL_X_CM_ID_CALLBACK_PATH = /\/(?:patients\/sms\/on-notify|links?\/context\/on-notify|token\/on-generate-token|hip\/v3\/links?\/link\/token|(?:links?\/)?on[-_]carecontext|user-initiated-linking\/(?:v3\/)?(?:(?:patient|link)\/care-context\/)?(?:discover|init|confirm)|consent\/(?:v3\/)?request\/hip\/notify|(?:data-flow\/(?:v3\/)?)?hip\/health-information\/request|(?:data-flow\/(?:v3\/)?)?health-information\/notify|consent\/(?:v3\/)?request\/(?:hiu\/)?on-init|consent\/(?:v3\/)?request\/(?:hiu\/)?on-status|consent\/(?:v3\/)?(?:request\/)?hiu\/notify|hiu\/consent\/(?:v3\/)?(?:request\/)?notify|consent\/(?:v3\/)?(?:hiu\/)?on-fetch|(?:hiu\/)?(?:data-flow\/(?:v3\/)?)?health-information\/(?:cm|hiu)\/on-request|hiu\/(?:data-flow\/(?:v3\/)?)?health-information\/on-request|patient-share\/(?:v3\/)?on-share)$/i;

// Ensure cluster rate-limiter configuration fails closed even if this module is mounted standalone
validateAbdmRateLimiterConfig();

// ABDM calls from a small set of IPs: do NOT use the 200/15min general limiter.
// Uses the shared external rate-limit store in clustered deployments (never MemoryStore when shared store is configured),
// and rebuilds dynamically if setAbdmRateLimitStoreFactory() is called after module import.
let cachedAbdmCallbackLimiter = null;
registerAbdmStoreResetListener(() => {
    cachedAbdmCallbackLimiter = null;
});

function getAbdmCallbackLimiter() {
    if (!cachedAbdmCallbackLimiter) {
        cachedAbdmCallbackLimiter = rateLimit({
            windowMs: 60 * 1000,
            limit: Number(process.env.ABDM_CALLBACK_RATE_LIMIT_MAX) || 600,
            standardHeaders: true,
            legacyHeaders: false,
            store: buildAbdmStore('abdm_callback'),
            validate: { creationStack: false },
            message: { error: { code: 429, message: 'Too many requests' } },
        });
    }
    return cachedAbdmCallbackLimiter;
}

const abdmCallbackLimiter = (req, res, next) => getAbdmCallbackLimiter()(req, res, next);
abdmCallbackLimiter.resetKey = (key) => getAbdmCallbackLimiter().resetKey(key);
abdmCallbackLimiter.getKey = (key) => getAbdmCallbackLimiter().getKey(key);

if (String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || process.env.ABDM_REDIS_URL || process.env.REDIS_URL || '').trim()) {
    getAbdmCallbackLimiter();
}

const DRIFT_MS = 6 * 60 * 60 * 1000;
const ALLOWED_CALLBACK_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256'];
const JWKS_REFRESH_COOLDOWN_MS = 15 * 1000;
const JWKS_GLOBAL_MIN_INTERVAL_MS = 2 * 1000;

let warnedUnsigned = false;
let joseMod = null;
let jwks = null;
let cachedJwksUrl = null;
let lastJwksResetAt = 0;
const lastKidRefreshAt = new Map();
const importedSpkiKeys = new Map();

const callbackStats = {
    totalAccepted: 0,
    totalDuplicates: 0,
    totalRejected: 0,
    lastEvent: null,
};

function recordCallbackStat(type, { status = null, path = null, requestId = null, reason = null } = {}) {
    if (type === 'ACCEPTED') callbackStats.totalAccepted += 1;
    else if (type === 'DUPLICATE') callbackStats.totalDuplicates += 1;
    else if (type === 'REJECTED') callbackStats.totalRejected += 1;
    callbackStats.lastEvent = {
        type,
        httpStatus: status,
        path: path || null,
        requestId: requestId || null,
        reason: reason || null,
        at: new Date().toISOString(),
    };
}

const deny = (res, status, message, meta = {}) => {
    recordCallbackStat('REJECTED', { status, path: meta.path, requestId: meta.requestId, reason: message });
    if (status === 400 || status === 401 || status === 503) {
        console.warn(`[ABDM] callback rejected status=${status} path=${meta.path || '-'} reason=${message}`);
    }
    const errBody = {
        code: status,
        message,
        errorCategory: meta.errorCategory || 'CALLBACK_ERROR',
    };
    if (meta.code) errBody.errorCode = meta.code;
    return res.status(status).json({ error: errBody });
};

async function getJose() {
    if (!joseMod) joseMod = await import('jose'); // works from CommonJS; jose v6 is ESM-only
    return joseMod;
}

async function buildRemoteJwks(forceReset = false) {
    const crypto = require('crypto');
    const jose = await getJose();
    const jwksCheck = config.parseJwksUrl(config.jwksUrl);
    if (!jwksCheck.valid || !jwksCheck.url) {
        throw new Error(jwksCheck.reason || 'Invalid ABDM_JWKS_URL');
    }
    const client = require('./abdm.client');
    client.assertOutboundAllowed(jwksCheck.url, { method: 'GET', operation: 'jwksFetch' });
    if (forceReset || !jwks || cachedJwksUrl !== jwksCheck.url) {
        cachedJwksUrl = jwksCheck.url;
        const options = {
            cooldownDuration: 30000,
            cacheMaxAge: 600000,
            timeoutDuration: 8000,
        };
        if (jwksCheck.url.includes('abdm.gov.in')) {
            try {
                if (client.isConfigured()) {
                    const gwToken = await client.getGatewayToken();
                    if (gwToken) options.headers = { Authorization: `Bearer ${gwToken}` };
                }
            } catch (err) {
                if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                    throw err;
                }
                console.warn('[ABDM] Gateway token fetch for ABDM JWKS failed:', err.message);
                throw new Error(`Unable to obtain Gateway token for ABDM JWKS fetch: ${err.message}`);
            }
            if (jose.customFetch) {
                options[jose.customFetch] = async (fetchUrl, fetchInit = {}) => {
                    const hdrs = new Headers(fetchInit.headers || {});
                    hdrs.set('REQUEST-ID', crypto.randomUUID());
                    hdrs.set('TIMESTAMP', new Date().toISOString());
                    hdrs.set('X-CM-ID', config.xCmId || 'sbx');
                    if (client.isConfigured()) {
                        try {
                            const freshTok = await client.getGatewayToken();
                            if (freshTok) hdrs.set('Authorization', `Bearer ${freshTok}`);
                        } catch (_) {}
                    }
                    return fetch(fetchUrl, { ...fetchInit, headers: hdrs });
                };
            }
        }
        jwks = jose.createRemoteJWKSet(new URL(jwksCheck.url), options);
    }
    return jwks;
}

async function getPublicKeyMaterial(alg = 'RS256') {
    const jose = await getJose();
    if (config.jwksUrl) {
        return buildRemoteJwks(false);
    }
    if (config.callbackPublicKey) {
        const cleanAlg = typeof alg === 'string' && ALLOWED_CALLBACK_ALGORITHMS.includes(alg) ? alg : 'RS256';
        const cacheKey = `${cleanAlg}:${config.callbackPublicKey}`;
        let imported = importedSpkiKeys.get(cacheKey);
        if (!imported) {
            if (importedSpkiKeys.size >= 24) importedSpkiKeys.clear();
            imported = await jose.importSPKI(config.callbackPublicKey, cleanAlg);
            importedSpkiKeys.set(cacheKey, imported);
        }
        return imported;
    }
    throw new Error('No ABDM callback verification key configured');
}

function buildJwtVerifyOptions() {
    const requiredClaims = ['exp'];
    const opts = {
        algorithms: ALLOWED_CALLBACK_ALGORITHMS,
        clockTolerance: 60,
        requiredClaims,
    };
    const rawIss = process.env.ABDM_JWT_ISSUER !== undefined
        ? String(process.env.ABDM_JWT_ISSUER || '').split(',').map((s) => s.trim()).filter(Boolean)
        : (Array.isArray(config.jwtIssuers) ? config.jwtIssuers : []);
    if (rawIss.length === 1) {
        opts.issuer = rawIss[0];
        requiredClaims.push('iss');
    } else if (rawIss.length > 1) {
        opts.issuer = rawIss;
        requiredClaims.push('iss');
    }
    const rawAud = process.env.ABDM_JWT_AUDIENCE !== undefined
        ? String(process.env.ABDM_JWT_AUDIENCE || '').split(',').map((s) => s.trim()).filter(Boolean)
        : String(config.jwtAudience || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (rawAud.length === 1) {
        opts.audience = rawAud[0];
        requiredClaims.push('aud');
    } else if (rawAud.length > 1) {
        opts.audience = rawAud;
        requiredClaims.push('aud');
    }
    return opts;
}

async function verifySignature(token) {
    const jose = await getJose();
    const verifyOptions = buildJwtVerifyOptions();
    let keySource = config.jwksUrl ? await buildRemoteJwks(false) : null;
    const header = jose.decodeProtectedHeader(token);
    if (!header || typeof header.alg !== 'string' || !ALLOWED_CALLBACK_ALGORITHMS.includes(header.alg)) {
        throw new Error('Unsupported or missing callback JWT algorithm');
    }
    if (!keySource) {
        keySource = await getPublicKeyMaterial(header.alg);
    }

    let verified;
    try {
        verified = await jose.jwtVerify(token, keySource, verifyOptions);
    } catch (err) {
        // Safely handle JWKS key rotation ONLY when kid is missing from cached JWKS
        // so invalid signatures on known kids fail immediately without resetting rotation state.
        const isUnknownKid = Boolean(config.jwksUrl && err?.code === 'ERR_JWKS_NO_MATCHING_KEY');
        if (!isUnknownKid) {
            throw err;
        }
        let kidKey = '__default__';
        try {
            const header = jose.decodeProtectedHeader(token);
            if (header && header.kid) kidKey = String(header.kid);
        } catch (_) {}

        const now = Date.now();
        const kidPrev = lastKidRefreshAt.get(kidKey) || 0;
        if (now - kidPrev > JWKS_REFRESH_COOLDOWN_MS && now - lastJwksResetAt > JWKS_GLOBAL_MIN_INTERVAL_MS) {
            lastJwksResetAt = now;
            if (lastKidRefreshAt.size >= 50) lastKidRefreshAt.clear();
            lastKidRefreshAt.set(kidKey, now);
            const refreshedSet = await buildRemoteJwks(true);
            verified = await jose.jwtVerify(token, refreshedSet, verifyOptions);
        } else {
            throw err;
        }
    }

    if (!verified || !verified.payload || typeof verified.payload.exp !== 'number') {
        throw new Error('Callback token missing required expiry claim');
    }
    return verified;
}

async function verifyAbdmCallback(req, res, next) {
    const reqMeta = {
        path: req.path,
        requestId: req.get('REQUEST-ID') || req.get('X-REQUEST-ID') || (req.body && req.body.requestId) || null,
    };
    try {
        if (!config.isConfigured()) return deny(res, 503, 'ABDM is not configured on this server', reqMeta);

        // 1. X-CM-ID validation (case-insensitive header lookup).
        // If X-CM-ID is supplied on ANY callback, it MUST match config.xCmId strictly.
        // Only verified HIE-CM v3 async response callbacks where ABDM omits X-CM-ID
        // (e.g. /api/v3/patients/sms/on-notify) may omit X-CM-ID, and must still pass JWT/correlation checks.
        const rawCmHeader = req.get('X-CM-ID');
        const cmHeaderPresent = rawCmHeader !== undefined;
        const cm = String(rawCmHeader || '').trim().toLowerCase();
        const normalizedPath = String(req.path || '').replace(/\/+$/, '') || '/';
        const allowOmittedCmHeader = !cmHeaderPresent && OPTIONAL_X_CM_ID_CALLBACK_PATH.test(normalizedPath);
        if (cmHeaderPresent) {
            if (!cm) {
                return deny(res, 401, 'Invalid or missing X-CM-ID', reqMeta);
            }
            if (cm !== config.xCmId.toLowerCase()) {
                return deny(res, 401, 'Invalid X-CM-ID header', reqMeta);
            }
        } else if (!allowOmittedCmHeader) {
            return deny(res, 401, 'Missing X-CM-ID header on callback route', reqMeta);
        } else {
            const hasCorrelationProof = Boolean(
                String(req.get('X-HIP-ID') || '').trim() ||
                String(req.get('X-HIU-ID') || '').trim() ||
                (req.body && (
                    (req.body.response && req.body.response.requestId) ||
                    (req.body.resp && req.body.resp.requestId) ||
                    (req.body.notification && (req.body.notification.consentRequestId || req.body.notification.consentId)) ||
                    (req.body.hiRequest && req.body.hiRequest.transactionId) ||
                    req.body.transactionId
                ))
            );
            if (!hasCorrelationProof) {
                return deny(res, 401, 'Missing correlation proof on callback omitting X-CM-ID', reqMeta);
            }
        }
        req.abdmResolvedXCmId = cmHeaderPresent ? cm : String(config.xCmId || '').trim().toLowerCase();

        // 2. Cryptographic signature verification (JWKS or configured public key)
        const isProductionOrStaging =
            ['production', 'staging'].includes(String(process.env.NODE_ENV || '').toLowerCase()) ||
            ['production', 'staging'].includes(String(config.env || '').toLowerCase());
        const hasVerificationKey = Boolean(config.jwksUrl || config.callbackPublicKey);

        const auth = String(req.get('Authorization') || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        let jwtVerified = false;

        if (hasVerificationKey) {
            if (!token) return deny(res, 401, 'Missing bearer token', reqMeta);
            try {
                const verified = await verifySignature(token);
                jwtVerified = true;
                req.abdmJwtPayload = {
                    sub: verified.payload.sub || null,
                    iss: verified.payload.iss || null,
                    exp: verified.payload.exp
                };
            } catch (sigErr) {
                if (sigErr && (sigErr.isOutboundBlocked || sigErr.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) {
                    return deny(res, 503, sigErr.message || 'LOCAL_ABDM_OUTBOUND_BLOCKED', {
                        ...reqMeta,
                        errorCategory: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
                        code: 'LOCAL_ABDM_OUTBOUND_BLOCKED',
                    });
                }
                return deny(res, 401, 'Invalid or expired gateway callback signature', reqMeta);
            }
        } else if (isProductionOrStaging || !config.allowUnsignedCallbacks) {
            return deny(res, 503, 'Callback signature verification is required (configure ABDM_JWKS_URL or ABDM_CALLBACK_PUBLIC_KEY)', reqMeta);
        } else {
            if (!warnedUnsigned) {
                warnedUnsigned = true;
                console.warn('[ABDM] WARNING: callback signature verification is OFF (explicit sandbox opt-in only). Configure ABDM_JWKS_URL.');
            }
        }

        // 3. Basic shape + replay window & mandatory timestamp
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return deny(res, 400, 'Malformed callback body', reqMeta);
        }

        const rawTimestamp = req.get('TIMESTAMP') || (body && body.timestamp);
        if (!rawTimestamp || String(rawTimestamp).trim() === '') {
            if (!jwtVerified && !allowOmittedCmHeader) {
                return deny(res, 400, 'Missing mandatory callback timestamp', reqMeta);
            }
        } else {
            const ts = Date.parse(rawTimestamp);
            if (Number.isNaN(ts)) return deny(res, 400, 'Invalid callback timestamp format', reqMeta);
            if (Math.abs(Date.now() - ts) > DRIFT_MS) return deny(res, 400, 'Callback timestamp outside allowed window', reqMeta);
        }

        return next();
    } catch (err) {
        console.error('[ABDM] callback verification error:', err.message);
        return deny(res, 500, 'Verification error', reqMeta);
    }
}

async function abdmCallbackHandler(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const requestId = String(
        req.get('REQUEST-ID') ||
        req.get('X-REQUEST-ID') ||
        body.requestId ||
        (body.response && body.response.requestId) ||
        (body.resp && body.resp.requestId) ||
        (body.hiRequest && body.hiRequest.transactionId) ||
        body.transactionId ||
        ''
    ).trim();
    if (!requestId) return deny(res, 400, 'REQUEST-ID header is required', { path: req.path });

    const hipId = String(req.get('X-HIP-ID') || (req.body && (req.body.hipId || (req.body.hip && req.body.hip.id) || (req.body.metaData && req.body.metaData.hipId))) || '').trim() || null;
    const hiuId = require('./m3/m3.callback.service').extractSafeHiuId(req);
    // Scan & Share (/patient/share or /api/hiecm/patient-share/v3/share) requires synchronous HTTP 200 ACK per ABDM HIE-CM v3 specification
    const ackStatus = PATIENT_SHARE_CALLBACK_SUFFIX.test(String(req.path || '')) ? 200 : 202;

    let doc;
    try {
        doc = await AbdmInbox.create({ requestId, path: req.path, hipId, hiuId, payload: req.body, status: 'RECEIVED' });
    } catch (err) {
        if (err && err.code === 11000) {
            recordCallbackStat('DUPLICATE', { status: ackStatus, path: req.path, requestId });
            return res.status(ackStatus).json({ status: 'ACK', duplicate: true }); // already have it
        }
        console.error('[ABDM] inbox write failed:', err.message);
        return deny(res, 500, 'Could not record callback', { path: req.path, requestId });
    }

    recordCallbackStat('ACCEPTED', { status: ackStatus, path: req.path, requestId });
    // Log path + id only. Never log the payload (patient identifiers).
    console.log(`[ABDM] callback ${req.path} request-id=${requestId}`);
    res.status(ackStatus).json({ status: 'ACK', requestId });

    setImmediate(() => {
        require('./abdm.inbox.processor').processInbox(doc._id)
            .catch((e) => console.error('[ABDM] processing error:', e.message));
    });
}

function getLastCallbackStats() {
    return {
        totalAccepted: callbackStats.totalAccepted,
        totalDuplicates: callbackStats.totalDuplicates,
        totalRejected: callbackStats.totalRejected,
        lastEvent: callbackStats.lastEvent ? { ...callbackStats.lastEvent } : null,
    };
}

module.exports = { ABDM_CALLBACK_PATH, PATIENT_SHARE_CALLBACK_SUFFIX, abdmCallbackLimiter, verifyAbdmCallback, abdmCallbackHandler, verifySignature, getLastCallbackStats };
