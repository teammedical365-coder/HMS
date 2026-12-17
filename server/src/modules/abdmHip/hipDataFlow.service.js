'use strict';
const { v4: uuidv4 } = require('uuid');
const defaultConfig = require('../abdm/abdm.config');
const defaultGateway = require('./hipGateway.adapter');
const defaultPatientResolver = require('./hipPatientResolver.service');
const defaultConsentService = require('./hipConsent.service');
const defaultFhirBuilder = require('./hipFhirBuilder.service');
const defaultCryptoService = require('./hipCrypto.service');
const { formatAbdmTimestamp, sanitizeAbdmText } = require('./hipConstants');

function getDefaultModels() {
    const {
        HipCareContext,
        HipConsentArtefact,
        HipDataTransferJob,
    } = require('../../models/abdmHip');
    return { HipCareContext, HipConsentArtefact, HipDataTransferJob };
}

async function execOne(model, query) {
    if (!model || typeof model.findOne !== 'function') return null;
    return await model.findOne(query);
}

async function execMany(model, query) {
    if (!model || typeof model.find !== 'function') return [];
    const res = await model.find(query);
    return Array.isArray(res) ? res : [];
}

function createHipDataFlowService({
    models = null,
    gateway = defaultGateway,
    patientResolver = defaultPatientResolver,
    consentService = defaultConsentService,
    fhirBuilder = defaultFhirBuilder,
    cryptoService = defaultCryptoService,
    config = defaultConfig,
} = {}) {
    let cachedModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    /**
     * Step 1: Handle incoming POST /api/v3/hip/health-information/request callback.
     * Validates consent artefact, sends ACK/ERROR `on-request`, and executes data transfer.
     */
    async function handleHealthInfoRequest({ hospitalId, hipId, requestId, payload } = {}) {
        if (!hospitalId) {
            const err = new Error('hospitalId is required for health-information/request');
            err.status = 400;
            throw err;
        }

        const body = payload || {};
        const hiReq = body.hiRequest || {};
        // CRITICAL HIE-CM v3 RULE: transactionId lives at top-level `payload.transactionId`
        const transactionId = String(body.transactionId || hiReq.transactionId || '').trim();
        if (!transactionId) {
            const err = new Error('Health information request missing transactionId');
            err.status = 400;
            throw err;
        }

        const consentId = String((hiReq.consent && hiReq.consent.id) || '').trim();
        const dateRange = hiReq.dateRange || {};
        const dataPushUrl = String(hiReq.dataPushUrl || '').trim();
        const keyMaterial = hiReq.keyMaterial || null;

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        const effectiveHipId = (hospital && hospital.abdm && hospital.abdm.hipId) || hipId;
        if (!effectiveHipId) {
            const err = new Error('Active HIP ID is required for health information transfer');
            err.status = 409;
            throw err;
        }

        const { HipDataTransferJob } = getModels();
        const existingJob = await execOne(HipDataTransferJob, { hospitalId, transactionId });
        if (existingJob && ['TRANSFERRED', 'REJECTED', 'FAILED', 'PARTIAL'].includes(existingJob.status)) {
            return {
                idempotent: true,
                status: existingJob.status,
                transactionId,
                job: existingJob,
            };
        }

        const now = new Date();
        const job = existingJob || await HipDataTransferJob.create({
            hospitalId,
            hipId: effectiveHipId,
            transactionId,
            consentId: consentId || 'UNKNOWN',
            requestId: requestId || transactionId,
            dateRange: {
                from: dateRange.from ? new Date(dateRange.from) : null,
                to: dateRange.to ? new Date(dateRange.to) : null,
            },
            dataPushUrl: dataPushUrl || 'invalid://missing',
            hiuKeyMaterial: keyMaterial,
            status: 'RECEIVED',
            slaDeadlineAt: new Date(now.getTime() + 20 * 60 * 1000),
        });

        if (!consentId || !dataPushUrl) {
            const code = !consentId ? 'ABDM-1062' : 'ABDM-1101';
            const message = !consentId ? 'Consent ID is missing in hiRequest' : 'dataPushUrl is missing in hiRequest';
            job.status = 'REJECTED';
            job.error = { code, message };
            await job.save();

            await gateway.sendOnHealthInfoRequest({
                hipId: effectiveHipId,
                body: {
                    hiRequest: { transactionId, sessionStatus: 'ERRORED' },
                    error: { code, message },
                    response: { requestId },
                },
            });
            return { accepted: false, status: 'REJECTED', errorCode: code, transactionId };
        }

        if (typeof defaultGateway.validateDataPushUrl === 'function') {
            try {
                defaultGateway.validateDataPushUrl(dataPushUrl, { allowTestLoopback: true });
            } catch (urlErr) {
                const code = 'ABDM-1101';
                const message = sanitizeAbdmText(urlErr.message || 'Invalid or disallowed dataPushUrl', 200, 'Invalid dataPushUrl');
                job.status = 'REJECTED';
                job.error = { code, message };
                await job.save();

                await gateway.sendOnHealthInfoRequest({
                    hipId: effectiveHipId,
                    body: {
                        hiRequest: { transactionId, sessionStatus: 'ERRORED' },
                        error: { code, message },
                        response: { requestId },
                    },
                });
                return { accepted: false, status: 'REJECTED', errorCode: code, message, transactionId };
            }
        }

        const validation = await consentService.validateConsentForDataRequest({
            hospitalId,
            consentId,
            requestedDateRange: dateRange,
            keyMaterial,
            now,
        });

        if (!validation.valid) {
            job.status = 'REJECTED';
            job.error = { code: validation.code, message: validation.message };
            await job.save();

            await gateway.sendOnHealthInfoRequest({
                hipId: effectiveHipId,
                body: {
                    hiRequest: { transactionId, sessionStatus: 'ERRORED' },
                    error: { code: validation.code, message: validation.message },
                    response: { requestId },
                },
            });

            return {
                accepted: false,
                status: 'REJECTED',
                errorCode: validation.code,
                message: validation.message,
                transactionId,
            };
        }

        const isDataPushEnabled = () => {
            if (config && config !== defaultConfig && typeof config.dataPushEnabled === 'boolean') {
                return config.dataPushEnabled;
            }
            if (process.env.ABDM_DATAPUSH_ENABLED !== undefined) {
                return String(process.env.ABDM_DATAPUSH_ENABLED).trim().toLowerCase() === 'true';
            }
            return Boolean(config && config.dataPushEnabled);
        };

        if (!isDataPushEnabled()) {
            const disabledMsg = 'Health information data push is disabled (ABDM_DATAPUSH_ENABLED=false)';
            job.status = 'FAILED';
            job.error = { code: 'ABDM_DATA_PUSH_DISABLED', message: disabledMsg };
            await job.save();

            await gateway.sendOnHealthInfoRequest({
                hipId: effectiveHipId,
                body: {
                    hiRequest: { transactionId, sessionStatus: 'ERRORED' },
                    error: { code: 'ABDM-9999', message: disabledMsg },
                    response: { requestId },
                },
            });

            return {
                accepted: false,
                deferred: true,
                status: 'FAILED',
                errorCode: 'ABDM_DATA_PUSH_DISABLED',
                message: disabledMsg,
                transactionId,
            };
        }

        job.status = 'ACKNOWLEDGED';
        job.ackSentAt = new Date();
        await job.save();

        await gateway.sendOnHealthInfoRequest({
            hipId: effectiveHipId,
            body: {
                hiRequest: { transactionId, sessionStatus: 'ACKNOWLEDGED' },
                response: { requestId },
            },
        });

        const transferResult = await executeDataTransferJob({ hospitalId, transactionId });
        return {
            accepted: true,
            transactionId,
            ...transferResult,
        };
    }

    /**
     * Step 2: Builds FHIR R4 bundles from Master/Tenant DBs, Curve25519-Fidelius encrypts,
     * pushes pages directly to HIU `dataPushUrl` (without gateway headers), and notifies HIE-CM v3.
     */
    async function executeDataTransferJob({ hospitalId, transactionId, pageSize = 5 } = {}) {
        if (!hospitalId || !transactionId) {
            const err = new Error('hospitalId and transactionId are required');
            err.status = 400;
            throw err;
        }

        const { HipCareContext, HipConsentArtefact, HipDataTransferJob } = getModels();
        const job = await execOne(HipDataTransferJob, { hospitalId, transactionId: String(transactionId).trim() });
        if (!job) {
            const err = new Error('Data transfer job not found for facility');
            err.status = 404;
            throw err;
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        const effectiveHipId = (hospital && hospital.abdm && hospital.abdm.hipId) || job.hipId;

        const isDataPushEnabled = () => {
            if (config && config !== defaultConfig && typeof config.dataPushEnabled === 'boolean') {
                return config.dataPushEnabled;
            }
            if (process.env.ABDM_DATAPUSH_ENABLED !== undefined) {
                return String(process.env.ABDM_DATAPUSH_ENABLED).trim().toLowerCase() === 'true';
            }
            return Boolean(config && config.dataPushEnabled);
        };

        if (!isDataPushEnabled()) {
            const disabledMsg = 'Health information data push is disabled (ABDM_DATAPUSH_ENABLED=false)';
            const wasAcknowledged = Boolean(job.ackSentAt);
            job.status = 'FAILED';
            job.error = { code: 'ABDM_DATA_PUSH_DISABLED', message: disabledMsg };
            if (wasAcknowledged) {
                await gateway.sendHealthInfoNotify({
                    hipId: effectiveHipId,
                    body: {
                        notification: {
                            consentId: job.consentId,
                            transactionId: job.transactionId,
                            doneAt: formatAbdmTimestamp(new Date()),
                            notifier: { type: 'HIP', id: effectiveHipId },
                            statusNotification: {
                                sessionStatus: 'FAILED',
                                hipId: effectiveHipId,
                                statusResponses: [],
                            },
                        },
                    },
                }).catch(() => {});
                job.notifySentAt = new Date();
            }
            await job.save();
            return {
                status: 'FAILED',
                deferred: true,
                errorCode: 'ABDM_DATA_PUSH_DISABLED',
                message: disabledMsg,
                pagesPushed: 0,
                careContextStatuses: [],
            };
        }

        // Check 20-minute transfer SLA deadline
        if (job.slaDeadlineAt && Date.now() > new Date(job.slaDeadlineAt).getTime()) {
            job.status = 'FAILED';
            job.error = { code: 'ABDM-2406', message: 'Health information transfer SLA deadline (20 minutes) exceeded' };
            job.notifySentAt = new Date();
            await job.save();

            await gateway.sendHealthInfoNotify({
                hipId: effectiveHipId,
                body: {
                    notification: {
                        consentId: job.consentId,
                        transactionId: job.transactionId,
                        doneAt: formatAbdmTimestamp(new Date()),
                        notifier: { type: 'HIP', id: effectiveHipId },
                        statusNotification: {
                            sessionStatus: 'FAILED',
                            hipId: effectiveHipId,
                            statusResponses: [],
                        },
                    },
                },
            });

            return { status: 'FAILED', errorCode: 'ABDM-2406', pagesPushed: 0, careContextStatuses: [] };
        }

        const artefact = await execOne(HipConsentArtefact, { hospitalId, consentId: job.consentId });
        const now = new Date();
        if (!artefact || artefact.status !== 'GRANTED' || (artefact.permission && artefact.permission.dataEraseAt && now > new Date(artefact.permission.dataEraseAt))) {
            job.status = 'REJECTED';
            job.error = { code: 'ABDM-1062', message: 'Consent artefact revoked, expired, or missing prior to push' };
            await job.save();
            return { status: 'REJECTED', errorCode: 'ABDM-1062', pagesPushed: 0, careContextStatuses: [] };
        }

        const consentAbha = String(artefact.patientAbhaAddress || '').trim().toLowerCase();
        if (!consentAbha || consentAbha === 'unknown@abdm') {
            job.status = 'REJECTED';
            job.error = { code: 'ABDM-1062', message: 'Consent artefact missing valid patient ABHA address' };
            await job.save();
            return { status: 'REJECTED', errorCode: 'ABDM-1062', pagesPushed: 0, careContextStatuses: [] };
        }

        let resolvedConsentPatient = null;
        if (typeof patientResolver.discoverMatchingPatient === 'function') {
            try {
                const match = await patientResolver.discoverMatchingPatient({
                    hospitalId,
                    abhaAddress: consentAbha,
                });
                if (match && match.patient) {
                    resolvedConsentPatient = match.patient;
                }
            } catch (_) {
                // Fall back cleanly to strict abhaAddress query filtering
            }
        }

        job.status = 'PROCESSING';
        await job.save();

        // Filter LINKED care contexts strictly scoped to hospitalId AND consenting patient (never cross-patient)
        const careContextQuery = {
            hospitalId,
            linkStatus: 'LINKED',
        };
        if (resolvedConsentPatient && resolvedConsentPatient.patientId) {
            careContextQuery.patientId = resolvedConsentPatient.patientId;
            if (resolvedConsentPatient.patientModel) {
                careContextQuery.patientModel = resolvedConsentPatient.patientModel;
            }
        } else {
            careContextQuery.abhaAddress = consentAbha;
        }

        const patientLinked = await execMany(HipCareContext, careContextQuery);

        const allowedRefSet = Array.isArray(artefact.careContexts) && artefact.careContexts.length > 0
            ? new Set(artefact.careContexts.map((c) => c.careContextReference).filter(Boolean))
            : null;
        const allowedHiTypeSet = Array.isArray(artefact.hiTypes) && artefact.hiTypes.length > 0
            ? new Set(artefact.hiTypes)
            : null;
        const reqFromMs = job.dateRange && job.dateRange.from ? new Date(job.dateRange.from).getTime() : null;
        const reqToMs = job.dateRange && job.dateRange.to ? new Date(job.dateRange.to).getTime() : null;

        const targetContexts = patientLinked.filter((cc) => {
            const ccAbha = cc.abhaAddress ? String(cc.abhaAddress).trim().toLowerCase() : null;
            if (ccAbha && ccAbha !== consentAbha) return false;
            if (!ccAbha && (!resolvedConsentPatient || String(cc.patientId) !== String(resolvedConsentPatient.patientId))) {
                return false;
            }
            if (resolvedConsentPatient && resolvedConsentPatient.patientId && String(cc.patientId) !== String(resolvedConsentPatient.patientId)) {
                return false;
            }
            if (resolvedConsentPatient && resolvedConsentPatient.patientModel && cc.patientModel && cc.patientModel !== resolvedConsentPatient.patientModel) {
                return false;
            }
            if (allowedRefSet && !allowedRefSet.has(cc.referenceNumber)) return false;
            if (allowedHiTypeSet && !allowedHiTypeSet.has(cc.hiType)) return false;
            const recMs = cc.recordDate ? new Date(cc.recordDate).getTime() : 0;
            if (reqFromMs !== null && recMs < reqFromMs) return false;
            if (reqToMs !== null && recMs > reqToMs) return false;
            return true;
        });

        // One fresh ephemeral ECDH keypair + 32-byte nonce per transaction (matching HIU curve/key format)
        const senderKeys = cryptoService.generateKeyMaterial({
            expiryMs: 15 * 60 * 1000,
            peerKeyMaterial: job.hiuKeyMaterial,
        });
        job.hipPublicKey = senderKeys.publicKeyBase64;

        const receiverPublicKeyBase64 = job.hiuKeyMaterial && job.hiuKeyMaterial.dhPublicKey && job.hiuKeyMaterial.dhPublicKey.keyValue;
        const receiverCurve = job.hiuKeyMaterial && job.hiuKeyMaterial.curve;
        const receiverNonceBase64 = job.hiuKeyMaterial && job.hiuKeyMaterial.nonce;

        const builtEntries = [];
        const statusMap = new Map();

        for (const cc of targetContexts) {
            try {
                const patient = await patientResolver.resolvePatientById({
                    hospitalId,
                    patientId: cc.patientId,
                    patientModel: cc.patientModel,
                });
                if (!patient) {
                    throw new Error('Linked patient record not found within tenant');
                }
                if (patient.abhaAddress && String(patient.abhaAddress).trim().toLowerCase() !== consentAbha) {
                    throw new Error('Patient ABHA address does not match consent artefact');
                }

                const sourceRecord = await patientResolver.resolveClinicalSourceRecord({
                    hospitalId,
                    sourceDb: cc.sourceDb,
                    sourceModel: cc.sourceModel,
                    sourceRecordId: cc.sourceRecordId,
                    patientId: cc.patientId,
                    patientModel: cc.patientModel,
                });
                if (!sourceRecord) {
                    throw new Error(`Clinical source record ${cc.sourceModel}:${cc.sourceRecordId} not found`);
                }

                const bundle = await fhirBuilder.buildFhirBundleWithAttachments({
                    hiType: cc.hiType,
                    hospital: hospital || { _id: hospitalId, abdm: { hipId: effectiveHipId } },
                    patient,
                    practitioner: {
                        name: sourceRecord.doctorName || sourceRecord.referringDoctor?.name || undefined,
                        doctorId: sourceRecord.doctorId || undefined,
                    },
                    sourceRecord,
                    careContext: cc,
                });

                fhirBuilder.validateFhirBundle(bundle, cc.hiType);

                const encrypted = cryptoService.encryptFhirPayload({
                    plaintext: JSON.stringify(bundle),
                    senderPrivateKeyHex: senderKeys.privateKeyHex,
                    senderPrivateKeyPem: senderKeys.privateKeyPem,
                    senderNonceBase64: senderKeys.nonceBase64,
                    receiverPublicKeyBase64,
                    receiverCurve,
                    receiverNonceBase64,
                });

                builtEntries.push({
                    content: encrypted.encryptedBase64,
                    media: 'application/fhir+json',
                    checksum: encrypted.checksum,
                    careContextReference: cc.referenceNumber,
                });
                statusMap.set(cc.referenceNumber, {
                    careContextReference: cc.referenceNumber,
                    hiStatus: 'DELIVERED',
                    description: 'Delivered',
                });
            } catch (itemErr) {
                statusMap.set(cc.referenceNumber, {
                    careContextReference: cc.referenceNumber,
                    hiStatus: 'ERRORED',
                    description: sanitizeAbdmText(itemErr.message || 'Failed to build or encrypt FHIR bundle', 200, 'Failed to build or encrypt FHIR bundle'),
                });
            }
        }

        const normalizedPageSize = Math.max(1, Number(pageSize) || 5);
        const totalPages = builtEntries.length > 0 ? Math.ceil(builtEntries.length / normalizedPageSize) : 0;
        let pagesPushed = 0;

        const pushAuthToken = (config && config.dataPushBearerToken) || process.env.ABDM_HIP_DATA_PUSH_BEARER_TOKEN || '';
        for (let p = 0; p < totalPages; p += 1) {
            const liveArtCheck = await execOne(HipConsentArtefact, { hospitalId, consentId: job.consentId });
            if (liveArtCheck && (liveArtCheck.status !== 'GRANTED' || liveArtCheck.revokedAt || (liveArtCheck.permission && liveArtCheck.permission.dataEraseAt && Date.now() > new Date(liveArtCheck.permission.dataEraseAt).getTime()))) {
                const blockedCode = (liveArtCheck.status === 'REVOKED' || liveArtCheck.revokedAt) ? 'ABDM-1062' : 'ABDM-1063';
                for (let rem = p; rem < totalPages; rem += 1) {
                    const remSlice = builtEntries.slice(rem * normalizedPageSize, (rem + 1) * normalizedPageSize);
                    for (const entry of remSlice) {
                        statusMap.set(entry.careContextReference, {
                            careContextReference: entry.careContextReference,
                            hiStatus: 'ERRORED',
                            description: `${blockedCode}: Consent no longer active mid-transfer (${liveArtCheck.revokedAt ? 'REVOKED' : liveArtCheck.status})`,
                        });
                    }
                }
                break;
            }
            const slice = builtEntries.slice(p * normalizedPageSize, (p + 1) * normalizedPageSize);
            try {
                const pushHeaders = {
                    'REQUEST-ID': uuidv4(),
                    TIMESTAMP: formatAbdmTimestamp(),
                };
                if (String(pushAuthToken).trim()) {
                    const trimmedAuth = String(pushAuthToken).trim();
                    pushHeaders.Authorization = /^Bearer\s+/i.test(trimmedAuth) ? trimmedAuth : `Bearer ${trimmedAuth}`;
                }
                await gateway.pushEncryptedHealthInfo(
                    job.dataPushUrl,
                    {
                        pageNumber: p,
                        pageCount: totalPages,
                        transactionId: job.transactionId,
                        entries: slice,
                        keyMaterial: senderKeys.keyMaterial,
                    },
                    pushHeaders
                );
                pagesPushed += 1;
            } catch (pushErr) {
                for (const entry of slice) {
                    statusMap.set(entry.careContextReference, {
                        careContextReference: entry.careContextReference,
                        hiStatus: 'ERRORED',
                        description: sanitizeAbdmText(pushErr.message || 'Direct HIU push failed', 200, 'Direct HIU push failed'),
                    });
                }
            }
        }

        if (targetContexts.length === 0) {
            const requestedRefs = Array.isArray(artefact.careContexts) && artefact.careContexts.length > 0
                ? artefact.careContexts.map((c) => c.careContextReference).filter(Boolean)
                : [];
            for (const ref of requestedRefs) {
                if (!statusMap.has(ref)) {
                    statusMap.set(ref, {
                        careContextReference: ref,
                        hiStatus: 'ERRORED',
                        description: 'No matching linked care context found in requested consent or date range',
                    });
                }
            }
        }

        const careContextStatuses = Array.from(statusMap.values());
        const deliveredCount = careContextStatuses.filter((s) => s.hiStatus === 'DELIVERED').length;
        const erroredCount = careContextStatuses.filter((s) => s.hiStatus === 'ERRORED').length;

        let jobStatus = 'TRANSFERRED';
        let notifySessionStatus = 'TRANSFERRED';

        if (deliveredCount === 0) {
            jobStatus = 'FAILED';
            notifySessionStatus = 'FAILED';
        } else if (deliveredCount > 0 && erroredCount > 0) {
            jobStatus = 'PARTIAL';
            notifySessionStatus = 'TRANSFERRED';
        }

        await gateway.sendHealthInfoNotify({
            hipId: effectiveHipId,
            body: {
                notification: {
                    consentId: job.consentId,
                    transactionId: job.transactionId,
                    doneAt: formatAbdmTimestamp(new Date()),
                    notifier: { type: 'HIP', id: effectiveHipId },
                    statusNotification: {
                        sessionStatus: notifySessionStatus,
                        hipId: effectiveHipId,
                        statusResponses: careContextStatuses,
                    },
                },
            },
        });

        job.status = jobStatus;
        job.pageCount = totalPages;
        job.pagesPushed = pagesPushed;
        job.careContextStatuses = careContextStatuses;
        job.notifySentAt = new Date();
        if (jobStatus === 'FAILED') {
            job.error = targetContexts.length === 0
                ? { code: 'ABDM-1026', message: 'No matching linked care contexts found in requested consent or date range' }
                : { code: 'ABDM-2402', message: 'One or more health information pushes failed' };
        } else {
            job.error = { code: null, message: null };
        }
        await job.save();

        return {
            status: jobStatus,
            sessionStatus: notifySessionStatus,
            pageCount: totalPages,
            pagesPushed,
            careContextStatuses,
            notifySentAt: job.notifySentAt,
        };
    }

    return {
        handleHealthInfoRequest,
        executeDataTransferJob,
    };
}

const defaultService = createHipDataFlowService();

module.exports = {
    createHipDataFlowService,
    ...defaultService,
};
