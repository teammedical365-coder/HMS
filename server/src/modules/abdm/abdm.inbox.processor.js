'use strict';
/**
 * abdm.inbox.processor.js - background processing of stored ABDM callbacks.
 * Routes by path SUFFIX (ABDM sends the same callback under several prefixes).
 * Includes a recovery worker so a restart never loses a callback.
 */
const mongoose = require('mongoose');
const AbdmInbox = require('../../models/abdmInbox.model');
const Hospital = require('../../models/hospital.model');
const hip = require('./hip.service');
const m3Config = require('./m3/m3.config');
const m3Callbacks = require('./m3/m3.callback.service');
const {
    isM2HipCallbackPath,
    dispatch: dispatchM2HipCallback,
} = require('../abdmHip/hipCallback.dispatcher');
const {
    HipLinkToken,
    HipCareContext,
    HipSmsNotification,
    HipDiscoverySession,
    HipConsentArtefact,
} = require('../../models/abdmHip');

const MAX_ATTEMPTS = 5;

const HIU_ROUTES = [
    [m3Config.callbackSuffixPatterns.onConsentInit, 'onConsentInit'],
    [m3Config.callbackSuffixPatterns.onConsentStatus, 'onConsentStatus'],
    [m3Config.callbackSuffixPatterns.onConsentHiuNotify, 'onConsentHiuNotify'],
    [m3Config.callbackSuffixPatterns.onConsentFetch, 'onConsentFetch'],
    [m3Config.callbackSuffixPatterns.onHealthInfoHiuRequest, 'onHealthInfoHiuRequest'],
];

const ROUTES = [
    [/\/hip\/v3\/links\/link\/token$/i, 'onLinkToken'],
    [/\/token\/on-generate-token$/i, 'onLinkToken'],
    [/(?:\/patient\/share|\/patient-share\/v3\/share|\/patients\/profile\/share)$/i, 'onPatientShare'],
    [/\/patient\/care-context\/discover$/i, 'onDiscover'],
    [/\/link\/care-context\/init$/i, 'onLinkInit'],
    [/\/link\/care-context\/confirm$/i, 'onLinkConfirm'],
    [/\/request\/hip\/notify$/i, 'onConsentNotify'],
    [/\/health-information\/request$/i, 'onHealthInfoRequest'],
    [/\/abha\/deactivate$/i, 'onAbhaDeactivate'],
    [/on[-_]carecontext$/i, 'onCareContextLinked'],
];

