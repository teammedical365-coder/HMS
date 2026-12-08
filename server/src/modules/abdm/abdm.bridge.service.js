'use strict';
/**
 * abdm.bridge.service.js - PLATFORM-level bridge management.
 * ABDM has ONE bridge URL per client ID, so this is not per hospital.
 * The URL comes only from the ABDM_BRIDGE_URL env var (never from a request body).
 */
const net = require('net');
const axios = require('axios');
const client = require('./abdm.client');
const config = require('./abdm.config');
const mongoose = require('mongoose');
const AbdmBridge = require('../../models/abdmBridge.model');
const AbdmInbox = require('../../models/abdmInbox.model');
const AbdmReviewAudit = require('../../models/abdmReviewAudit.model');
const AbdmConsentAgreement = require('../../models/abdmConsentAgreement.model');
const AbdmScanShareQueue = require('../../models/abdmScanShareQueue.model');
const Hospital = require('../../models/hospital.model');
const User = require('../../models/user.model');
const ClinicPatient = require('../../models/clinicPatient.model');
const callbacks = require('./abdm.callbacks');
const { analyzeCollectionIndexes, TARGET_INDEXES } = require('../../../scripts/migrate-abdm-unique-indexes');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const maskId = (s) => (s ? `${s.slice(0, 4)}...${s.slice(-4)}` : null);

