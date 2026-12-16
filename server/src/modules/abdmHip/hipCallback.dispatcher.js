'use strict';
const defaultLinkingService = require('./hipLinking.service');
const defaultDiscoveryService = require('./hipDiscovery.service');
const defaultConsentService = require('./hipConsent.service');
const defaultDataFlowService = require('./hipDataFlow.service');

const PHASE_2_ROUTES = Object.freeze([
    {
        name: 'onGenerateToken',
        pattern: /\/(?:hip\/v3\/links?\/link\/token|token\/on-generate-token)$/i,
        phase: 2,
    },
    {
        name: 'onCareContextLinked',
        pattern: /\/(?:links?\/)?on[-_]carecontext$/i,
        phase: 2,
    },
    {
        name: 'onContextNotify',
        pattern: /\/links?\/context\/on-notify$/i,
        phase: 2,
    },
    {
        name: 'onSmsNotify',
        pattern: /\/patients\/sms\/on-notify$/i,
        phase: 2,
    },
    {
        name: 'discover',
        pattern: /\/(?:patient\/care-context\/|user-initiated-linking\/(?:v3\/)?)discover$/i,
        phase: 2,
    },
    {
        name: 'linkInit',
        pattern: /\/(?:link\/care-context\/|user-initiated-linking\/(?:v3\/)?)init$/i,
        phase: 2,
    },
    {
        name: 'linkConfirm',
        pattern: /\/(?:link\/care-context\/|user-initiated-linking\/(?:v3\/)?)confirm$/i,
        phase: 2,
    },
]);

const PHASE_3_ROUTES = Object.freeze([
    {
        name: 'consentNotify',
        pattern: /\/request\/hip\/notify$/i,
        phase: 3,
    },
    {
        name: 'healthInfoRequest',
        pattern: /\/health-information\/request$/i,
        phase: 3,
    },
]);

const ALL_M2_ROUTES = Object.freeze([...PHASE_2_ROUTES, ...PHASE_3_ROUTES]);

function normalizeCallbackPath(rawPath) {
    return String(rawPath || '').split('?')[0].trim();
}

function matchM2HipCallbackRoute(rawPath) {
    const cleanPath = normalizeCallbackPath(rawPath);
    if (!cleanPath) return null;
    for (const route of ALL_M2_ROUTES) {
        if (route.pattern.test(cleanPath)) return route;
    }
    return null;
}

/**
 * Returns true strictly for official HIE-CM v3 M2 HIP callback paths
 * and strictly false for M1 paths (e.g. /patient/share, /abha/deactivate).
 */
function isM2HipCallbackPath(rawPath) {
    return matchM2HipCallbackRoute(rawPath) !== null;
}

function createHipCallbackDispatcher({
    linkingService = defaultLinkingService,
    discoveryService = defaultDiscoveryService,
    consentService = defaultConsentService,
    dataFlowService = defaultDataFlowService,
} = {}) {
    async function dispatch({ path, hospitalId, hipId, requestId, payload } = {}) {
        const route = matchM2HipCallbackRoute(path);
        if (!route) {
            return { handled: false, reason: 'UNMATCHED_PATH' };
        }

        const ctx = { hospitalId, hipId, requestId, payload };

        switch (route.name) {
            case 'onGenerateToken':
                return {
                    handled: true,
                    route: route.name,
                    result: await linkingService.handleOnGenerateToken(ctx),
                };
            case 'onCareContextLinked':
                return {
                    handled: true,
                    route: route.name,
                    result: await linkingService.handleOnCareContextLinked(ctx),
                };
            case 'onContextNotify':
                return {
                    handled: true,
                    route: route.name,
                    result: await linkingService.handleOnContextNotify(ctx),
                };
            case 'onSmsNotify':
                return {
                    handled: true,
                    route: route.name,
                    result: await linkingService.handleOnSmsNotify(ctx),
                };
            case 'discover':
                return {
                    handled: true,
                    route: route.name,
                    result: await discoveryService.handleDiscover(ctx),
                };
            case 'linkInit':
                return {
                    handled: true,
                    route: route.name,
                    result: await discoveryService.handleLinkInit(ctx),
                };
            case 'linkConfirm':
                return {
                    handled: true,
                    route: route.name,
                    result: await discoveryService.handleLinkConfirm(ctx),
                };
            case 'consentNotify':
                if (consentService && typeof consentService.handleConsentNotify === 'function') {
                    return {
                        handled: true,
                        route: route.name,
                        result: await consentService.handleConsentNotify(ctx),
                    };
                }
                return { handled: false, route: route.name, reason: 'PHASE_3_PENDING' };
            case 'healthInfoRequest':
                if (dataFlowService && typeof dataFlowService.handleHealthInfoRequest === 'function') {
                    return {
                        handled: true,
                        route: route.name,
                        result: await dataFlowService.handleHealthInfoRequest(ctx),
                    };
                }
                return { handled: false, route: route.name, reason: 'PHASE_3_PENDING' };
            default:
                return { handled: false, reason: 'UNMATCHED_PATH' };
        }
    }

    return {
        dispatch,
        isM2HipCallbackPath,
        matchM2HipCallbackRoute,
    };
}

const defaultDispatcher = createHipCallbackDispatcher();

module.exports = {
    createHipCallbackDispatcher,
    isM2HipCallbackPath,
    matchM2HipCallbackRoute,
    ...defaultDispatcher,
};
