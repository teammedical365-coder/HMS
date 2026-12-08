const rateLimit = require('express-rate-limit');

// Login — 10 attempts per 15 minutes per IP
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    skipSuccessfulRequests: true,
});

// Signup — 5 registrations per hour per IP (prevents account spam)
const signupLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many accounts created from this IP. Try again after an hour.' },
});

// OTP requests — 3 per hour per IP
const otpLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 3,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many OTP requests. Please try again after an hour.' },
});

// General API — generous limit per IP (DoS protection)
// In development the frontend makes many rapid calls (branding, auth-config, tenant-config, pings etc.)
// so we keep this high. Public health/config endpoints are skipped entirely.
const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 2500 : 5000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many requests. Please slow down.' },
    // Skip rate-limiting for lightweight public config endpoints that the frontend polls frequently
    skip: (req) => {
        const skipPaths = [
            '/api/public/auth-config',
            '/api/public/branding',
            '/api/public/tenant-config',
        ];
        return skipPaths.some(p => req.originalUrl.startsWith(p));
    },
});

// Email OTP send — skip successful logins so legitimate users and test suites are not blocked
const emailOtpSendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' && process.env.AUTH_OTP_ENABLED !== 'false' ? 25 : 150,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    skipSuccessfulRequests: true,
});

// Email OTP verify — 10 attempts per 15 min per IP
const emailOtpVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many verification attempts. Please try again after 15 minutes.' },
});

// Password recovery — 5 attempts per 15 min per IP
const passwordRecoveryLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many password recovery attempts. Please try again after 15 minutes.' },
});

// Dedicated Public Configuration Limiter — 300 requests per 5 min per IP
// Protects /branding, /tenant-config, /auth-config against flood/scraping while allowing normal frontend polling
const publicConfigLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many configuration requests. Please slow down.' },
});

// Heavy AI Processing Limiter — 60 requests per 15 min per User/IP
const aiWalletLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip),
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'AI generation limit reached. Please wait a few moments.' },
});

// File Upload Limiter — 40 uploads per 10 min per User/IP
const uploadLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip),
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Upload limit reached. Please wait a few moments before trying again.' },
});

// Global Search Limiter — 120 searches per 5 min per User/IP
const searchLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip),
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many search queries. Please wait a moment.' },
});

// Pacific Demo Login Limiter — 30 demo logins per 15 min per IP
const pacificDemoLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 30 : 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many demo login requests. Please wait a few minutes and try again.' },
});

// Pacific Demo Role Switch Limiter — 60 role switches per 15 min per session/IP
const pacificDemoSwitchLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 60 : 200,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip),
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Demo role switch rate limit reached. Please wait a few moments.' },
});

const path = require('path');

const sanitizeErrorText = (msg) => String(msg || 'Configuration error')
    .replace(/(redis|rediss|mongodb|mongodb\+srv|postgres|postgresql|mysql|amqps?):\/\/[^@\s]+@/gi, '$1://***@')
    .replace(/(password|passwd|secret|token|auth)=([^&\s]+)/gi, '$1=***');

const extractTargetScopeId = (req) => {
    const target =
        (req.params && (req.params.patientId || req.params.sessionId)) ||
        (req.body && (req.body.patientId || req.body.sessionId || req.body.txnId)) ||
        'none';
    return String(target);
};