function validateBridgeUrl(raw) {
    if (!raw) throw httpError(400, 'ABDM_BRIDGE_URL is not set on the server (use your backend host, e.g. https://api.medical365.in)');
    let u;
    try { u = new URL(raw); } catch (_) { throw httpError(400, 'ABDM_BRIDGE_URL is not a valid URL'); }
    if (u.protocol !== 'https:') throw httpError(400, 'Bridge URL must be HTTPS');
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || net.isIP(host)) {
        throw httpError(400, 'Bridge URL must be a public domain name (no localhost or raw IP)');
    }
    if (config.forbiddenBridgeHosts.includes(host)) {
        throw httpError(400, `"${host}" is your website, not your backend. Use the host that runs the Node API (e.g. https://api.medical365.in).`);
    }
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.origin}${path}`;
}

/** Does the public URL actually reach OUR callback handler (JSON 4xx), not a static site? */
async function probeBridge(baseUrl) {
    const url = `${baseUrl}/v0.5/users/auth/on-init`;
    client.assertOutboundAllowed(url, { method: 'POST', operation: 'probeBridge' });
    try {
        const r = await axios.post(url, {}, { timeout: 8000, validateStatus: () => true });
        const isJson = /json/i.test(String(r.headers['content-type'] || ''));
        const ours = isJson && r.data && typeof r.data === 'object' && 'error' in r.data;
        return {
            reachable: true,
            status: r.status,
            reachesCallbackHandler: Boolean(ours),
            hint: ours ? 'OK: request reached the Node callback handler.'
                : 'This URL answered, but NOT with the callback handler. It is probably the website/static host or a proxy without the API route.',
        };
    } catch (err) {
        if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw err;
        return { reachable: false, status: null, reachesCallbackHandler: false, hint: `Not reachable: ${err.code || err.message}` };
    }
}

async function getDbIndexReadiness() {
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
        return { checked: false, ready: false, reason: 'MongoDB not connected in current runtime' };
    }
    try {
        const [userIdx, clinicIdx] = await Promise.all([
            User.collection.indexes().catch(() => []),
            ClinicPatient.collection.indexes().catch(() => []),
        ]);
        const userAnalysis = analyzeCollectionIndexes(userIdx, TARGET_INDEXES.User);
        const clinicAnalysis = analyzeCollectionIndexes(clinicIdx, TARGET_INDEXES.ClinicPatient);
        const ready =
            userAnalysis.missingTargets.length === 0 &&
            userAnalysis.conflicting.length === 0 &&
            clinicAnalysis.missingTargets.length === 0 &&
            clinicAnalysis.conflicting.length === 0;
        return {
            checked: true,
            ready,
            user: {
                compliantCount: userAnalysis.compliant.length,
                missingTargets: userAnalysis.missingTargets.map((t) => t.name),
                conflictingCount: userAnalysis.conflicting.length,
            },
            clinicPatient: {
                compliantCount: clinicAnalysis.compliant.length,
                missingTargets: clinicAnalysis.missingTargets.map((t) => t.name),
                conflictingCount: clinicAnalysis.conflicting.length,
            },
        };
    } catch (err) {
        return { checked: false, ready: false, reason: err.message };
    }
}

async function getOperationalReadiness({ hospitalId = null } = {}) {
    const base = typeof config.getReadinessReport === 'function' ? config.getReadinessReport() : {};
    const indexReadiness = await getDbIndexReadiness();
    const callbackStats = typeof callbacks.getLastCallbackStats === 'function' ? callbacks.getLastCallbackStats() : null;

    let latestInbox = null;
    let monitoring = {
        pendingReviews: 0,
        consentGrants: 0,
        consentWithdrawals: 0,
        scanSharePending: 0,
        scanShareManualReview: 0,
        scanShareProcessed: 0,
        scanShareFailed: 0,
    };

    if (mongoose.connection && mongoose.connection.readyState === 1) {
        const reviewFilter = hospitalId ? { hospitalId, reviewStatus: 'PENDING_REVIEW' } : { reviewStatus: 'PENDING_REVIEW' };
        const consentBase = hospitalId ? { hospitalId } : {};
        const queueBase = hospitalId ? { hospitalId } : {};

        let hipFilter = {};
        if (hospitalId) {
            const hDoc = await Hospital.findById(hospitalId).select('abdm.hipId').lean().catch(() => null);
            if (hDoc?.abdm?.hipId) hipFilter = { hipId: hDoc.abdm.hipId };
            else hipFilter = { _id: null };
        }

        const [inboxDoc, pendingReviews, consentGrants, consentWithdrawals, sPending, sManual, sProcessed, sFailed] = await Promise.all([
            AbdmInbox.findOne(hipFilter).sort({ createdAt: -1 }).select('path hipId status receivedAt lastError createdAt').lean().catch(() => null),
            AbdmReviewAudit.countDocuments(reviewFilter).catch(() => 0),
            AbdmConsentAgreement.countDocuments({ ...consentBase, status: 'GRANTED' }).catch(() => 0),
            AbdmConsentAgreement.countDocuments({ ...consentBase, status: 'WITHDRAWN' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'PENDING' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'MANUAL_REVIEW' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'PROCESSED' }).catch(() => 0),
            AbdmScanShareQueue.countDocuments({ ...queueBase, status: 'FAILED' }).catch(() => 0),
        ]);
        latestInbox = inboxDoc ? {
            path: inboxDoc.path,
            hipId: inboxDoc.hipId || null,
            status: inboxDoc.status,
            at: inboxDoc.receivedAt || inboxDoc.createdAt,
            lastError: inboxDoc.lastError || null,
        } : null;
        monitoring = {
            pendingReviews,
            consentGrants,
            consentWithdrawals,
            scanSharePending: sPending,
            scanShareManualReview: sManual,
            scanShareProcessed: sProcessed,
            scanShareFailed: sFailed,
        };
    }

    const overallHealth = (base.blockers && base.blockers.length > 0)
        ? 'BLOCKED'
        : (base.readyForLiveTraffic && indexReadiness.ready !== false)
            ? 'READY'
            : 'CONFIGURATION_PENDING';

    return {
        ...base,
        healthStatus: overallHealth,
        databaseIndexes: indexReadiness,
        redisReadiness: {
            configured: Boolean(base.redisUrlConfigured || base.sharedRateLimitStoreConfigured),
            multiInstanceMode: Boolean(base.multiInstanceMode),
            sharedStoreActive: Boolean(base.sharedRateLimitStoreConfigured),
        },
        callbacks: {
            inMemoryStats: callbackStats,
            lastInboxCallback: latestInbox,
        },
        monitoring,
    };
}

async function getBridgeConfig() {
    const stored = await AbdmBridge.findOne({ clientId: config.clientId }).lean().catch(() => null);
    let live = null;
    let liveError = null;
    if (client.isConfigured()) {
        try { live = (await client.getBridgeServices()).data; } catch (e) { liveError = e.message; }
    }
    const readiness = await getOperationalReadiness();
    return {
        success: true,
        isConfigured: client.isConfigured(),
        environment: config.env,
        clientId: maskId(config.clientId),
        configuredBridgeUrl: config.bridgeUrl || null,
        readiness,
        lastRegistered: stored ? { at: stored.lastRegisteredAt, status: stored.lastStatus, message: stored.lastMessage } : null,
        live, liveError,
        note: 'ABDM can take 5-15 minutes to start using a new bridge URL.',
    };
}

async function getPlatformReadiness() {
    const readiness = await getOperationalReadiness();
    return {
        success: true,
        readiness,
    };
}

async function registerBridgeUrl({ userId = null, skipProbe = false } = {}) {
    client.assertConfigured();
    const url = validateBridgeUrl(config.bridgeUrl);

    const probe = await probeBridge(url);
    if (!skipProbe && !probe.reachesCallbackHandler) {
        throw httpError(409, `Refusing to register: ${probe.hint} (pass skipProbe=true only if this server cannot reach its own public URL)`);
    }

    let status = 'ACCEPTED';
    let message = 'Accepted by ABDM. It can take 5-15 minutes to apply.';
    let gateway = null;
    try {
        gateway = await client.patchBridgeUrl(url);
    } catch (err) {
        if (err && (err.isOutboundBlocked || err.code === 'LOCAL_ABDM_OUTBOUND_BLOCKED')) throw err;
        status = 'FAILED';
        message = err.message;
    }

    try {
        await AbdmBridge.findOneAndUpdate(
            { clientId: config.clientId },
            { $set: { bridgeUrl: url, lastRegisteredAt: new Date(), lastStatus: status, lastMessage: message, updatedBy: userId } },
            { upsert: true }
        );
    } catch (err) {
        console.error('[ABDM] could not persist bridge state:', err.message);
    }

    if (status === 'FAILED') throw httpError(502, message);
    return { success: true, bridgeUrl: url, probe, gatewayStatus: gateway && gateway.status, message };
}

async function verifyServices() {
    client.assertConfigured();
    const res = await client.getBridgeServices();
    return { success: true, services: res.data };
}

async function registerHospitalHip(hospitalId, { hipId, name, alias }, userId = null) {
    client.assertConfigured();
    const id = String(hipId || '').trim();
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) throw httpError(400, 'hipId must be 3-64 chars: letters, digits, _ or -');

    const hospital = await Hospital.findById(hospitalId).select('_id name abdm');
    if (!hospital) throw httpError(404, 'Hospital not found');
    const clash = await Hospital.findOne({ 'abdm.hipId': id, _id: { $ne: hospital._id } }).select('_id').lean();
    if (clash) throw httpError(409, 'This HIP ID is already assigned to another hospital');

    // Sandbox: register the facility by API. Production: link the facility through HFR instead.
    const svc = await client.addUpdateServices([{ id, name: name || hospital.name, type: 'HIP', active: true, alias: alias || [hospital.name] }]);

    hospital.set('abdm.enabled', true);
    hospital.set('abdm.hipId', id);
    await hospital.save();
    return { success: true, hospitalId: hospital._id, hipId: id, gatewayStatus: svc.status, registeredBy: userId };
}

async function getHospitalStatus(hospitalId) {
    const h = await Hospital.findById(hospitalId).select('name clinicType abdm').lean();
    if (!h) throw httpError(404, 'Hospital not found');
    const hipId = (h.abdm && h.abdm.hipId) || null;
    const enabled = Boolean(h.abdm && h.abdm.enabled);
    const readiness = await getOperationalReadiness({ hospitalId: h._id });
    return {
        success: true,
        hospital: h.name,
        clinicType: h.clinicType || 'hospital',
        enabled,
        hipId,
        scanShareReady: Boolean(enabled && hipId),
        readiness: {
            env: readiness.env,
            entityType: readiness.entityType,
            healthStatus: readiness.healthStatus,
            configured: readiness.configured,
            tokenEncryptionReady: readiness.tokenEncryptionReady,
            callbackVerificationReady: readiness.callbackVerificationReady,
            httpsBridge: readiness.httpsBridge,
            databaseIndexes: readiness.databaseIndexes,
            redisReadiness: readiness.redisReadiness,
            callbacks: readiness.callbacks,
            monitoring: readiness.monitoring,
            pendingExternal: readiness.pendingExternal,
            blockers: readiness.blockers,
        },
    };
}

module.exports = {
    validateBridgeUrl,
    probeBridge,
    getBridgeConfig,
    getPlatformReadiness,
    getOperationalReadiness,
    getDbIndexReadiness,
    registerBridgeUrl,
    verifyServices,
    registerHospitalHip,
    getHospitalStatus,
};
