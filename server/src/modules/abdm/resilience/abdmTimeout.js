'use strict';
/**
 * abdmTimeout.js — Layered connection timeout, response timeout, real Node TCP/TLS socket
 * lifecycle tracking, and AbortController lifecycle manager for outbound ABDM HTTP operations.
 */
const http = require('http');
const https = require('https');

const defaultHttpAgent = new http.Agent({ keepAlive: true });
const defaultHttpsAgent = new https.Agent({ keepAlive: true });

function createTimeoutError(message, {
    code,
    status = 504,
    isConnectTimeout = false,
    connectionProvenUnestablished = false,
} = {}) {
    const err = new Error(message);
    err.code = code;
    err.abdmCode = code;
    err.status = status;
    err.isTimeout = true;
    err.isConnectTimeout = Boolean(isConnectTimeout);
    err.connectionProvenUnestablished = Boolean(isConnectTimeout && connectionProvenUnestablished);
    err.isAborted = true;
    return err;
}

function createAbortError(reason) {
    if (reason instanceof Error) {
        reason.isAborted = true;
        return reason;
    }
    if (reason && typeof reason === 'object' && typeof reason.message === 'string') {
        const err = new Error(reason.message || 'ABDM request cancelled');
        err.name = reason.name || 'AbortError';
        err.code = reason.code || 'ABORT_ERR';
        err.status = 499;
        err.isAborted = true;
        return err;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'ABDM request cancelled');
    err.code = 'ABORT_ERR';
    err.status = 499;
    err.isAborted = true;
    return err;
}

/**
 * Execute an async transport function under a combined AbortController governing:
 *  - optional external AbortSignal
 *  - connection establishment deadline (connectTimeoutMs) cleared via ctx.markConnected()
 *  - total attempt / response deadline (requestTimeoutMs)
 *
 * Fail-closed guarantee: connectionProvenUnestablished defaults false unless a real socket
 * lifecycle hook (enableConnectTracking()) or explicit test connect-track mode was registered.
 */
async function executeWithTimeouts(fn, {
    connectTimeoutMs = 8000,
    requestTimeoutMs = 25000,
    signal = null,
    operationGroup = null,
    urlLabel = null,
    trackConnectLifecycle = false,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
} = {}) {
    if (typeof fn !== 'function') {
        throw new Error('executeWithTimeouts requires a callback function');
    }

    if (signal && signal.aborted) {
        throw createAbortError(signal.reason);
    }

    const controller = new AbortController();
    let connectTimer = null;
    let requestTimer = null;
    let connected = false;
    let connectLifecycleTracked = Boolean(trackConnectLifecycle);
    let settled = false;
    let abortReasonError = null;
    let externalAbortListener = null;

    const cleanup = () => {
        settled = true;
        if (connectTimer !== null) {
            clearTimeoutFn(connectTimer);
            connectTimer = null;
        }
        if (requestTimer !== null) {
            clearTimeoutFn(requestTimer);
            requestTimer = null;
        }
        if (signal && externalAbortListener && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', externalAbortListener);
            externalAbortListener = null;
        }
    };

    const triggerAbort = (err) => {
        if (settled || controller.signal.aborted) return;
        abortReasonError = err;
        cleanup();
        try {
            controller.abort(err);
        } catch (_) {
            controller.abort();
        }
    };

    const markConnected = () => {
        connected = true;
        if (connectTimer !== null) {
            clearTimeoutFn(connectTimer);
            connectTimer = null;
        }
    };

    const markConnectTrackingActive = () => {
        connectLifecycleTracked = true;
    };

    if (signal && typeof signal.addEventListener === 'function') {
        externalAbortListener = () => {
            triggerAbort(createAbortError(signal.reason || 'Caller cancelled ABDM request'));
        };
        signal.addEventListener('abort', externalAbortListener, { once: true });
    }

    const cleanConnectMs = Number(connectTimeoutMs);
    const cleanRequestMs = Number(requestTimeoutMs);
    const targetDesc = operationGroup ? `${operationGroup}${urlLabel ? ` (${urlLabel})` : ''}` : (urlLabel || 'ABDM Gateway');

    let abortReject = null;
    const abortRacePromise = new Promise((_, reject) => {
        abortReject = reject;
    });

    const onLocalAbort = () => {
        const err = abortReasonError || createAbortError(controller.signal.reason);
        if (abortReject) abortReject(err);
    };
    controller.signal.addEventListener('abort', onLocalAbort, { once: true });

    if (Number.isFinite(cleanConnectMs) && cleanConnectMs > 0 && (!Number.isFinite(cleanRequestMs) || cleanConnectMs < cleanRequestMs)) {
        connectTimer = setTimeoutFn(() => {
            if (!connected && !settled) {
                const provenUnestablished = connectLifecycleTracked && !connected;
                triggerAbort(createTimeoutError(
                    provenUnestablished
                        ? `Connection timeout after ${cleanConnectMs}ms connecting to ${targetDesc}`
                        : `Request stalled before connect signal after ${cleanConnectMs}ms on ${targetDesc}`,
                    {
                        code: provenUnestablished ? 'ABDM_CONNECT_TIMEOUT' : 'ABDM_RESPONSE_TIMEOUT',
                        status: 504,
                        isConnectTimeout: provenUnestablished,
                        connectionProvenUnestablished: provenUnestablished,
                    }
                ));
            }
        }, cleanConnectMs);
        if (connectTimer && typeof connectTimer.unref === 'function') connectTimer.unref();
    }

    if (Number.isFinite(cleanRequestMs) && cleanRequestMs > 0) {
        requestTimer = setTimeoutFn(() => {
            if (!settled) {
                const provenPreConnect = Boolean(
                    connectLifecycleTracked && !connected && Number.isFinite(cleanConnectMs) && cleanConnectMs >= cleanRequestMs
                );
                triggerAbort(createTimeoutError(
                    `${provenPreConnect ? 'Connection' : 'Response'} timeout after ${cleanRequestMs}ms waiting on ${targetDesc}`,
                    {
                        code: provenPreConnect ? 'ABDM_CONNECT_TIMEOUT' : 'ABDM_RESPONSE_TIMEOUT',
                        status: 504,
                        isConnectTimeout: provenPreConnect,
                        connectionProvenUnestablished: provenPreConnect,
                    }
                ));
            }
        }, cleanRequestMs);
        if (requestTimer && typeof requestTimer.unref === 'function') requestTimer.unref();
    }

    try {
        const result = await Promise.race([
            new Promise((resolve, reject) => {
                try {
                    resolve(fn({
                        signal: controller.signal,
                        markConnected,
                        markConnectTrackingActive,
                        isConnected: () => connected,
                        isAborted: () => controller.signal.aborted,
                    }));
                } catch (syncErr) {
                    reject(syncErr);
                }
            }),
            abortRacePromise,
        ]);
        cleanup();
        return result;
    } catch (err) {
        cleanup();
        if (abortReasonError) {
            throw abortReasonError;
        }
        if (err && typeof err === 'object' && connected && err.socketConnected === undefined) {
            try { err.socketConnected = true; } catch (_) {}
        }
        if (controller.signal.aborted && (!err || err.code === 'ERR_CANCELED' || err.name === 'CanceledError' || err.name === 'AbortError')) {
            throw createAbortError(controller.signal.reason);
        }
        throw err;
    } finally {
        controller.signal.removeEventListener('abort', onLocalAbort);
    }
}

