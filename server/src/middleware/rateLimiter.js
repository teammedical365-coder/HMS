const path = require('path');
const rateLimit = require('express-rate-limit');

const cachedAppLimiters = {};

// General / App Limiters lazily created so shared Redis / external stores can be registered or configured cleanly
const getLoginLimiter = () => getOrCreateAbdmLimiter('app_login', 'app_login', () => ({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    skipSuccessfulRequests: true,
}), { allowFallback: true });
const loginLimiter = (req, res, next) => getLoginLimiter()(req, res, next);
loginLimiter.resetKey = (key) => getLoginLimiter().resetKey(key);

const getSignupLimiter = () => getOrCreateAbdmLimiter('app_signup', 'app_signup', () => ({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many accounts created from this IP. Try again after an hour.' },
}), { allowFallback: true });
const signupLimiter = (req, res, next) => getSignupLimiter()(req, res, next);
signupLimiter.resetKey = (key) => getSignupLimiter().resetKey(key);

const getOtpLimiter = () => getOrCreateAbdmLimiter('app_otp', 'app_otp', () => ({
    windowMs: 60 * 60 * 1000,
    max: 3,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many OTP requests. Please try again after an hour.' },
}), { allowFallback: true });
const otpLimiter = (req, res, next) => getOtpLimiter()(req, res, next);
otpLimiter.resetKey = (key) => getOtpLimiter().resetKey(key);

// General API — tenant & IP scoped per cluster/instance
const getGeneralLimiter = () => getOrCreateAbdmLimiter('app_general', 'app_general', () => ({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 2500 : 5000,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        const hosp = req.user?.hospitalId ? `hosp:${String(req.user.hospitalId)}` : 'global';
        const actor = req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : (req.ip || 'unknown');
        return `${hosp}:${actor}`;
    },
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many requests. Please slow down.' },
    // Skip rate-limiting for lightweight public config endpoints that the frontend polls frequently
    skip: (req) => {
        const skipPaths = [
            '/api/public/auth-config',
            '/api/public/branding',
            '/api/public/tenant-config',
        ];
        return skipPaths.some(p => (req.originalUrl || '').startsWith(p));
    },
}), { allowFallback: true });
const generalLimiter = (req, res, next) => getGeneralLimiter()(req, res, next);
generalLimiter.resetKey = (key) => getGeneralLimiter().resetKey(key);

const getEmailOtpSendLimiter = () => getOrCreateAbdmLimiter('app_email_otp_send', 'app_email_otp_send', () => ({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' && process.env.AUTH_OTP_ENABLED !== 'false' ? 25 : 150,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    skipSuccessfulRequests: true,
}), { allowFallback: true });
const emailOtpSendLimiter = (req, res, next) => getEmailOtpSendLimiter()(req, res, next);
emailOtpSendLimiter.resetKey = (key) => getEmailOtpSendLimiter().resetKey(key);

const getEmailOtpVerifyLimiter = () => getOrCreateAbdmLimiter('app_email_otp_verify', 'app_email_otp_verify', () => ({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many verification attempts. Please try again after 15 minutes.' },
}), { allowFallback: true });
const emailOtpVerifyLimiter = (req, res, next) => getEmailOtpVerifyLimiter()(req, res, next);
emailOtpVerifyLimiter.resetKey = (key) => getEmailOtpVerifyLimiter().resetKey(key);

const getPasswordRecoveryLimiter = () => getOrCreateAbdmLimiter('app_pwd_recovery', 'app_pwd_recovery', () => ({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many password recovery attempts. Please try again after 15 minutes.' },
}), { allowFallback: true });
const passwordRecoveryLimiter = (req, res, next) => getPasswordRecoveryLimiter()(req, res, next);
passwordRecoveryLimiter.resetKey = (key) => getPasswordRecoveryLimiter().resetKey(key);

const getPublicConfigLimiter = () => getOrCreateAbdmLimiter('app_public_cfg', 'app_public_cfg', () => ({
    windowMs: 5 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many configuration requests. Please slow down.' },
}), { allowFallback: true });
const publicConfigLimiter = (req, res, next) => getPublicConfigLimiter()(req, res, next);
publicConfigLimiter.resetKey = (key) => getPublicConfigLimiter().resetKey(key);

const getAiWalletLimiter = () => getOrCreateAbdmLimiter('app_ai_wallet', 'app_ai_wallet', () => ({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        const hosp = req.user?.hospitalId ? `hosp:${String(req.user.hospitalId)}:` : '';
        return `${hosp}${req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip}`;
    },
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'AI generation limit reached. Please wait a few moments.' },
}), { allowFallback: true });
const aiWalletLimiter = (req, res, next) => getAiWalletLimiter()(req, res, next);
aiWalletLimiter.resetKey = (key) => getAiWalletLimiter().resetKey(key);

const getUploadLimiter = () => getOrCreateAbdmLimiter('app_upload', 'app_upload', () => ({
    windowMs: 10 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        const hosp = req.user?.hospitalId ? `hosp:${String(req.user.hospitalId)}:` : '';
        return `${hosp}${req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip}`;
    },
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Upload limit reached. Please wait a few moments before trying again.' },
}), { allowFallback: true });
const uploadLimiter = (req, res, next) => getUploadLimiter()(req, res, next);
uploadLimiter.resetKey = (key) => getUploadLimiter().resetKey(key);