async function processInbox(id) {
    const doc = await AbdmInbox.findOneAndUpdate(
        { _id: id, status: { $in: ['RECEIVED', 'FAILED'] }, attempts: { $lt: MAX_ATTEMPTS } },
        { $set: { status: 'PROCESSING', lockedAt: new Date(), lastAttemptAt: new Date() }, $inc: { attempts: 1 } },
        { new: true }
    );
    if (!doc) return; // already claimed / finished

    try {
        // 1. M3 HIU callback processing
        const hiuRoute = HIU_ROUTES.find(([re]) => re.test(doc.path));
        if (hiuRoute) {
            if (!m3Config.isM3Enabled()) {
                await AbdmInbox.updateOne(
                    { _id: doc._id },
                    { $set: { status: 'FAILED', error: 'ABDM M3 HIU workflows are disabled (ABDM_M3_ENABLED=false)', lockedAt: null } }
                );
                return;
            }
            const hiuHandler = hiuRoute[1];
            const meta = await m3Callbacks[hiuHandler]({
                hiuId: doc.hiuId || null,
                requestId: doc.requestId,
                body: doc.payload || {},
            });
            await AbdmInbox.updateOne({ _id: doc._id }, {
                $set: {
                    status: 'PROCESSED',
                    processedAt: new Date(),
                    lockedAt: null,
                    error: null,
                    hospitalId: (meta && meta.hospitalId) ? meta.hospitalId : null,
                    meta: meta || {},
                },
            });
            return;
        }

        // 2. M2 HIP callback processing
        if (isM2HipCallbackPath(doc.path)) {
            const payload = doc.payload || {};
            const nestedHipId = (payload.notification && payload.notification.consentDetail && payload.notification.consentDetail.hip && payload.notification.consentDetail.hip.id)
                ? String(payload.notification.consentDetail.hip.id).trim()
                : null;
            const initialHipId = doc.hipId || nestedHipId || null;

            let m2Hospital = initialHipId
                ? await Hospital.findOne({ 'abdm.hipId': initialHipId, isActive: true }).select('_id name clinicType abdm').lean()
                : null;
            let resolvedHospitalId = m2Hospital ? m2Hospital._id : null;
            let resolvedHipId = initialHipId || (m2Hospital && m2Hospital.abdm && m2Hospital.abdm.hipId) || null;

            const corrRequestId = payload && (
                (payload.response && payload.response.requestId) ||
                (payload.resp && payload.resp.requestId)
            );
            if (!resolvedHospitalId && corrRequestId) {
                const cleanCorr = String(corrRequestId).trim();
                const corrDoc = await HipLinkToken.findOne({ requestId: cleanCorr }).select('hospitalId hipId').lean()
                    || await HipLinkToken.findOne({ pendingRequestIds: cleanCorr }).select('hospitalId hipId').lean()
                    || await HipCareContext.findOne({ lastRequestId: cleanCorr }).select('hospitalId hipId').lean()
                    || await HipCareContext.findOne({
                        $or: [
                            { pendingRequestIds: cleanCorr },
                            { lastNotifyRequestId: cleanCorr },
                            { 'metadata.pendingNotifyRequestIds': cleanCorr },
                        ],
                    }).select('hospitalId hipId').lean()
                    || await HipSmsNotification.findOne({ requestId: cleanCorr }).select('hospitalId hipId').lean();
                if (corrDoc) {
                    resolvedHospitalId = corrDoc.hospitalId || null;
                    resolvedHipId = resolvedHipId || corrDoc.hipId || null;
                }
            }

            if (!resolvedHospitalId) {
                const linkRefNumber = payload.confirmation && payload.confirmation.linkRefNumber
                    ? String(payload.confirmation.linkRefNumber).trim()
                    : null;
                const transactionId = payload.transactionId ? String(payload.transactionId).trim() : null;
                const discoveryOr = [];
                if (linkRefNumber) discoveryOr.push({ linkRefNumber });
                if (transactionId) discoveryOr.push({ transactionId });

                if (discoveryOr.length > 0 && HipDiscoverySession && typeof HipDiscoverySession.findOne === 'function') {
                    const discQuery = discoveryOr.length === 1 ? discoveryOr[0] : { $or: discoveryOr };
                    const discDoc = await HipDiscoverySession.findOne(discQuery).select('hospitalId hipId').lean();
                    if (discDoc) {
                        resolvedHospitalId = discDoc.hospitalId || null;
                        resolvedHipId = resolvedHipId || discDoc.hipId || null;
                    }
                }
            }

            if (!resolvedHospitalId) {
                const consentId = (payload.hiRequest && payload.hiRequest.consent && payload.hiRequest.consent.id)
                    || (payload.notification && payload.notification.consentId)
                    || (payload.notification && payload.notification.consentDetail && payload.notification.consentDetail.consentId)
                    || null;
                if (consentId && HipConsentArtefact && typeof HipConsentArtefact.findOne === 'function') {
                    const consentDoc = await HipConsentArtefact.findOne({ consentId: String(consentId).trim() })
                        .select('hospitalId hipId')
                        .lean();
                    if (consentDoc) {
                        resolvedHospitalId = consentDoc.hospitalId || null;
                        resolvedHipId = resolvedHipId || consentDoc.hipId || null;
                    }
                }
            }

            if (resolvedHospitalId && !resolvedHipId) {
                const hospLookup = await Hospital.findById(resolvedHospitalId).select('abdm.hipId').lean();
                resolvedHipId = (hospLookup && hospLookup.abdm && hospLookup.abdm.hipId) || null;
            }

            if (!resolvedHospitalId) {
                await AbdmInbox.updateOne({ _id: doc._id }, { $set: { status: 'UNHANDLED', error: 'Unknown HIP ID', lockedAt: null } });
                return;
            }

            const m2Meta = await dispatchM2HipCallback({
                path: doc.path,
                hospitalId: resolvedHospitalId,
                hipId: resolvedHipId,
                requestId: doc.requestId,
                payload: doc.payload || {},
            });

            if (m2Meta && m2Meta.handled === false) {
                const isDeferred = m2Meta.reason === 'PHASE_3_PENDING';
                await AbdmInbox.updateOne({ _id: doc._id }, {
                    $set: {
                        status: isDeferred ? 'FAILED' : 'UNHANDLED',
                        lockedAt: null,
                        error: String(m2Meta.reason || 'M2 callback handler declined payload').slice(0, 500),
                        hospitalId: resolvedHospitalId,
                        meta: m2Meta,
                    },
                });
                return;
            }

            await AbdmInbox.updateOne({ _id: doc._id }, {
                $set: {
                    status: 'PROCESSED',
                    processedAt: new Date(),
                    lockedAt: null,
                    error: null,
                    hospitalId: resolvedHospitalId,
                    meta: m2Meta || {},
                },
            });
            return;
        }

        // 3. M1 legacy callback processing
        const route = ROUTES.find(([re]) => re.test(doc.path));
        if (!route) {
            await AbdmInbox.updateOne({ _id: doc._id }, { $set: { status: 'UNHANDLED', lockedAt: null, error: 'No handler for path' } });
            return;
        }
        const handlerName = route[1];

        let hospital = null;
        if (doc.hipId) {
            hospital = await Hospital.findOne({ 'abdm.hipId': doc.hipId, isActive: true }).select('_id name clinicType abdm').lean();
        }
        // onLinkToken / onCareContextLinked correlate by our own request id, so hospital is optional there
        if (!hospital && handlerName !== 'onLinkToken' && handlerName !== 'onCareContextLinked') {
            await AbdmInbox.updateOne({ _id: doc._id }, { $set: { status: 'UNHANDLED', lockedAt: null, error: 'Unknown HIP ID' } });
            return;
        }

        const meta = await hip[handlerName]({
            hospital,
            hipId: doc.hipId,
            requestId: doc.requestId,
            body: doc.payload || {},
        });

        await AbdmInbox.updateOne({ _id: doc._id }, {
            $set: {
                status: 'PROCESSED',
                processedAt: new Date(),
                lockedAt: null,
                error: null,
                hospitalId: hospital ? hospital._id : null,
                meta: meta || {},
            },
        });
    } catch (err) {
        if (err && err.unhandled) {
            await AbdmInbox.updateOne({ _id: doc._id }, { $set: { status: 'UNHANDLED', lockedAt: null, error: String(err.message).slice(0, 500) } });
            return;
        }
        await AbdmInbox.updateOne({ _id: doc._id }, { $set: { status: 'FAILED', lockedAt: null, error: String(err.message).slice(0, 500) } });
        console.error(`[ABDM] ${doc.path} failed (attempt ${doc.attempts}):`, err.message);
    }
}