const isPlatformAdminForRateLimit = (user) => {
    if (!user || typeof user !== 'object') return false;
    if (user.isPacificDemo || user.isDemoAccount) return false;
    if (user.hospitalId) return false;
    if (user._roleData && user._roleData.hospitalId) return false;
    const role = String((user._roleData && user._roleData.name) || user.role || '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
    return role === 'superadmin' || role === 'centraladmin';
};

// Always prefer backend-resolved effectiveHospitalId or verified token user.hospitalId.
// Only verified platform admins may resolve target hospital from explicit request headers/body/query.
const resolveAbdmRateLimitHospitalId = (req) => {
    if (!req) return 'platform';
    if (req.effectiveHospitalId) return String(req.effectiveHospitalId).trim();
    if (req.user && req.user.hospitalId) return String(req.user.hospitalId);
    if (isPlatformAdminForRateLimit(req.user)) {
        const target =
            (req.headers && req.headers['x-hospital-id']) ||
            (req.body && req.body.hospitalId) ||
            (req.query && req.query.hospitalId) ||
            null;
        if (target && String(target).trim()) return String(target).trim();
    }
    if (req.tenant && req.tenant._id) return String(req.tenant._id);
    return 'platform';
};

const abdmActorPatientKey = (req) => {
    const hid = resolveAbdmRateLimitHospitalId(req);
    const uid = req.user?.id || req.user?.userId || req.user?._id || req.ip;
    return `${String(hid)}:${String(uid)}:${extractTargetScopeId(req)}`;
};

const resolveAbdmFlowScope = (req) => {
    const url = String(req.originalUrl || req.baseUrl || req.path || '').toLowerCase();
    if (url.includes('/create/mobile/')) return 'ENROL_MOBILE';
    if (url.includes('/create/email/')) return 'ENROL_EMAIL';
    if (url.includes('/create/')) return 'ENROL';
    if (url.includes('/link/')) return 'LOGIN';
    if (url.includes('/address/')) return 'LOGIN_PHR';
    if (url.includes('/find-mobile/')) return 'SEARCH_MOBILE';
    if (url.includes('/aadhaar-login/')) return 'LOGIN_AADHAAR';
    if (url.includes('/update-mobile/')) return 'UPDATE_MOBILE';
    if (req.body && req.body.mode) {
        const m = String(req.body.mode).trim().toLowerCase();
        if (m === 'create') return 'ENROL';
        if (m === 'link') return 'LOGIN';
        if (m === 'address') return 'LOGIN_PHR';
        if (m === 'aadhaar_login') return 'LOGIN_AADHAAR';
        if (m === 'find_mobile') return 'SEARCH_MOBILE';
    }
    if (req.body && req.body.flow) return String(req.body.flow).trim().toUpperCase();
    return 'ABHA';
};

// Keys resend/OTP limits by tenant + flow + patient/session (ignoring user-supplied txnId when patientId/sessionId is known
// so changing txnId cannot bypass resend quotas or cooldowns).
const abdmOtpResendKey = (req) => {
    const hid = resolveAbdmRateLimitHospitalId(req);
    const flow = resolveAbdmFlowScope(req);
    const scopeTarget =
        (req.params && (req.params.patientId || req.params.sessionId)) ||
        (req.body && (req.body.patientId || req.body.sessionId)) ||
        (req.body && req.body.txnId) ||
        (req.user?.id || req.user?.userId || req.user?._id || req.ip);
    return `resend:${String(hid)}:${flow}:${String(scopeTarget)}`;
};

const abdmOtpResendFloodKey = (req) => {
    const hid = resolveAbdmRateLimitHospitalId(req);
    const flow = resolveAbdmFlowScope(req);
    const scopeTarget =
        (req.params && (req.params.patientId || req.params.sessionId)) ||
        (req.body && (req.body.patientId || req.body.sessionId)) ||
        (req.body && req.body.txnId) ||
        (req.user?.id || req.user?.userId || req.user?._id || req.ip);
    return `resend_flood:${String(hid)}:${flow}:${String(scopeTarget)}`;
};

const REQUIRED_ABDM_STORE_METHODS = ['increment', 'decrement', 'resetKey'];
let abdmExternalStoreFactory = null;
let abdmStoreEpoch = 0;
const abdmStoreResetListeners = new Set();

const cachedAbdmLimiters = {
    gen: null,
    resend: null,
    resendFlood: null,
    genUser: null,
    verify: null,
    status: null,
};

function isAbdmMultiInstanceProd() {
    const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    const isMultiInstance =
        String(process.env.ABDM_MULTI_INSTANCE || '').toLowerCase() === 'true' ||
        Number(process.env.WEB_CONCURRENCY) > 1 ||
        (process.env.NODE_APP_INSTANCE !== undefined && Number(process.env.NODE_APP_INSTANCE) > 0);
    return isProd && isMultiInstance;
}

function registerAbdmStoreResetListener(fn) {
    if (typeof fn === 'function') {
        abdmStoreResetListeners.add(fn);
    }
    return () => abdmStoreResetListeners.delete(fn);
}

function clearCachedAbdmLimiters() {
    for (const key of Object.keys(cachedAbdmLimiters)) {
        cachedAbdmLimiters[key] = null;
    }
    for (const listener of abdmStoreResetListeners) {
        try {
            listener(abdmStoreEpoch);
        } catch (_) {
            // Listener cleanup should not break factory reset
        }
    }
}

function setAbdmRateLimitStoreFactory(factoryFn) {
    if (factoryFn !== null && factoryFn !== undefined && typeof factoryFn !== 'function') {
        throw new Error('[ABDM RateLimiter Config Error] Registered ABDM store factory must be a function or null.');
    }
    abdmExternalStoreFactory = typeof factoryFn === 'function' ? factoryFn : null;
    abdmStoreEpoch += 1;
    clearCachedAbdmLimiters();
}

function loadExternalStoreModule(modPath) {
    const cleanPath = String(modPath || '').trim();
    try {
        return require(cleanPath);
    } catch (primaryErr) {
        if (cleanPath.startsWith('.')) {
            const resolvedFromServerRoot = path.resolve(__dirname, '../..', cleanPath);
            return require(resolvedFromServerRoot);
        }
        throw primaryErr;
    }
}

function assertValidAbdmStoreInterface(store, prefix) {
    const missing = REQUIRED_ABDM_STORE_METHODS.filter(
        (methodName) => !store || typeof store !== 'object' || typeof store[methodName] !== 'function'
    );
    if (missing.length > 0) {
        throw new Error(
            `[ABDM RateLimiter Config Error] Shared rate-limit store for '${prefix}' must implement increment(), decrement(), and resetKey() methods (missing: ${missing.join(', ')}).`
        );
    }
    if (store.resetAll !== undefined && typeof store.resetAll !== 'function') {
        throw new Error(
            `[ABDM RateLimiter Config Error] Shared rate-limit store for '${prefix}' defines resetAll but it is not a function.`
        );
    }
    if (store.init !== undefined && typeof store.init !== 'function') {
        throw new Error(
            `[ABDM RateLimiter Config Error] Shared rate-limit store for '${prefix}' defines init but it is not a function.`
        );
    }
}

function assertValidExternalDescriptorInterface(exported, label) {
    // Non-instantiating structural check: if adapter exposes a Store prototype/class or static methods,
    // verify the full express-rate-limit Store contract before allowing startup to proceed.
    if (typeof exported === 'function' && exported.prototype) {
        const proto = exported.prototype;
        const hasAnyStoreMethod = REQUIRED_ABDM_STORE_METHODS.some((m) => typeof proto[m] === 'function');
        if (hasAnyStoreMethod || exported.isStoreClass === true) {
            const missing = REQUIRED_ABDM_STORE_METHODS.filter((m) => typeof proto[m] !== 'function');
            if (missing.length > 0) {
                throw new Error(
                    `[ABDM RateLimiter Config Error] ${label} Store class must implement increment(), decrement(), and resetKey() (missing: ${missing.join(', ')}).`
                );
            }
        }
    }
    if (exported && typeof exported === 'object') {
        if (exported.StoreClass && typeof exported.StoreClass === 'function' && exported.StoreClass.prototype) {
            assertValidExternalDescriptorInterface(exported.StoreClass, label);
        }
        const hasAnyDirectMethod = REQUIRED_ABDM_STORE_METHODS.some((m) => typeof exported[m] === 'function');
        if (hasAnyDirectMethod) {
            const missing = REQUIRED_ABDM_STORE_METHODS.filter((m) => typeof exported[m] !== 'function');
            if (missing.length > 0) {
                throw new Error(
                    `[ABDM RateLimiter Config Error] ${label} store adapter must implement increment(), decrement(), and resetKey() (missing: ${missing.join(', ')}).`
                );
            }
        }
    }
}

function buildAbdmStore(prefix) {
    try {
        let store;
        if (abdmExternalStoreFactory) {
            assertValidExternalDescriptorInterface(abdmExternalStoreFactory, 'Registered ABDM store factory');
            store = abdmExternalStoreFactory(prefix);
        } else {
            const modPath = String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || '').trim();
            if (!modPath) {
                if (isAbdmMultiInstanceProd()) {
                    throw new Error(
                        '[ABDM RateLimiter Config Error] Multi-instance production deployment requires a shared ABDM rate-limit store (set ABDM_RATE_LIMIT_STORE_MODULE or register setAbdmRateLimitStoreFactory); in-memory stores are not cluster-safe.'
                    );
                }
                return undefined; // Defaults to express-rate-limit MemoryStore for single-instance dev/standalone runs
            }
            const mod = loadExternalStoreModule(modPath);
            if (typeof mod === 'function') store = mod(prefix);
            else if (mod && typeof mod.createStore === 'function') store = mod.createStore(prefix);
        }

        assertValidAbdmStoreInterface(store, prefix);
        return store;
    } catch (err) {
        throw new Error(sanitizeErrorText(err.message));
    }
}