const getSearchLimiter = () => getOrCreateAbdmLimiter('app_search', 'app_search', () => ({
    windowMs: 5 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        const hosp = req.user?.hospitalId ? `hosp:${String(req.user.hospitalId)}:` : '';
        return `${hosp}${req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip}`;
    },
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Too many search queries. Please wait a moment.' },
}), { allowFallback: true });
const searchLimiter = (req, res, next) => getSearchLimiter()(req, res, next);
searchLimiter.resetKey = (key) => getSearchLimiter().resetKey(key);

const getPacificDemoLoginLimiter = () => getOrCreateAbdmLimiter('app_demo_login', 'app_demo_login', () => ({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 30 : 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many demo login requests. Please wait a few minutes and try again.' },
}), { allowFallback: true });
const pacificDemoLoginLimiter = (req, res, next) => getPacificDemoLoginLimiter()(req, res, next);
pacificDemoLoginLimiter.resetKey = (key) => getPacificDemoLoginLimiter().resetKey(key);

const getPacificDemoSwitchLimiter = () => getOrCreateAbdmLimiter('app_demo_switch', 'app_demo_switch', () => ({
    windowMs: 15 * 60 * 1000,
    max: process.env.NODE_ENV === 'production' ? 60 : 200,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.user?.id || req.user?.userId ? String(req.user.id || req.user.userId) : req.ip),
    validate: { keyGeneratorIpFallback: false },
    message: { success: false, message: 'Demo role switch rate limit reached. Please wait a few moments.' },
}), { allowFallback: true });
const pacificDemoSwitchLimiter = (req, res, next) => getPacificDemoSwitchLimiter()(req, res, next);
pacificDemoSwitchLimiter.resetKey = (key) => getPacificDemoSwitchLimiter().resetKey(key);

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
    for (const key of Object.keys(cachedAppLimiters)) {
        delete cachedAppLimiters[key];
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

function hasRedisUrlConfigured() {
    return Boolean(String(process.env.ABDM_REDIS_URL || process.env.REDIS_URL || '').trim());
}

function resolveConfiguredStoreModulePath() {
    const explicitMod = String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || '').trim();
    if (explicitMod) return explicitMod;
    if (hasRedisUrlConfigured()) {
        return path.join(__dirname, '../modules/abdm/abdm.redisStore.js');
    }
    return '';
}

function buildAbdmStore(prefix, storeOptions) {
    try {
        let store;
        if (abdmExternalStoreFactory) {
            assertValidExternalDescriptorInterface(abdmExternalStoreFactory, 'Registered ABDM store factory');
            store = storeOptions !== undefined ? abdmExternalStoreFactory(prefix, storeOptions) : abdmExternalStoreFactory(prefix);
        } else {
            const modPath = resolveConfiguredStoreModulePath();
            if (!modPath) {
                if (isAbdmMultiInstanceProd()) {
                    throw new Error(
                        '[ABDM RateLimiter Config Error] Multi-instance production deployment requires a shared ABDM rate-limit store (set REDIS_URL / ABDM_REDIS_URL / ABDM_RATE_LIMIT_STORE_MODULE or register setAbdmRateLimitStoreFactory); in-memory stores are not cluster-safe.'
                    );
                }
                return undefined; // Defaults to express-rate-limit MemoryStore for single-instance dev/standalone runs
            }
            const mod = loadExternalStoreModule(modPath);
            if (typeof mod === 'function') store = storeOptions !== undefined ? mod(prefix, storeOptions) : mod(prefix);
            else if (mod && typeof mod.createStore === 'function') store = storeOptions !== undefined ? mod.createStore(prefix, storeOptions) : mod.createStore(prefix);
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
        if (typeof mod.validateRedisConfig === 'function' && hasRedisUrlConfigured()) {
            mod.validateRedisConfig({ requireConfigured: true });
        }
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
    const modPath = resolveConfiguredStoreModulePath();
    const hasSharedStore = Boolean(abdmExternalStoreFactory || modPath);

    if (isProd && isMultiInstance && !hasSharedStore) {
        throw new Error(
            '[ABDM RateLimiter Config Error] Multi-instance production deployment requires a shared ABDM rate-limit store (set REDIS_URL / ABDM_REDIS_URL / ABDM_RATE_LIMIT_STORE_MODULE or register setAbdmRateLimitStoreFactory); in-memory stores are not cluster-safe.'
        );
    }
    if (hasSharedStore) {
        validateExternalStoreConfiguration(modPath);
    }
    return {
        ok: true,
        isProd,
        isMultiInstance,
        hasSharedStore,
        storeSource: abdmExternalStoreFactory
            ? 'external_factory'
            : (String(process.env.ABDM_RATE_LIMIT_STORE_MODULE || '').trim()
                ? 'ABDM_RATE_LIMIT_STORE_MODULE'
                : (hasRedisUrlConfigured() ? 'REDIS_URL' : 'memory')),
    };
}

function getOrCreateAbdmLimiter(slotKey, prefix, buildOptions, storeOptions = undefined) {
    const isAppSlot = Object.prototype.hasOwnProperty.call(cachedAppLimiters, slotKey) || !Object.prototype.hasOwnProperty.call(cachedAbdmLimiters, slotKey);
    const targetCache = isAppSlot ? cachedAppLimiters : cachedAbdmLimiters;
    const current = targetCache[slotKey];
    if (current && current.epoch === abdmStoreEpoch) {
        return current.instance;
    }
    const opts = buildOptions();
    const instance = rateLimit({
        ...opts,
        store: buildAbdmStore(prefix, storeOptions),
        validate: {
            ...(opts.validate || {}),
            creationStack: false,
        },
    });
    targetCache[slotKey] = {
        epoch: abdmStoreEpoch,
        instance,
        hasSharedStore: Boolean(abdmExternalStoreFactory || resolveConfiguredStoreModulePath()),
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
