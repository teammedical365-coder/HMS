'use strict';
const defaultConfig = require('../abdm/abdm.config');
const defaultLinkingService = require('./hipLinking.service');
const defaultPatientResolver = require('./hipPatientResolver.service');
const { isMockCareContextLinkEnabled, isMockPersistedLinkToken } = require('./hipGateway.adapter');

function isAutoHookEnabled() {
    const raw = String(process.env.ABDM_M2_AUTO_HOOK_ENABLED || '').trim().toLowerCase();
    return raw !== 'false' && raw !== '0' && raw !== 'off';
}

function getDefaultModels() {
    const { HipLinkToken } = require('../../models/abdmHip');
    return { HipLinkToken };
}

function formatSafeDateLabel(dateValue) {
    const d = dateValue ? new Date(dateValue) : new Date();
    const safe = Number.isNaN(d.getTime()) ? new Date() : d;
    return safe.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
    });
}

async function execLatestReadyToken(model, query) {
    if (!model || typeof model.findOne !== 'function') return null;
    let q = model.findOne(query);
    if (q && typeof q.sort === 'function') q = q.sort({ issuedAt: -1, updatedAt: -1 });
    return await q;
}

function createHipAutoHookService({
    linkingService = defaultLinkingService,
    patientResolver = defaultPatientResolver,
    models = null,
    logger = console,
    config = defaultConfig,
} = {}) {
    let cachedModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    async function _checkPreconditions(hospitalId, patientId, patientModel) {
        if (!isAutoHookEnabled()) {
            return { ok: false, skipped: true, reason: 'AUTO_HOOK_DISABLED' };
        }
        if (!hospitalId || !patientId) {
            return { ok: false, skipped: true, reason: 'MISSING_IDS' };
        }
        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        if (!hospital) {
            return { ok: false, skipped: true, reason: 'ABDM_NOT_ENABLED' };
        }
        const patient = await patientResolver.resolvePatientById({
            hospitalId,
            patientId,
            patientModel,
        });
        if (!patient) {
            return { ok: false, skipped: true, reason: 'PATIENT_NOT_FOUND' };
        }
        return { ok: true, hospital, patient };
    }

    async function _autoLinkIfPossible({
        hospitalId,
        patient,
        careContextRefs,
        autoGenerateToken = false,
    }) {
        if (!careContextRefs || careContextRefs.length === 0) {
            return { linkTriggered: false, reason: 'NO_CARE_CONTEXTS' };
        }
        if (!patient.abhaVerified || !patient.abhaAddress) {
            return { linkTriggered: false, reason: 'PATIENT_ABHA_NOT_VERIFIED' };
        }

        const { HipLinkToken } = getModels();
        const readyToken = await execLatestReadyToken(HipLinkToken, {
            hospitalId,
            patientId: patient.patientId,
            patientModel: patient.patientModel,
            status: 'READY',
        });

        const allowMockLink = isMockCareContextLinkEnabled();
        const persistedMockToken = isMockPersistedLinkToken(readyToken);
        const mockTokenUsable = Boolean(
            allowMockLink &&
            readyToken &&
            readyToken.status === 'READY' &&
            readyToken.tokenHash &&
            (!readyToken.expiresAt || new Date(readyToken.expiresAt).getTime() > Date.now())
        );

        const tokenUsable = Boolean(
            readyToken &&
            (mockTokenUsable ||
                (!persistedMockToken &&
                    (typeof readyToken.isUsable === 'function'
                        ? readyToken.isUsable()
                        : (readyToken.status === 'READY' && readyToken.tokenEncrypted && (!readyToken.expiresAt || new Date(readyToken.expiresAt).getTime() > Date.now())))))
        );

        if (tokenUsable) {
            const linkRes = await linkingService.linkCareContexts({
                hospitalId,
                patientId: patient.patientId,
                patientModel: patient.patientModel,
                careContextRefs,
            });
            return {
                linkTriggered: Boolean(linkRes && linkRes.accepted),
                linkStatus: (linkRes && linkRes.status) || 'LINK_REQUESTED',
                requestId: (linkRes && linkRes.requestId) || null,
            };
        }

        if (autoGenerateToken) {
            const pendingToken = await execLatestReadyToken(HipLinkToken, {
                hospitalId,
                patientId: patient.patientId,
                patientModel: patient.patientModel,
                status: 'PENDING',
            });
            const pendingWindowMs = (config && Number.isFinite(Number(config.linkTokenPendingTtlMs)) && Number(config.linkTokenPendingTtlMs) > 0)
                ? Number(config.linkTokenPendingTtlMs)
                : (Number(HipLinkToken && HipLinkToken.DEFAULT_PENDING_WINDOW_MS) || 2 * 60 * 1000);
            const pendingActive = Boolean(
                pendingToken && (
                    typeof pendingToken.isPendingActive === 'function'
                        ? pendingToken.isPendingActive(pendingWindowMs)
                        : (() => {
                            const startedRaw = pendingToken.activeRequestStartedAt || pendingToken.lastRequestAttemptAt || pendingToken.updatedAt || pendingToken.createdAt;
                            if (!startedRaw) return true;
                            const elapsed = Date.now() - new Date(startedRaw).getTime();
                            return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < pendingWindowMs;
                        })()
                )
            );
            if (pendingActive) {
                return {
                    linkTriggered: false,
                    tokenRequested: false,
                    tokenPending: true,
                    reason: 'LINK_TOKEN_ALREADY_PENDING',
                };
            }
            try {
                const genRes = await linkingService.generateLinkToken({
                    hospitalId,
                    patientId: patient.patientId,
                    patientModel: patient.patientModel,
                });
                return {
                    linkTriggered: false,
                    tokenRequested: Boolean(genRes && !genRes.reused),
                    reason: 'LINK_TOKEN_REQUESTED',
                };
            } catch (genErr) {
                if (genErr && genErr.code === 'LINK_TOKEN_PENDING') {
                    return {
                        linkTriggered: false,
                        tokenRequested: false,
                        tokenPending: true,
                        reason: 'LINK_TOKEN_ALREADY_PENDING',
                    };
                }
                throw genErr;
            }
        }

        return { linkTriggered: false, reason: 'NO_USABLE_LINK_TOKEN' };
    }

    /**
     * Hook 1: OPD Consultation Completed / Prescription Saved (Master DB `Appointment` or `ClinicalVisit`).
     * Guaranteed fail-safe: NEVER throws to caller.
     */
    async function onOpdConsultationCompleted({
        hospitalId,
        appointmentId,
        sourceModel = 'Appointment',
        patientId,
        patientModel = 'User',
        recordDate = new Date(),
        hasPrescription = false,
        hasConsultation = true,
        autoGenerateToken = false,
    } = {}) {
        try {
            if (!appointmentId || (!hasConsultation && !hasPrescription)) {
                return { skipped: true, reason: 'NO_ELIGIBLE_RECORD' };
            }
            const pre = await _checkPreconditions(hospitalId, patientId, patientModel);
            if (!pre.ok) return { skipped: pre.skipped, reason: pre.reason };

            const effectiveSourceModel = String(sourceModel || '').trim() === 'ClinicalVisit'
                ? 'ClinicalVisit'
                : 'Appointment';
            const dateLabel = formatSafeDateLabel(recordDate);
            const createdRefs = [];
            const careContexts = [];

            if (hasConsultation) {
                const opdRes = await linkingService.createOrUpsertCareContext({
                    hospitalId,
                    patientId: pre.patient.patientId,
                    patientModel: pre.patient.patientModel,
                    hiType: 'OPConsultation',
                    sourceDb: 'master',
                    sourceModel: effectiveSourceModel,
                    sourceRecordId: String(appointmentId),
                    recordDate,
                    display: `OPD Visit - ${dateLabel}`,
                });
                createdRefs.push(opdRes.careContext.referenceNumber);
                careContexts.push(opdRes.careContext);
            }

            if (hasPrescription) {
                const rxRes = await linkingService.createOrUpsertCareContext({
                    hospitalId,
                    patientId: pre.patient.patientId,
                    patientModel: pre.patient.patientModel,
                    hiType: 'Prescription',
                    sourceDb: 'master',
                    sourceModel: effectiveSourceModel,
                    sourceRecordId: String(appointmentId),
                    recordDate,
                    display: `Prescription - ${dateLabel}`,
                });
                createdRefs.push(rxRes.careContext.referenceNumber);
                careContexts.push(rxRes.careContext);
            }

            const linkOutcome = await _autoLinkIfPossible({
                hospitalId,
                patient: pre.patient,
                careContextRefs: createdRefs,
                autoGenerateToken,
            });

            return {
                skipped: false,
                careContextRefs: createdRefs,
                careContexts,
                ...linkOutcome,
            };
        } catch (err) {
            if (logger && typeof logger.warn === 'function') {
                logger.warn('[ABDM-HIP AutoHook] onOpdConsultationCompleted failed safely:', err.message);
            }
            return { skipped: false, safeFailed: true, error: err.message };
        }
    }

    /**
     * Hook 2: Lab Report Officially Released (Master DB `LabReport`).
     * Guaranteed fail-safe: NEVER throws to caller.
     */
    async function onLabReportReleased({
        hospitalId,
        labReportId,
        reportNumber = null,
        patientId,
        patientModel = 'User',
        recordDate = new Date(),
        autoGenerateToken = false,
    } = {}) {
        try {
            if (!labReportId) return { skipped: true, reason: 'MISSING_LAB_REPORT_ID' };
            const pre = await _checkPreconditions(hospitalId, patientId, patientModel);
            if (!pre.ok) return { skipped: pre.skipped, reason: pre.reason };

            const dateLabel = formatSafeDateLabel(recordDate);
            const res = await linkingService.createOrUpsertCareContext({
                hospitalId,
                patientId: pre.patient.patientId,
                patientModel: pre.patient.patientModel,
                hiType: 'DiagnosticReport',
                sourceDb: 'master',
                sourceModel: 'LabReport',
                sourceRecordId: String(labReportId),
                recordDate,
                display: `Lab Report - ${dateLabel}`,
                metadata: reportNumber ? { reportNumber: String(reportNumber) } : {},
            });

            const linkOutcome = await _autoLinkIfPossible({
                hospitalId,
                patient: pre.patient,
                careContextRefs: [res.careContext.referenceNumber],
                autoGenerateToken,
            });

            return {
                skipped: false,
                careContextRefs: [res.careContext.referenceNumber],
                careContext: res.careContext,
                ...linkOutcome,
            };
        } catch (err) {
            if (logger && typeof logger.warn === 'function') {
                logger.warn('[ABDM-HIP AutoHook] onLabReportReleased failed safely:', err.message);
            }
            return { skipped: false, safeFailed: true, error: err.message };
        }
    }

    /**
     * Hook 3: IPD Discharge Summary Finalized (Tenant DB `Admission`).
     * Guaranteed fail-safe: NEVER throws to caller.
     */
    async function onIpdDischargeFinalized({
        hospitalId,
        admissionId,
        ipdNumber = null,
        patientId,
        recordDate = new Date(),
        autoGenerateToken = false,
    } = {}) {
        try {
            if (!admissionId) return { skipped: true, reason: 'MISSING_ADMISSION_ID' };
            const pre = await _checkPreconditions(hospitalId, patientId, 'User');
            if (!pre.ok) return { skipped: pre.skipped, reason: pre.reason };

            const dateLabel = formatSafeDateLabel(recordDate);
            const res = await linkingService.createOrUpsertCareContext({
                hospitalId,
                patientId: pre.patient.patientId,
                patientModel: 'User',
                hiType: 'DischargeSummary',
                sourceDb: 'tenant',
                sourceModel: 'Admission',
                sourceRecordId: String(admissionId),
                recordDate,
                display: `Discharge Summary - ${dateLabel}`,
                metadata: ipdNumber ? { ipdNumber: String(ipdNumber) } : {},
            });

            const linkOutcome = await _autoLinkIfPossible({
                hospitalId,
                patient: pre.patient,
                careContextRefs: [res.careContext.referenceNumber],
                autoGenerateToken,
            });

            return {
                skipped: false,
                careContextRefs: [res.careContext.referenceNumber],
                careContext: res.careContext,
                ...linkOutcome,
            };
        } catch (err) {
            if (logger && typeof logger.warn === 'function') {
                logger.warn('[ABDM-HIP AutoHook] onIpdDischargeFinalized failed safely:', err.message);
            }
            return { skipped: false, safeFailed: true, error: err.message };
        }
    }

    /**
     * Hook 4: Clinical Document Uploaded (`Report`, `UserDocument`, `ClinicPatientReport`).
     * Guaranteed fail-safe: NEVER throws to caller.
     */
    async function onClinicalDocumentUploaded({
        hospitalId,
        sourceModel,
        sourceRecordId,
        patientId,
        patientModel = 'User',
        recordDate = new Date(),
        hiType = 'HealthDocumentRecord',
        autoGenerateToken = false,
    } = {}) {
        try {
            if (!sourceModel || !sourceRecordId) return { skipped: true, reason: 'MISSING_SOURCE' };
            const pre = await _checkPreconditions(hospitalId, patientId, patientModel);
            if (!pre.ok) return { skipped: pre.skipped, reason: pre.reason };

            const allowedHiType = ['HealthDocumentRecord', 'DiagnosticReport'].includes(hiType)
                ? hiType
                : 'HealthDocumentRecord';
            const dateLabel = formatSafeDateLabel(recordDate);
            const res = await linkingService.createOrUpsertCareContext({
                hospitalId,
                patientId: pre.patient.patientId,
                patientModel: pre.patient.patientModel,
                hiType: allowedHiType,
                sourceDb: 'master',
                sourceModel: String(sourceModel),
                sourceRecordId: String(sourceRecordId),
                recordDate,
                display: `${allowedHiType === 'DiagnosticReport' ? 'Diagnostic Report' : 'Clinical Document'} - ${dateLabel}`,
            });

            const linkOutcome = await _autoLinkIfPossible({
                hospitalId,
                patient: pre.patient,
                careContextRefs: [res.careContext.referenceNumber],
                autoGenerateToken,
            });

            return {
                skipped: false,
                careContextRefs: [res.careContext.referenceNumber],
                careContext: res.careContext,
                ...linkOutcome,
            };
        } catch (err) {
            if (logger && typeof logger.warn === 'function') {
                logger.warn('[ABDM-HIP AutoHook] onClinicalDocumentUploaded failed safely:', err.message);
            }
            return { skipped: false, safeFailed: true, error: err.message };
        }
    }

    return {
        isAutoHookEnabled: () => isAutoHookEnabled(),
        onOpdConsultationCompleted,
        onLabReportReleased,
        onIpdDischargeFinalized,
        onClinicalDocumentUploaded,
        _config: config,
    };
}

const defaultAutoHook = createHipAutoHookService();

module.exports = {
    createHipAutoHookService,
    isAutoHookEnabled,
    ...defaultAutoHook,
};
