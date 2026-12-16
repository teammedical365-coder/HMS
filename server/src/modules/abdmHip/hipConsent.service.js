'use strict';
const defaultGateway = require('./hipGateway.adapter');
const defaultPatientResolver = require('./hipPatientResolver.service');
const defaultCryptoService = require('./hipCrypto.service');

function getDefaultModels() {
    const { HipConsentArtefact, HipDataTransferJob } = require('../../models/abdmHip');
    return { HipConsentArtefact, HipDataTransferJob };
}

function toValidDateOrNull(raw) {
    if (!raw) return null;
    const d = raw instanceof Date ? raw : new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
}

async function execOne(model, query) {
    if (!model || typeof model.findOne !== 'function') return null;
    return await model.findOne(query);
}

function createHipConsentService({
    models = null,
    gateway = defaultGateway,
    patientResolver = defaultPatientResolver,
    cryptoService = defaultCryptoService,
} = {}) {
    let cachedModels = null;
    const getModels = () => {
        if (models) return models;
        if (!cachedModels) cachedModels = getDefaultModels();
        return cachedModels;
    };

    /**
     * Handles POST /api/v3/consent/request/hip/notify
     * Upserts tenant-scoped HipConsentArtefact and replies with single acknowledgement object.
     */
    async function handleConsentNotify({ hospitalId, hipId, requestId, payload } = {}) {
        if (!hospitalId) {
            const err = new Error('hospitalId is required for consent notify handling');
            err.status = 400;
            throw err;
        }

        const body = payload || {};
        const n = body.notification || {};
        const cd = n.consentDetail || {};
        const consentId = String(n.consentId || cd.consentId || '').trim();
        if (!consentId) {
            const err = new Error('Consent notification missing consentId');
            err.status = 400;
            throw err;
        }

        const status = String(n.status || '').toUpperCase().trim();
        if (!['GRANTED', 'REVOKED', 'EXPIRED'].includes(status)) {
            const err = new Error(`Unsupported consent notification status: '${status}'`);
            err.status = 400;
            throw err;
        }

        const hospital = await patientResolver.resolveActiveHospitalById(hospitalId);
        const effectiveHipId = (hospital && hospital.abdm && hospital.abdm.hipId) || hipId;
        if (!effectiveHipId) {
            const err = new Error('Active HIP ID is required for consent notification');
            err.status = 409;
            throw err;
        }

        const now = new Date();
        const { HipConsentArtefact, HipDataTransferJob } = getModels();
        const existing = await execOne(HipConsentArtefact, { hospitalId, consentId });

        let artefactDoc = existing;
        const patientAbhaAddress = String(
            (cd.patient && cd.patient.id) ||
            (existing && existing.patientAbhaAddress) ||
            'unknown@abdm'
        ).toLowerCase().trim();

        if (status === 'GRANTED') {
            if (existing && (existing.status === 'REVOKED' || existing.revokedAt)) {
                // Monotonic guard: an out-of-order GRANTED notification must never resurrect a REVOKED consent
                artefactDoc = existing;
            } else {
                const permission = cd.permission || {};
                const dateRange = permission.dateRange || {};
                const hiTypes = Array.isArray(cd.hiTypes) ? cd.hiTypes.map(String) : [];
                const careContexts = Array.isArray(cd.careContexts)
                    ? cd.careContexts.map((cc) => ({
                        patientReference: String(cc.patientReference || ''),
                        careContextReference: String(cc.careContextReference || ''),
                    }))
                    : [];

                const fields = {
                    hospitalId,
                    hipId: effectiveHipId,
                    consentId,
                    status: 'GRANTED',
                    patientAbhaAddress,
                    hiTypes,
                    careContexts,
                    permission: {
                        accessMode: permission.accessMode ? String(permission.accessMode) : null,
                        dateRange: {
                            from: toValidDateOrNull(dateRange.from),
                            to: toValidDateOrNull(dateRange.to),
                        },
                        dataEraseAt: toValidDateOrNull(permission.dataEraseAt),
                        frequency: permission.frequency || {},
                    },
                    purpose: {
                        text: cd.purpose && cd.purpose.text ? String(cd.purpose.text) : null,
                        code: cd.purpose && cd.purpose.code ? String(cd.purpose.code) : null,
                        refUri: cd.purpose && cd.purpose.refUri ? String(cd.purpose.refUri) : null,
                    },
                    hiu: {
                        id: cd.hiu && cd.hiu.id ? String(cd.hiu.id) : null,
                        name: cd.hiu && cd.hiu.name ? String(cd.hiu.name) : null,
                    },
                    hip: {
                        id: cd.hip && cd.hip.id ? String(cd.hip.id) : effectiveHipId,
                        name: cd.hip && cd.hip.name ? String(cd.hip.name) : null,
                    },
                    consentManager: {
                        id: cd.consentManager && cd.consentManager.id ? String(cd.consentManager.id) : null,
                    },
                    notifyRequestId: requestId || null,
                    grantedAt: (existing && existing.grantedAt) || toValidDateOrNull(cd.createdAt) || now,
                    rawArtefact: cd,
                };

                artefactDoc = await HipConsentArtefact.findOneAndUpdate(
                    { hospitalId, consentId },
                    { $set: fields },
                    { upsert: true, new: true }
                );
            }
        } else if (status === 'REVOKED') {
            const update = {
                hospitalId,
                hipId: effectiveHipId,
                consentId,
                status: 'REVOKED',
                patientAbhaAddress,
                notifyRequestId: requestId || null,
                revokedAt: now,
            };
            artefactDoc = await HipConsentArtefact.findOneAndUpdate(
                { hospitalId, consentId },
                { $set: update },
                { upsert: true, new: true }
            );
            if (HipDataTransferJob && typeof HipDataTransferJob.updateMany === 'function') {
                await HipDataTransferJob.updateMany(
                    { hospitalId, consentId, status: { $in: ['QUEUED', 'FETCHING', 'ENCRYPTING', 'PUSHING'] } },
                    { $set: { status: 'REJECTED', error: { code: 'ABDM-1062', message: 'Consent revoked during transfer' } } }
                ).catch(() => {});
            }
        } else {
            if (existing && (existing.status === 'REVOKED' || existing.revokedAt)) {
                artefactDoc = existing;
            } else {
                const update = {
                    hospitalId,
                    hipId: effectiveHipId,
                    consentId,
                    status: 'EXPIRED',
                    patientAbhaAddress,
                    notifyRequestId: requestId || null,
                    expiredAt: now,
                };
                artefactDoc = await HipConsentArtefact.findOneAndUpdate(
                    { hospitalId, consentId },
                    { $set: update },
                    { upsert: true, new: true }
                );
            }
            if (HipDataTransferJob && typeof HipDataTransferJob.updateMany === 'function') {
                await HipDataTransferJob.updateMany(
                    { hospitalId, consentId, status: { $in: ['QUEUED', 'FETCHING', 'ENCRYPTING', 'PUSHING'] } },
                    { $set: { status: 'REJECTED', error: { code: 'ABDM-1063', message: 'Consent expired during transfer' } } }
                ).catch(() => {});
            }
        }

        await gateway.sendOnConsentNotify({
            hipId: effectiveHipId,
            body: {
                acknowledgement: { status: 'OK', consentId },
                response: { requestId },
            },
        });

        const ackTime = new Date();
        if (artefactDoc && typeof artefactDoc.save === 'function') {
            artefactDoc.acknowledgedAt = ackTime;
            await artefactDoc.save();
        } else {
            await HipConsentArtefact.findOneAndUpdate(
                { hospitalId, consentId },
                { $set: { acknowledgedAt: ackTime } },
                { new: true }
            );
        }

        return {
            handled: true,
            consentId,
            status,
            acknowledgedAt: ackTime,
        };
    }

    /**
     * Validates a consent artefact against official ABDM HIE-CM v3 rules:
     * - Must exist & be GRANTED
     * - Must not be past permission.dataEraseAt (auto-marks EXPIRED if past)
     * - Must have valid requestedDateRange within permitted consent window (REFUSE, NEVER TRIM)
     * - Must have valid Curve25519 ECDH keyMaterial + 32-byte nonce + non-expired key expiry
     */
    async function validateConsentForDataRequest({
        hospitalId,
        consentId,
        requestedDateRange,
        keyMaterial,
        now = new Date(),
    } = {}) {
        const nowDate = now instanceof Date ? now : new Date(now);
        const nowMs = nowDate.getTime();

        const { HipConsentArtefact } = getModels();
        const artefact = hospitalId && consentId
            ? await execOne(HipConsentArtefact, { hospitalId, consentId: String(consentId).trim() })
            : null;

        if (!artefact || artefact.status !== 'GRANTED') {
            return {
                valid: false,
                code: 'ABDM-1062',
                message: 'Consent not granted, revoked, or expired',
            };
        }

        const dataEraseAt = toValidDateOrNull(artefact.permission && artefact.permission.dataEraseAt);
        if (dataEraseAt && nowMs > dataEraseAt.getTime()) {
            artefact.status = 'EXPIRED';
            artefact.expiredAt = nowDate;
            if (typeof artefact.save === 'function') {
                await artefact.save();
            } else {
                await HipConsentArtefact.findOneAndUpdate(
                    { hospitalId, consentId: artefact.consentId },
                    { $set: { status: 'EXPIRED', expiredAt: nowDate } }
                );
            }
            return {
                valid: false,
                code: 'ABDM-1062',
                message: 'Consent artefact has expired',
            };
        }

        const reqFrom = toValidDateOrNull(requestedDateRange && requestedDateRange.from);
        const reqTo = toValidDateOrNull(requestedDateRange && requestedDateRange.to);
        if (!reqFrom || !reqTo || reqFrom.getTime() > reqTo.getTime()) {
            return {
                valid: false,
                code: 'ABDM-1063',
                message: 'Invalid date range',
            };
        }

        const consentFrom = toValidDateOrNull(artefact.permission && artefact.permission.dateRange && artefact.permission.dateRange.from);
        const consentTo = toValidDateOrNull(artefact.permission && artefact.permission.dateRange && artefact.permission.dateRange.to);

        // CRITICAL ABDM RULE: Refuse requests exceeding consent dateRange — NEVER trim silently
        if ((consentFrom && reqFrom.getTime() < consentFrom.getTime()) ||
            (consentTo && reqTo.getTime() > consentTo.getTime())) {
            return {
                valid: false,
                code: 'ABDM-1063',
                message: 'Requested date range exceeds permitted consent window',
            };
        }

        // Validate keyMaterial contract + curve + nonce + expiry
        if (!keyMaterial || typeof keyMaterial !== 'object') {
            return {
                valid: false,
                code: 'ABDM-1112',
                message: 'Invalid or unsupported encryption key material',
            };
        }

        const cryptoAlgNorm = String(keyMaterial.cryptoAlg || '').trim().toUpperCase();
        const curveNorm = typeof cryptoService.normalizeCurveName === 'function'
            ? cryptoService.normalizeCurveName(keyMaterial.curve)
            : (['curve25519', 'x25519'].includes(String(keyMaterial.curve || '').trim().toLowerCase())
                ? String(keyMaterial.curve).trim()
                : null);

        if (cryptoAlgNorm !== 'ECDH' || !curveNorm) {
            return {
                valid: false,
                code: 'ABDM-1112',
                message: 'Invalid or unsupported encryption key material',
            };
        }

        const dhPub = keyMaterial.dhPublicKey;
        if (!dhPub || typeof dhPub !== 'object' || !dhPub.keyValue || typeof dhPub.keyValue !== 'string') {
            return {
                valid: false,
                code: 'ABDM-1112',
                message: 'Invalid or unsupported encryption key material',
            };
        }

        if (dhPub.expiry) {
            const keyExp = toValidDateOrNull(dhPub.expiry);
            if (!keyExp || nowMs > keyExp.getTime()) {
                return {
                    valid: false,
                    code: 'ABDM-1112',
                    message: 'Invalid or unsupported encryption key material',
                };
            }
        }

        const nonceRaw = keyMaterial.nonce;
        const nonceBuf = typeof nonceRaw === 'string' && nonceRaw.trim()
            ? Buffer.from(nonceRaw.trim(), 'base64')
            : null;
        if (!nonceBuf || nonceBuf.length !== 32) {
            return {
                valid: false,
                code: 'ABDM-1112',
                message: 'Invalid or unsupported encryption key material',
            };
        }

        try {
            if (typeof cryptoService.parsePeerEcdhPublicKey === 'function') {
                cryptoService.parsePeerEcdhPublicKey(dhPub.keyValue, { curve: keyMaterial.curve });
            } else {
                cryptoService.decodePublicKey(dhPub.keyValue);
            }
        } catch (_) {
            return {
                valid: false,
                code: 'ABDM-1112',
                message: 'Invalid or unsupported encryption key material',
            };
        }

        return {
            valid: true,
            artefact,
        };
    }

    return {
        handleConsentNotify,
        validateConsentForDataRequest,
    };
}

const defaultService = createHipConsentService();

module.exports = {
    createHipConsentService,
    ...defaultService,
};
