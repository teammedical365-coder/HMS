'use strict';
/**
 * m3.routes.js — Express routes for ABDM M3 (HIU) Phase M3-C foundation & secure dataPushUrl endpoint.
 *
 * - dataPushLimiter reuses shared buildAbdmStore + registerAbdmStoreResetListener dynamically on use
 *   without modifying rateLimiter.js startup limiter instantiation counts.
 * - Authenticated /api/abdm/m3/* routes enforce verifyToken + strict M3 RBAC & tenant isolation.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { verifyToken } = require('../../../middleware/auth.middleware');
const {
    abdmStatusLimiter,
    buildAbdmStore,
    registerAbdmStoreResetListener,
} = require('../../../middleware/rateLimiter');
const m3Config = require('./m3.config');
const c = require('./m3.controller');

let cachedDataPushLimiter = null;
let cachedM3WriteLimiter = null;
registerAbdmStoreResetListener(() => {
    cachedDataPushLimiter = null;
    cachedM3WriteLimiter = null;
});

function getM3WriteLimiter() {
    if (!cachedM3WriteLimiter) {
        cachedM3WriteLimiter = rateLimit({
            windowMs: 60 * 1000,
            limit: Number(process.env.ABDM_M3_WRITE_RATE_LIMIT_MAX) || 60,
            standardHeaders: true,
            legacyHeaders: false,
            store: buildAbdmStore('abdm_m3_write'),
            validate: { creationStack: false },
            message: { error: { code: 429, message: 'Too many M3 orchestration write requests' } },
        });
    }
    return cachedM3WriteLimiter;
}

const abdmM3WriteLimiter = (req, res, next) => getM3WriteLimiter()(req, res, next);
abdmM3WriteLimiter.resetKey = (key) => getM3WriteLimiter().resetKey(key);
abdmM3WriteLimiter.getKey = (key) => getM3WriteLimiter().getKey(key);

function getM3DataPushLimiter() {
    if (!cachedDataPushLimiter) {
        cachedDataPushLimiter = rateLimit({
            windowMs: 60 * 1000,
            limit: Number(process.env.ABDM_M3_DATA_PUSH_RATE_LIMIT_MAX) || 300,
            standardHeaders: true,
            legacyHeaders: false,
            store: buildAbdmStore('abdm_m3_data_push'),
            validate: { creationStack: false },
            message: { error: { code: 429, message: 'Too many data-push requests' } },
        });
    }
    return cachedDataPushLimiter;
}

const abdmM3DataPushLimiter = (req, res, next) => getM3DataPushLimiter()(req, res, next);
abdmM3DataPushLimiter.resetKey = (key) => getM3DataPushLimiter().resetKey(key);
abdmM3DataPushLimiter.getKey = (key) => getM3DataPushLimiter().getKey(key);

function requireM3Enabled(req, res, next) {
    if (!m3Config.isM3Enabled()) {
        return res.status(503).json({
            success: false,
            code: 'ABDM_M3_DISABLED',
            message: 'ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)',
        });
    }
    return next();
}

const m3Router = express.Router();
m3Router.use(verifyToken);

const pushPathCheck = m3Config.validateDataPushPath(m3Config.dataPushPath);
if (!pushPathCheck.valid) {
    throw new Error(`[ABDM M3 Routes Error] ${pushPathCheck.reason}`);
}

m3Router.get('/status', abdmStatusLimiter, c.getStatus);
m3Router.get('/readiness', c.authorizeM3('READINESS'), abdmStatusLimiter, c.getReadiness);
m3Router.get('/overview', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.getM3Overview);
m3Router.get('/patients/search', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.searchM3Patients);
m3Router.get('/consents', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.listConsentRequests);
m3Router.post('/consents', c.authorizeM3('INITIATE'), requireM3Enabled, abdmM3WriteLimiter, c.createConsentRequest);
m3Router.get('/consents/:consentRequestId', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.getConsentRequestDetail);
m3Router.post('/consents/:consentRequestId/sync', c.authorizeM3('INITIATE'), requireM3Enabled, abdmM3WriteLimiter, c.syncConsentRequestStatus);
m3Router.post('/artefacts/:consentId/fetch', c.authorizeM3('INITIATE'), requireM3Enabled, abdmM3WriteLimiter, c.fetchConsentArtefactDetail);
m3Router.get('/health-info/requests', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.listHealthInfoRequests);
m3Router.post('/health-info/request', c.authorizeM3('INITIATE'), requireM3Enabled, abdmM3WriteLimiter, c.requestHealthInfoTransfer);
m3Router.get('/health-info/requests/:requestId', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.getHealthInfoRequestDetail);
m3Router.post('/health-info/requests/:transactionId/receipt-prepare', c.authorizeM3('INITIATE'), requireM3Enabled, abdmM3WriteLimiter, c.prepareHealthInfoReceiptNotification);
m3Router.post('/health-info/requests/:transactionId/complete', c.authorizeM3('INITIATE'), requireM3Enabled, abdmM3WriteLimiter, c.completeHealthInfoTransfer);
m3Router.get('/records', c.authorizeM3('VIEW_SUMMARY'), requireM3Enabled, abdmStatusLimiter, c.listRetrievedRecords);
m3Router.post('/records/purge-expired', c.authorizeM3('ADMIN_PURGE'), requireM3Enabled, abdmM3WriteLimiter, c.purgeExpiredRecords);
m3Router.get('/records/:recordId', c.authorizeM3('DECRYPT_FHIR'), requireM3Enabled, abdmStatusLimiter, c.getRetrievedRecordDetail);
m3Router.get('/audit-events', c.authorizeM3('READINESS'), requireM3Enabled, abdmStatusLimiter, c.listAuditEvents);

module.exports = {
    dataPushPath: m3Config.dataPushPath,
    dataPushMaxBodyBytes: m3Config.dataPushMaxBodyBytes,
    abdmM3DataPushLimiter,
    abdmM3WriteLimiter,
    requireM3Enabled,
    verifyM3DataPush: c.verifyM3DataPush,
    m3DataPushHandler: c.m3DataPushHandler,
    m3Router,
};