function validateExternalStoreConfiguration(modPath) {
    try {
        if (abdmExternalStoreFactory) {
            if (typeof abdmExternalStoreFactory !== 'function') {
                throw new Error('[ABDM RateLimiter Config Error] Registered ABDM store factory must be a function.');
            }
            assertValidExternalDescriptorInterface(abdmExternalStoreFactory, 'Registered ABDM store factory');
            return true;
        }
        const cleanMod = String(modPath || '').trim();
        if (!cleanMod) return false;
        const mod = loadExternalStoreModule(cleanMod);
        if (typeof mod !== 'function' && !(mod && typeof mod.createStore === 'function')) {
            throw new Error(
                '[ABDM RateLimiter Config Error] ABDM_RATE_LIMIT_STORE_MODULE must export a factory function or { createStore(prefix) }.'
            );
        }
        assertValidExternalDescriptorInterface(mod, 'ABDM_RATE_LIMIT_STORE_MODULE');
        return true;
    } catch (err) {
        throw new Error(sanitizeErrorText(err.message));
    }
}

function validateAbdmRateLimiterConfig() {
    const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    const isMultiInstance =
        String(process.env.ABDM_MULTI_INSTANCE || '').toLowerCase() === 'true' ||
        Number(process.env.WEB_CONCURRENCY) > 1 ||
        (process.env.NODE_APP_INSTANCE !== undefined && Number(process.env.NODE_APP_INSTANCE) > 0);
    const modPath = String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || '').trim();
    const hasSharedStore = Boolean(abdmExternalStoreFactory || modPath);

    if (isProd && isMultiInstance && !hasSharedStore) {
        throw new Error(
            '[ABDM RateLimiter Config Error] Multi-instance production deployment requires a shared ABDM rate-limit store (set ABDM_RATE_LIMIT_STORE_MODULE or register setAbdmRateLimitStoreFactory); in-memory stores are not cluster-safe.'
        );
    }
    if (hasSharedStore) {
        validateExternalStoreConfiguration(modPath);
    }
    return { ok: true, isProd, isMultiInstance, hasSharedStore };
}

