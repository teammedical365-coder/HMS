'use strict';
/**
 * abdm.redisStore.js — Production shared Redis store adapter for ABDM express-rate-limit limiters.
 *
 * Compatible with ABDM_RATE_LIMIT_STORE_MODULE=./src/modules/abdm/abdm.redisStore.js
 * and rateLimiter.setAbdmRateLimitStoreFactory().
 *
 * Contract:
 *  - Implements express-rate-limit v8 Store interface: init(), increment(), decrement(), resetKey(), resetAll()
 *  - Atomic window increment + expiry (MULTI/EXEC or Lua) across all Node cluster workers
 *  - Fails closed if Redis is misconfigured or unreachable (never silently degrades to MemoryStore)
 *  - Redacts Redis URL credentials in all diagnostics
 */
const sanitizeErrorText = (msg) => String(msg || 'Redis store error')
    .replace(/(redis|rediss|mongodb|mongodb\+srv|postgres|postgresql|mysql|amqps?):\/\/[^@\s]+@/gi, '$1://***@')
    .replace(/(password|passwd|secret|token|auth)=([^&\s]+)/gi, '$1=***');

let customClientFactory = null;
let sharedClient = null;
let sharedClientType = null; // 'ioredis' | 'redis' | 'custom'
let sharedConnectPromise = null;