function attachSocketMonitorToRequest(req, { isHttps, markConnected }) {
    if (!req || typeof req.once !== 'function' || typeof markConnected !== 'function') return;
    req.once('socket', (socket) => {
        if (!socket) return;
        const alreadyOpen = !socket.connecting && !socket.pending && !socket.destroyed;
        if (alreadyOpen && (!isHttps || socket.encrypted)) {
            markConnected();
            return;
        }
        const connectedEvent = isHttps ? 'secureConnect' : 'connect';
        let cleaned = false;
        const onConnected = () => {
            if (cleaned) return;
            cleaned = true;
            socket.removeListener('close', onClose);
            markConnected();
        };
        const onClose = () => {
            if (cleaned) return;
            cleaned = true;
            socket.removeListener(connectedEvent, onConnected);
        };
        socket.once(connectedEvent, onConnected);
        socket.once('close', onClose);
    });
}

function createConnectTrackingAgent(baseAgent, { isHttps, markConnected }) {
    return new Proxy(baseAgent, {
        get(target, prop) {
            if (prop === 'addRequest') {
                return function wrappedAddRequest(req, options, cb) {
                    attachSocketMonitorToRequest(req, { isHttps, markConnected });
                    return target.addRequest(req, options, cb);
                };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
        },
    });
}

/**
 * Bind an Axios request configuration to real Node.js TCP/TLS socket lifecycle hooks
 * (`socket` `'connect'` for HTTP, `'secureConnect'` for HTTPS, plus keepAlive socket check).
 */
function attachTimeoutSignalsToAxiosConfig(axiosConfig, timeoutCtx = {}) {
    const next = { ...(axiosConfig || {}) };
    const { signal, markConnected, markConnectTrackingActive } = timeoutCtx;
    if (signal) {
        next.signal = signal;
    }
    if (typeof markConnected !== 'function') {
        return next;
    }

    const urlStr = String(next.url || '').trim().toLowerCase();
    const isHttps = urlStr.startsWith('https://') || (!urlStr.startsWith('http://') && Boolean(next.httpsAgent));

    if (typeof markConnectTrackingActive === 'function') {
        markConnectTrackingActive();
    }

    if (isHttps) {
        const base = next.httpsAgent || defaultHttpsAgent;
        next.httpsAgent = createConnectTrackingAgent(base, { isHttps: true, markConnected });
    } else {
        const base = next.httpAgent || defaultHttpAgent;
        next.httpAgent = createConnectTrackingAgent(base, { isHttps: false, markConnected });
    }
    return next;
}

module.exports = {
    executeWithTimeouts,
    attachTimeoutSignalsToAxiosConfig,
    attachSocketMonitorToRequest,
    createConnectTrackingAgent,
    createTimeoutError,
    createAbortError,
};
