'use strict';
const http = require('http');
const https = require('https');

const originals = {
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    fetch: typeof global.fetch === 'function' ? global.fetch : null,
    envFlag: process.env.ABDM_BLOCK_OUTBOUND,
};

let installed = false;

function extractTargetFromRequestArgs(defaultProto, args) {
    const first = args[0];
    const second = args[1];
    if (typeof first === 'string' || first instanceof URL) {
        try {
            const u = new URL(String(first));
            return { href: u.href, hostname: u.hostname };
        } catch (_) {
            return { href: String(first), hostname: String(first) };
        }
    }
    if (first && typeof first === 'object') {
        const host = first.hostname || first.host || 'unknown-host';
        const port = first.port ? `:${first.port}` : '';
        const path = first.path || first.pathname || '/';
        const proto = first.protocol || `${defaultProto}:`;
        const cleanHostname = String(host).split(':')[0].replace(/^\[|\]$/g, '');
        return { href: `${proto}//${host}${port}${path}`, hostname: cleanHostname };
    }
    if (second && typeof second === 'object') {
        const host = second.hostname || second.host || 'unknown-host';
        const cleanHostname = String(host).split(':')[0].replace(/^\[|\]$/g, '');
        return { href: `${defaultProto}://${host}`, hostname: cleanHostname };
    }
    return { href: 'unknown', hostname: 'unknown' };
}

function isLoopbackHostname(hostname) {
    const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

function buildBlockedNetworkError(transportName, targetHref) {
    const err = new Error(`[OUTBOUND_GUARD] Blocked non-local ${transportName} call to ${targetHref}`);
    err.code = 'OUTBOUND_GUARD_BLOCKED';
    err.isOutboundBlocked = true;
    return err;
}

/**
 * Installs a strict process-level guard blocking all non-local external HTTP/HTTPS/fetch requests
 * and forces ABDM_BLOCK_OUTBOUND=true during offline tests.
 */
function installOutboundGuard() {
    process.env.ABDM_BLOCK_OUTBOUND = 'true';
    if (installed) return;

    http.request = function guardedHttpRequest(...args) {
        const target = extractTargetFromRequestArgs('http', args);
        if (!isLoopbackHostname(target.hostname)) {
            throw buildBlockedNetworkError('http.request', target.href);
        }
        return originals.httpRequest.apply(this, args);
    };

    http.get = function guardedHttpGet(...args) {
        const target = extractTargetFromRequestArgs('http', args);
        if (!isLoopbackHostname(target.hostname)) {
            throw buildBlockedNetworkError('http.get', target.href);
        }
        return originals.httpGet.apply(this, args);
    };

    https.request = function guardedHttpsRequest(...args) {
        const target = extractTargetFromRequestArgs('https', args);
        if (!isLoopbackHostname(target.hostname)) {
            throw buildBlockedNetworkError('https.request', target.href);
        }
        return originals.httpsRequest.apply(this, args);
    };

    https.get = function guardedHttpsGet(...args) {
        const target = extractTargetFromRequestArgs('https', args);
        if (!isLoopbackHostname(target.hostname)) {
            throw buildBlockedNetworkError('https.get', target.href);
        }
        return originals.httpsGet.apply(this, args);
    };

    global.fetch = async function guardedFetch(input) {
        const rawUrl = typeof input === 'string'
            ? input
            : (input && input.url ? input.url : String(input || ''));
        let hostname = rawUrl;
        try {
            hostname = new URL(rawUrl).hostname;
        } catch (_) {
            hostname = rawUrl;
        }
        if (!isLoopbackHostname(hostname)) {
            throw buildBlockedNetworkError('fetch', rawUrl);
        }
        if (!originals.fetch) {
            throw new Error('Original global.fetch is unavailable');
        }
        return originals.fetch.apply(this, arguments);
    };

    installed = true;
}

function restoreOutboundGuard() {
    if (!installed) return;
    http.request = originals.httpRequest;
    http.get = originals.httpGet;
    https.request = originals.httpsRequest;
    https.get = originals.httpsGet;
    if (originals.fetch) {
        global.fetch = originals.fetch;
    } else {
        delete global.fetch;
    }
    if (originals.envFlag === undefined) {
        delete process.env.ABDM_BLOCK_OUTBOUND;
    } else {
        process.env.ABDM_BLOCK_OUTBOUND = originals.envFlag;
    }
    installed = false;
}

module.exports = {
    installOutboundGuard,
    restoreOutboundGuard,
};