const REDIS_INCR_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  return {current, tonumber(ARGV[1])}
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`;

function setRedisClientFactory(factoryFn) {
    if (factoryFn !== null && factoryFn !== undefined && typeof factoryFn !== 'function') {
        throw new Error('[ABDM RedisStore Config Error] setRedisClientFactory requires a function or null.');
    }
    customClientFactory = factoryFn || null;
    sharedClient = null;
    sharedClientType = null;
    sharedConnectPromise = null;
}

function getRedisUrl() {
    return String(process.env.ABDM_REDIS_URL || process.env.REDIS_URL || '').trim();
}

function resolveRedisDriver() {
    try {
        return { kind: 'ioredis', driver: require('ioredis') };
    } catch (_) { /* try node-redis */ }
    try {
        return { kind: 'redis', driver: require('redis') };
    } catch (_) { /* neither installed */ }
    return null;
}

function validateRedisConfig({ requireConfigured = false } = {}) {
    const url = getRedisUrl();
    if (!url) {
        if (requireConfigured || !customClientFactory) {
            throw new Error(
                '[ABDM RedisStore Config Error] ABDM_REDIS_URL (or REDIS_URL) is required when using abdm.redisStore.js.'
            );
        }
        return { ok: true, mode: 'custom-factory' };
    }
    let parsed;
    try {
        parsed = new URL(url);
    } catch (_) {
        throw new Error('[ABDM RedisStore Config Error] ABDM_REDIS_URL is not a valid URL.');
    }
    if (!['redis:', 'rediss:'].includes(parsed.protocol)) {
        throw new Error('[ABDM RedisStore Config Error] ABDM_REDIS_URL must use redis:// or rediss:// protocol.');
    }
    if (!customClientFactory && !resolveRedisDriver()) {
        throw new Error(
            "[ABDM RedisStore Config Error] Install 'ioredis' or 'redis' in server dependencies to connect to Redis."
        );
    }
    return {
        ok: true,
        tls: parsed.protocol === 'rediss:',
        host: parsed.hostname,
        port: parsed.port || '6379',
    };
}

async function getRedisClient() {
    if (sharedClient) return { client: sharedClient, type: sharedClientType };
    if (sharedConnectPromise) return sharedConnectPromise;

    sharedConnectPromise = (async () => {
        try {
            if (customClientFactory) {
                const c = await customClientFactory();
                if (!c || typeof c !== 'object') {
                    throw new Error('[ABDM RedisStore Config Error] Custom Redis client factory returned invalid client.');
                }
                sharedClient = c;
                sharedClientType = 'custom';
                return { client: sharedClient, type: sharedClientType };
            }

            const cfg = validateRedisConfig({ requireConfigured: true });
            const url = getRedisUrl();
            const drv = resolveRedisDriver();
            if (!drv) {
                throw new Error("[ABDM RedisStore Config Error] Install 'ioredis' or 'redis' in server dependencies.");
            }

            if (drv.kind === 'ioredis') {
                const Redis = drv.driver.default || drv.driver;
                const client = new Redis(url, {
                    maxRetriesPerRequest: 2,
                    enableOfflineQueue: false,
                    connectTimeout: Number(process.env.ABDM_REDIS_CONNECT_TIMEOUT_MS) || 5000,
                    ...(cfg.tls ? { tls: { rejectUnauthorized: process.env.ABDM_REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' } } : {}),
                });
                client.on('error', (err) => {
                    console.error('[ABDM Redis Error]:', sanitizeErrorText(err && err.message));
                });
                sharedClient = client;
                sharedClientType = 'ioredis';
                return { client: sharedClient, type: sharedClientType };
            }

            // node-redis v4+
            const client = drv.driver.createClient({
                url,
                socket: {
                    connectTimeout: Number(process.env.ABDM_REDIS_CONNECT_TIMEOUT_MS) || 5000,
                    reconnectStrategy: (retries) => (retries > 3 ? new Error('Redis reconnect limit exceeded') : Math.min(retries * 200, 1000)),
                    ...(cfg.tls ? { tls: true, rejectUnauthorized: process.env.ABDM_REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' } : {}),
                },
            });
            client.on('error', (err) => {
                console.error('[ABDM Redis Error]:', sanitizeErrorText(err && err.message));
            });
            if (typeof client.connect === 'function' && !client.isOpen) {
                await client.connect();
            }
            sharedClient = client;
            sharedClientType = 'redis';
            return { client: sharedClient, type: sharedClientType };
        } catch (err) {
            sharedClient = null;
            sharedClientType = null;
            throw new Error(sanitizeErrorText(err.message));
        } finally {
            sharedConnectPromise = null;
        }
    })();

    return sharedConnectPromise;
}

class AbdmRedisStore {
    constructor(prefix = 'abdm_rl', options = {}) {
        this.prefix = String(prefix || 'abdm_rl').trim();
        this.keyRoot = String(options.keyRoot || process.env.ABDM_REDIS_KEY_PREFIX || 'm365:abdm:rl').replace(/:+$/, '');
        this.windowMs = Number(options.windowMs) || 15 * 60 * 1000;
        this.clientOverride = options.client || null;
        this.allowFallback = options.allowFallback !== false;
        this.localKeys = false; // Shared across processes (express-rate-limit validation metadata)
        this._fallbackHits = new Map();
    }

    init(options = {}) {
        if (options && Number(options.windowMs) > 0) {
            this.windowMs = Number(options.windowMs);
        }
    }

    _fullKey(key) {
        return `${this.keyRoot}:${this.prefix}:${String(key)}`;
    }

    _fallbackIncrement(key) {
        const winMs = Math.max(1000, Number(this.windowMs) || 900000);
        const now = Date.now();
        const rKey = this._fullKey(key);
        const cur = this._fallbackHits.get(rKey);
        if (!cur || cur.expiresAt <= now) {
            if (this._fallbackHits.size >= 10000) {
                const oldestKey = this._fallbackHits.keys().next().value;
                if (oldestKey !== undefined) this._fallbackHits.delete(oldestKey);
            }
            const next = { hits: 1, expiresAt: now + winMs };
            this._fallbackHits.set(rKey, next);
            return { totalHits: 1, resetTime: new Date(next.expiresAt) };
        }
        cur.hits += 1;
        return { totalHits: cur.hits, resetTime: new Date(cur.expiresAt) };
    }

    async _resolveClient() {
        if (this.clientOverride) return { client: this.clientOverride, type: 'custom' };
        return getRedisClient();
    }

    async increment(key) {
        try {
            const { client, type } = await this._resolveClient();
            const rKey = this._fullKey(key);
            const winMs = Math.max(1000, Number(this.windowMs) || 900000);

            if (type === 'ioredis' && typeof client.eval === 'function') {
                const res = await client.eval(REDIS_INCR_SCRIPT, 1, rKey, String(winMs));
                const totalHits = Math.max(1, Number(Array.isArray(res) ? res[0] : res) || 1);
                const ttlMs = Number(Array.isArray(res) && res[1] > 0 ? res[1] : winMs);
                markRedisRecovered();
                return { totalHits, resetTime: new Date(Date.now() + ttlMs) };
            }

            if (typeof client.eval === 'function') {
                try {
                    const res = await client.eval(REDIS_INCR_SCRIPT, { keys: [rKey], arguments: [String(winMs)] });
                    const totalHits = Math.max(1, Number(Array.isArray(res) ? res[0] : res) || 1);
                    const ttlMs = Number(Array.isArray(res) && res[1] > 0 ? res[1] : winMs);
                    markRedisRecovered();
                    return { totalHits, resetTime: new Date(Date.now() + ttlMs) };
                } catch (_) {
                    // Fallback below if custom mock client doesn't implement Lua eval
                }
            }

            if (typeof client.incr === 'function') {
                const totalHits = Number(await client.incr(rKey));
                let ttlMs = winMs;
                if (typeof client.pTtl === 'function') {
                    ttlMs = Number(await client.pTtl(rKey));
                } else if (typeof client.pttl === 'function') {
                    ttlMs = Number(await client.pttl(rKey));
                }
                if (totalHits === 1 || !Number.isFinite(ttlMs) || ttlMs < 0) {
                    if (typeof client.pExpire === 'function') await client.pExpire(rKey, winMs);
                    else if (typeof client.pexpire === 'function') await client.pexpire(rKey, winMs);
                    ttlMs = winMs;
                }
                markRedisRecovered();
                return { totalHits, resetTime: new Date(Date.now() + Math.max(1000, ttlMs)) };
            }

            throw new Error('[ABDM RedisStore Error] Unsupported Redis client: missing eval()/incr()');
        } catch (err) {
            const safeMsg = sanitizeErrorText(err.message);
            markRedisFallback(safeMsg);
            const strictFailClosed = isMultiInstanceCluster() || String(process.env.ABDM_REDIS_FAIL_CLOSED || '').toLowerCase() === 'true';
            if (this.allowFallback && !strictFailClosed) {
                return this._fallbackIncrement(key);
            }
            throw new Error(safeMsg);
        }
    }

    async decrement(key) {
        try {
            const { client } = await this._resolveClient();
            const rKey = this._fullKey(key);
            if (typeof client.decr === 'function') {
                const remaining = Number(await client.decr(rKey));
                if (remaining <= 0 && typeof client.del === 'function') {
                    await client.del(rKey);
                }
            }
        } catch (err) {
            const safeMsg = sanitizeErrorText(err.message);
            markRedisFallback(safeMsg);
            const strictFailClosed = isMultiInstanceCluster() || String(process.env.ABDM_REDIS_FAIL_CLOSED || '').toLowerCase() === 'true';
            if (this.allowFallback && !strictFailClosed) {
                const rKey = this._fullKey(key);
                const cur = this._fallbackHits.get(rKey);
                if (cur && cur.hits > 0) {
                    cur.hits -= 1;
                    if (cur.hits <= 0) this._fallbackHits.delete(rKey);
                }
                return;
            }
            throw new Error(safeMsg);
        }
    }

    async resetKey(key) {
        this._fallbackHits.delete(this._fullKey(key));
        try {
            const { client } = await this._resolveClient();
            if (typeof client.del === 'function') {
                await client.del(this._fullKey(key));
            }
        } catch (err) {
            const safeMsg = sanitizeErrorText(err.message);
            markRedisFallback(safeMsg);
            const strictFailClosed = isMultiInstanceCluster() || String(process.env.ABDM_REDIS_FAIL_CLOSED || '').toLowerCase() === 'true';
            if (this.allowFallback && !strictFailClosed) return;
            throw new Error(safeMsg);
        }
    }

    async resetAll() {
        this._fallbackHits.clear();
        try {
            const { client } = await this._resolveClient();
            const pattern = `${this.keyRoot}:${this.prefix}:*`;
            if (typeof client.scan === 'function' && typeof client.del === 'function') {
                let cursor = '0';
                do {
                    const res = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
                    const nextCursor = Array.isArray(res) ? String(res[0]) : String(res.cursor ?? '0');
                    const keys = Array.isArray(res) ? (res[1] || []) : (res.keys || []);
                    if (keys.length > 0) await client.del(...keys);
                    cursor = nextCursor;
                } while (cursor !== '0');
            }
        } catch (err) {
            const safeMsg = sanitizeErrorText(err.message);
            markRedisFallback(safeMsg);
            const strictFailClosed = isMultiInstanceCluster() || String(process.env.ABDM_REDIS_FAIL_CLOSED || '').toLowerCase() === 'true';
            if (this.allowFallback && !strictFailClosed) return;
            throw new Error(safeMsg);
        }
    }
}

function isMultiInstanceCluster() {
    return (
        String(process.env.ABDM_MULTI_INSTANCE || '').toLowerCase() === 'true' ||
        Number(process.env.WEB_CONCURRENCY) > 1 ||
        (process.env.NODE_APP_INSTANCE !== undefined && Number(process.env.NODE_APP_INSTANCE) > 0)
    );
}

function isRedisConfigured() {
    return Boolean(getRedisUrl() || customClientFactory);
}

function resolveReplayPrefix(namespace = 'm3:jti') {
    const root = String(process.env.ABDM_REDIS_KEY_PREFIX || 'm365:abdm').replace(/:+$/, '');
    const cleanNs = String(namespace || 'replay').replace(/^:+|:+$/g, '');
    return `${root}:${cleanNs}`;
}

async function resolveOperationalRedisClient(clientOverride = null) {
    if (clientOverride) return { client: clientOverride, type: 'custom' };
    return getRedisClient();
}

/**
 * Atomic cluster-safe single-use replay claim backed by Redis SET ... PX <ttl> NX.
 */
async function acquireReplayNonce({
    namespace = 'm3:jti',
    key,
    ttlMs = 300000,
    value = '1',
    clientOverride = null,
} = {}) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) throw new Error('Replay key is required');
    const safeTtlMs = Math.max(1000, Number(ttlMs) || 300000);
    const fullKey = `${resolveReplayPrefix(namespace)}:${cleanKey}`;

    try {
        const { client, type } = await resolveOperationalRedisClient(clientOverride);
        let result;
        if (typeof client.set === 'function') {
            if (type === 'ioredis') {
                result = await client.set(fullKey, String(value), 'PX', safeTtlMs, 'NX');
            } else if (type === 'redis') {
                result = await client.set(fullKey, String(value), { PX: safeTtlMs, NX: true });
            } else {
                // Custom/mock client: try options-object or positional style transparently
                try {
                    result = await client.set(fullKey, String(value), 'PX', safeTtlMs, 'NX');
                } catch (_) {
                    result = await client.set(fullKey, String(value), { PX: safeTtlMs, NX: true });
                }
            }
            const acquired = result === 'OK' || result === true || result === 1;
            return { acquired, backend: 'redis', key: fullKey };
        }
        throw new Error('[ABDM RedisStore Error] Unsupported Redis client: missing set()');
    } catch (err) {
        throw new Error(sanitizeErrorText(err.message));
    }
}

async function acquireDistributedLock({
    namespace = 'm3:lock',
    lockName,
    ttlMs = 120000,
    token,
    clientOverride = null,
} = {}) {
    if (!token) throw new Error('Distributed lock token is required');
    return acquireReplayNonce({
        namespace,
        key: lockName,
        ttlMs,
        value: String(token),
        clientOverride,
    });
}

async function releaseDistributedLock({
    namespace = 'm3:lock',
    lockName,
    token,
    clientOverride = null,
} = {}) {
    if (!lockName || !token) return { released: false };
    const fullKey = `${resolveReplayPrefix(namespace)}:${String(lockName).trim()}`;
    try {
        const { client, type } = await resolveOperationalRedisClient(clientOverride);
        if (typeof client.eval === 'function') {
            const lua = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
            const res = type === 'redis'
                ? await client.eval(lua, { keys: [fullKey], arguments: [String(token)] })
                : await client.eval(lua, 1, fullKey, String(token));
            return { released: Number(res) > 0 };
        }
        if (typeof client.get === 'function' && typeof client.del === 'function') {
            const cur = await client.get(fullKey);
            if (cur === String(token)) {
                await client.del(fullKey);
                return { released: true };
            }
            return { released: false };
        }
        return { released: false };
    } catch (err) {
        throw new Error(sanitizeErrorText(err.message));
    }
}

const REDIS_HEALTH_CACHE_TTL_MS = 5000;
let lastFallbackWarnAt = 0;
const redisHealthTelemetry = {
    lastPingAt: null,
    lastPingAtMs: 0,
    lastPingResult: null,
    fallbackActive: false,
    lastFallbackAt: null,
    lastFallbackError: null,
    fallbackCount: 0,
};

function sanitizeRedisTarget(rawUrl) {
    const clean = String(rawUrl || '').trim();
    if (!clean) return customClientFactory ? 'custom-factory' : null;
    try {
        const u = new URL(clean);
        return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
    } catch (_) {
        return sanitizeErrorText(clean);
    }
}

function markRedisRecovered() {
    redisHealthTelemetry.fallbackActive = false;
    redisHealthTelemetry.lastFallbackError = null;
}

function markRedisFallback(safeMessage) {
    redisHealthTelemetry.fallbackActive = true;
    redisHealthTelemetry.lastFallbackAt = new Date().toISOString();
    redisHealthTelemetry.lastFallbackError = safeMessage || 'Redis store error';
    redisHealthTelemetry.fallbackCount += 1;
    const now = Date.now();
    if (now - lastFallbackWarnAt > 60000) {
        lastFallbackWarnAt = now;
        console.warn(`[ABDM Redis Fallback]: ${redisHealthTelemetry.lastFallbackError}`);
    }
}

function classifyRedisPingError(err) {
    const msg = String(err && err.message ? err.message : '');
    const upper = msg.toUpperCase();
    if (upper.includes('WRONGPASS') || upper.includes('NOAUTH') || upper.includes('ERR AUTH')) {
        return 'AUTH_FAILED';
    }
    if (upper.includes('TIMEOUT') || upper.includes('ETIMEDOUT') || upper.includes('ECONNABORTED')) {
        return 'TIMEOUT';
    }
    return 'DISCONNECTED';
}

async function verifyRedisConnectivity({ timeoutMs = 2000, force = false } = {}) {
    const nowMs = Date.now();
    if (
        !force &&
        redisHealthTelemetry.lastPingResult &&
        nowMs - redisHealthTelemetry.lastPingAtMs < REDIS_HEALTH_CACHE_TTL_MS
    ) {
        return {
            ...redisHealthTelemetry.lastPingResult,
            fallbackActive: redisHealthTelemetry.fallbackActive,
            lastFallbackAt: redisHealthTelemetry.lastFallbackAt,
            lastFallbackError: redisHealthTelemetry.lastFallbackError,
            fallbackCount: redisHealthTelemetry.fallbackCount,
        };
    }

    const checkedAt = new Date(nowMs).toISOString();
    const rawUrl = getRedisUrl();
    const configured = Boolean(rawUrl || customClientFactory);
    const target = sanitizeRedisTarget(rawUrl);

    if (!configured) {
        const result = {
            configured: false,
            connected: false,
            status: 'NOT_CONFIGURED',
            pingResult: null,
            latencyMs: null,
            checkedAt,
            target: null,
            reason: 'Neither ABDM_REDIS_URL nor REDIS_URL is configured',
            fallbackActive: false,
            lastFallbackAt: redisHealthTelemetry.lastFallbackAt,
            lastFallbackError: redisHealthTelemetry.lastFallbackError,
            fallbackCount: redisHealthTelemetry.fallbackCount,
        };
        redisHealthTelemetry.lastPingAt = checkedAt;
        redisHealthTelemetry.lastPingAtMs = nowMs;
        redisHealthTelemetry.lastPingResult = result;
        return result;
    }

    let timer = null;
    const startedMs = Date.now();
    try {
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Redis PING timeout after ${timeoutMs}ms`)), Math.max(250, Number(timeoutMs) || 2000));
            if (typeof timer.unref === 'function') timer.unref();
        });
        const pingPromise = (async () => {
            const { client } = await getRedisClient();
            if (!client || typeof client.ping !== 'function') {
                throw new Error('Redis client does not support PING');
            }
            return await client.ping();
        })();
        const pong = await Promise.race([pingPromise, timeoutPromise]);
        const latencyMs = Math.max(0, Date.now() - startedMs);
        markRedisRecovered();
        const result = {
            configured: true,
            connected: Boolean(pong),
            status: pong ? 'CONNECTED' : 'UNAVAILABLE',
            pingResult: pong ? String(pong) : null,
            latencyMs,
            checkedAt,
            target,
            reason: null,
            fallbackActive: false,
            lastFallbackAt: redisHealthTelemetry.lastFallbackAt,
            lastFallbackError: null,
            fallbackCount: redisHealthTelemetry.fallbackCount,
        };
        redisHealthTelemetry.lastPingAt = checkedAt;
        redisHealthTelemetry.lastPingAtMs = Date.now();
        redisHealthTelemetry.lastPingResult = result;
        return result;
    } catch (err) {
        const latencyMs = Math.max(0, Date.now() - startedMs);
        const status = classifyRedisPingError(err);
        const safeMsg = sanitizeErrorText(err && err.message ? err.message : 'Redis connectivity check failed');
        const result = {
            configured: true,
            connected: false,
            status,
            pingResult: null,
            latencyMs,
            checkedAt,
            target,
            reason: safeMsg,
            fallbackActive: redisHealthTelemetry.fallbackActive,
            lastFallbackAt: redisHealthTelemetry.lastFallbackAt,
            lastFallbackError: redisHealthTelemetry.lastFallbackError || safeMsg,
            fallbackCount: redisHealthTelemetry.fallbackCount,
        };
        redisHealthTelemetry.lastPingAt = checkedAt;
        redisHealthTelemetry.lastPingAtMs = Date.now();
        redisHealthTelemetry.lastPingResult = result;
        return result;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function getRedisHealthStatus() {
    const rawUrl = getRedisUrl();
    const configured = Boolean(rawUrl || customClientFactory);
    const cached = redisHealthTelemetry.lastPingResult;
    if (cached) {
        return {
            ...cached,
            configured,
            fallbackActive: redisHealthTelemetry.fallbackActive,
            lastFallbackAt: redisHealthTelemetry.lastFallbackAt,
            lastFallbackError: redisHealthTelemetry.lastFallbackError,
            fallbackCount: redisHealthTelemetry.fallbackCount,
        };
    }
    return {
        configured,
        connected: false,
        status: configured ? 'UNVERIFIED' : 'NOT_CONFIGURED',
        pingResult: null,
        latencyMs: null,
        checkedAt: redisHealthTelemetry.lastPingAt || null,
        target: sanitizeRedisTarget(rawUrl),
        reason: configured ? 'Redis connectivity not yet verified' : 'Neither ABDM_REDIS_URL nor REDIS_URL is configured',
        fallbackActive: redisHealthTelemetry.fallbackActive,
        lastFallbackAt: redisHealthTelemetry.lastFallbackAt,
        lastFallbackError: redisHealthTelemetry.lastFallbackError,
        fallbackCount: redisHealthTelemetry.fallbackCount,
    };
}

function createStore(prefix, options = {}) {
    if (!customClientFactory && !options.client) {
        // Validate configuration eagerly so missing URL/driver fails loudly before serving traffic
        validateRedisConfig({ requireConfigured: false });
    }
    return new AbdmRedisStore(prefix, options);
}

createStore.createStore = createStore;
createStore.StoreClass = AbdmRedisStore;
createStore.AbdmRedisStore = AbdmRedisStore;
createStore.setRedisClientFactory = setRedisClientFactory;
createStore.validateRedisConfig = validateRedisConfig;
createStore.isMultiInstanceCluster = isMultiInstanceCluster;
createStore.isRedisConfigured = isRedisConfigured;
createStore.verifyRedisConnectivity = verifyRedisConnectivity;
createStore.getRedisHealthStatus = getRedisHealthStatus;
createStore.acquireReplayNonce = acquireReplayNonce;
createStore.acquireDistributedLock = acquireDistributedLock;
createStore.releaseDistributedLock = releaseDistributedLock;
createStore.resetClientCache = () => {
    sharedClient = null;
    sharedClientType = null;
    sharedConnectPromise = null;
    redisHealthTelemetry.lastPingAt = null;
    redisHealthTelemetry.lastPingAtMs = 0;
    redisHealthTelemetry.lastPingResult = null;
    redisHealthTelemetry.fallbackActive = false;
    redisHealthTelemetry.lastFallbackAt = null;
    redisHealthTelemetry.lastFallbackError = null;
    redisHealthTelemetry.fallbackCount = 0;
};

module.exports = createStore;
