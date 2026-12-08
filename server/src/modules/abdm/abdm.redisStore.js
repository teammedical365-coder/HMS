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
        this.localKeys = false; // Shared across processes (express-rate-limit validation metadata)
    }

    init(options = {}) {
        if (options && Number(options.windowMs) > 0) {
            this.windowMs = Number(options.windowMs);
        }
    }

    _fullKey(key) {
        return `${this.keyRoot}:${this.prefix}:${String(key)}`;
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
                return { totalHits, resetTime: new Date(Date.now() + ttlMs) };
            }

            if (typeof client.eval === 'function') {
                try {
                    const res = await client.eval(REDIS_INCR_SCRIPT, { keys: [rKey], arguments: [String(winMs)] });
                    const totalHits = Math.max(1, Number(Array.isArray(res) ? res[0] : res) || 1);
                    const ttlMs = Number(Array.isArray(res) && res[1] > 0 ? res[1] : winMs);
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
                return { totalHits, resetTime: new Date(Date.now() + Math.max(1000, ttlMs)) };
            }

            throw new Error('[ABDM RedisStore Error] Unsupported Redis client: missing eval()/incr()');
        } catch (err) {
            throw new Error(sanitizeErrorText(err.message));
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
            throw new Error(sanitizeErrorText(err.message));
        }
    }

    async resetKey(key) {
        try {
            const { client } = await this._resolveClient();
            if (typeof client.del === 'function') {
                await client.del(this._fullKey(key));
            }
        } catch (err) {
            throw new Error(sanitizeErrorText(err.message));
        }
    }

    async resetAll() {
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
            throw new Error(sanitizeErrorText(err.message));
        }
    }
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
createStore.resetClientCache = () => {
    sharedClient = null;
    sharedClientType = null;
    sharedConnectPromise = null;
};

module.exports = createStore;