function getOrCreateAbdmLimiter(slotKey, prefix, buildOptions) {
    const current = cachedAbdmLimiters[slotKey];
    if (current && current.epoch === abdmStoreEpoch) {
        return current.instance;
    }
    const opts = buildOptions();
    const instance = rateLimit({
        ...opts,
        store: buildAbdmStore(prefix),
        validate: {
            ...(opts.validate || {}),
            creationStack: false,
        },
    });
    cachedAbdmLimiters[slotKey] = {
        epoch: abdmStoreEpoch,
        instance,
        hasSharedStore: Boolean(abdmExternalStoreFactory || String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || '').trim()),
    };
    return instance;
}

function createDynamicLimiterProxy(slotKey, getterFn, { wrapResOnce = false } = {}) {
    const middleware = (req, res, next) => {
        if (wrapResOnce && res && typeof res.once !== 'function') {
            res.once = () => res;
        }
        return getterFn()(req, res, next);
    };
    middleware.resetKey = (key) => getterFn().resetKey(key);
    middleware.getKey = (key) => getterFn().getKey(key);
    return middleware;
}

// ABHA OTP Generation Limiter — per-tenant + per-user + per-patient/session (5 OTP generations per 15 min)
const getAbdmOtpGenerateLimiter = () => getOrCreateAbdmLimiter('gen', 'abdm_otp_gen', () => ({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.ABDM_OTP_GENERATE_MAX) || 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: abdmActorPatientKey,
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many ABDM OTP requests for this session or patient. Please wait before trying again.' },
}));
const abdmOtpGenerateLimiter = createDynamicLimiterProxy('gen', getAbdmOtpGenerateLimiter);