/**
 * Recover stale PROCESSING locks (including attempt-#5 crash interruptions) and process due inbox callbacks.
 */
async function runInboxSweep({ nowMs = Date.now(), staleLockMs = 5 * 60 * 1000, retryDelayMs = 60 * 1000, batchLimit = 25 } = {}) {
    const staleCutoff = new Date(nowMs - staleLockMs);
    const retryCutoff = new Date(nowMs - retryDelayMs);

    // 1. Recover interrupted active rows (attempts <= MAX_ATTEMPTS): release lock AND roll back the crashed attempt count
    await AbdmInbox.updateMany(
        { status: 'PROCESSING', lockedAt: { $lt: staleCutoff }, attempts: { $gt: 0, $lte: MAX_ATTEMPTS } },
        {
            $set: {
                status: 'FAILED',
                lockedAt: null,
                error: 'Recovered stale PROCESSING lock after worker interruption',
            },
            $inc: { attempts: -1 },
        }
    );
    // 2. Release locks for any remaining stale PROCESSING rows (0 or > MAX_ATTEMPTS)
    await AbdmInbox.updateMany(
        { status: 'PROCESSING', lockedAt: { $lt: staleCutoff } },
        { $set: { status: 'FAILED', lockedAt: null } }
    );

    const due = await AbdmInbox.find({
        attempts: { $lt: MAX_ATTEMPTS },
        $or: [
            { status: 'RECEIVED', receivedAt: { $lt: retryCutoff } },
            { status: 'FAILED', $or: [{ lastAttemptAt: { $lt: retryCutoff } }, { lastAttemptAt: null }] },
        ],
    }).select('_id').limit(batchLimit).lean();

    for (const d of due) await processInbox(d._id);
    return { recoveredAndDueCount: due.length };
}

/** Call once from server.js after the DB connects. */
function startInboxWorker({ intervalMs = 30000 } = {}) {
    let running = false;
    const timer = setInterval(async () => {
        if (running || mongoose.connection.readyState !== 1) return;
        running = true;
        try {
            await runInboxSweep({ nowMs: Date.now() });
        } catch (err) {
            console.error('[ABDM] inbox worker error:', err.message);
        } finally {
            running = false;
        }
    }, intervalMs);
    if (timer.unref) timer.unref();
    return timer;
}

module.exports = { processInbox, runInboxSweep, startInboxWorker, ROUTES, HIU_ROUTES };