// ABHA OTP Resend Business Limiter — counts successful 2xx/3xx resends (max 2 per 30-min lockout window)
// Rejected cooldown / FAILED / EXPIRED / downstream error attempts do not burn the 2-resend allowance here,
// while abdmOtpResendFloodLimiter + abdmOtpGenerateUserLimiter separately cap raw HTTP floods regardless of status.
const getAbdmOtpResendLimiter = () => getOrCreateAbdmLimiter('resend', 'abdm_otp_resend', () => ({
    windowMs: Number(process.env.ABDM_OTP_RESEND_LOCK_MS) || 30 * 60 * 1000,
    max: Number(process.env.ABDM_OTP_MAX_RESENDS) || 2,
    skipFailedRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: abdmOtpResendKey,
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Maximum OTP resend attempts reached. Please try again after 30 mins' },
}));
const abdmOtpResendLimiter = createDynamicLimiterProxy('resend', getAbdmOtpResendLimiter, { wrapResOnce: true });

// ABHA OTP Resend HTTP Flood Guard — counts ALL resend HTTP attempts (including rejected/failed requests)
// to prevent repeated endpoint spam without burning the user's successful resend quota.
function getAbdmOtpResendFloodLimiter() {
    return getOrCreateAbdmLimiter('resendFlood', 'abdm_otp_resend_flood', () => ({
        windowMs: Number(process.env.ABDM_OTP_RESEND_FLOOD_WINDOW_MS) || 15 * 60 * 1000,
        max: Number(process.env.ABDM_OTP_RESEND_FLOOD_MAX) || 10,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: abdmOtpResendFloodKey,
        validate: { keyGeneratorIpFallback: false },
        message: { success: false, message: 'Too many OTP resend requests. Please wait before trying again.' },
    }));
}
const abdmOtpResendFloodLimiter = createDynamicLimiterProxy('resendFlood', getAbdmOtpResendFloodLimiter);

async function resetAbdmOtpResendKey({
    hospitalId = null,
    flow = 'ABHA',
    patientId = null,
    sessionId = null,
    txnId = null,
} = {}) {
    const scopeTarget = patientId || sessionId || txnId || null;
    if (!scopeTarget) return false;
    const hid = hospitalId ? String(hospitalId) : 'platform';
    const flowNorm = String(flow || 'ABHA').trim().toUpperCase();
    const key = `resend:${hid}:${flowNorm}:${String(scopeTarget)}`;
    const limiter = getAbdmOtpResendLimiter();
    if (limiter && typeof limiter.resetKey === 'function') {
        await Promise.resolve(limiter.resetKey(key)).catch(() => {});
        return key;
    }
    return false;
}

// ABHA OTP Generation Per-User Cap — prevents spamming across many patients (25 per 15 min per tenant user)
const getAbdmOtpGenerateUserLimiter = () => getOrCreateAbdmLimiter('genUser', 'abdm_otp_gen_user', () => ({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.ABDM_OTP_USER_GENERATE_MAX) || 25,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `abdm_gen_user:${resolveAbdmRateLimitHospitalId(req)}:${String(req.user?.id || req.user?.userId || req.user?._id || req.ip)}`,
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many ABDM OTP generation requests from your account. Please slow down.' },
}));
const abdmOtpGenerateUserLimiter = createDynamicLimiterProxy('genUser', getAbdmOtpGenerateUserLimiter);

// ABHA OTP Verification Limiter — per-tenant + per-user + per-patient/session (10 attempts per 15 min)
const getAbdmOtpVerifyLimiter = () => getOrCreateAbdmLimiter('verify', 'abdm_otp_verify', () => ({
    windowMs: 15 * 60 * 1000,
    max: Number(process.env.ABDM_OTP_VERIFY_MAX) || 10,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: abdmActorPatientKey,
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many ABDM OTP verification attempts. Please wait and try again.' },
}));
const abdmOtpVerifyLimiter = createDynamicLimiterProxy('verify', getAbdmOtpVerifyLimiter);

// ABHA Status & Session Read Limiter — 120 reads per 5 min per tenant user
const getAbdmStatusLimiter = () => getOrCreateAbdmLimiter('status', 'abdm_status', () => ({
    windowMs: 5 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `abdm_status:${resolveAbdmRateLimitHospitalId(req)}:${String(req.user?.id || req.user?.userId || req.user?._id || req.ip)}`,
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many ABHA requests. Please slow down.' },
}));
const abdmStatusLimiter = createDynamicLimiterProxy('status', getAbdmStatusLimiter);

// Eagerly instantiate the 5 core limiters at module load ONLY when env store module is configured before require,
// failing fast on invalid adapter interfaces while keeping zero premature calls for post-import factory registration.
if (String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || '').trim()) {
    getAbdmOtpGenerateLimiter();
    getAbdmOtpResendLimiter();
    getAbdmOtpGenerateUserLimiter();
    getAbdmOtpVerifyLimiter();
    getAbdmStatusLimiter();
}

module.exports = { 
    loginLimiter, 
    signupLimiter, 
    otpLimiter, 
    generalLimiter, 
    emailOtpSendLimiter, 
    emailOtpVerifyLimiter, 
    passwordRecoveryLimiter,
    publicConfigLimiter,
    aiWalletLimiter,
    uploadLimiter,
    searchLimiter,
    pacificDemoLoginLimiter,
    pacificDemoSwitchLimiter,
    abdmOtpGenerateLimiter,
    abdmOtpResendLimiter,
    abdmOtpResendFloodLimiter,
    getAbdmOtpResendFloodLimiter,
    abdmOtpGenerateUserLimiter,
    abdmOtpVerifyLimiter,
    abdmStatusLimiter,
    abdmActorPatientKey,
    abdmOtpResendKey,
    abdmOtpResendFloodKey,
    resolveAbdmRateLimitHospitalId,
    resetAbdmOtpResendKey,
    buildAbdmStore,
    validateExternalStoreConfiguration,
    assertValidAbdmStoreInterface,
    registerAbdmStoreResetListener,
    setAbdmRateLimitStoreFactory,
    validateAbdmRateLimiterConfig
};
