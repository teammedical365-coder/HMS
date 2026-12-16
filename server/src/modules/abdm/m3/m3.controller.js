'use strict';
/**
 * m3.controller.js — Express controllers and clinical RBAC guards for ABDM M3 (HIU) Phase M3-C & M3-D.
 *
 * Scope:
 * - Readiness & tenant-scoped inspection (GET /readiness, /consents, /consents/:id, /health-info/requests, /health-info/requests/:id, /audit-events).
 * - M3-D Consent & Health Information Orchestration (POST /consents, /consents/:id/sync, /artefacts/:consentId/fetch, /health-info/request).
 * - Fail-closed receipt preparation & M3-E crypto boundary enforcement (503 M3E_CRYPTO_BLOCKED / M3E_RECEIPT_NOT_AUTHORIZED).
 * - Public peer HIP -> HIU encrypted data-push intake (POST /data-push) without decryption/M3-E crypto.
 * - Zero trust of client-supplied hospitalId for hospital/clinic users.
 */
const mongoose = require('mongoose');
const Hospital = require('../../../models/hospital.model');
const User = require('../../../models/user.model');
const ClinicPatient = require('../../../models/clinicPatient.model');
const PatientAuth = require('../../../models/patientAuth.model');
const AbdmM3ConsentRequest = require('../../../models/abdmM3ConsentRequest.model');
const AbdmM3ConsentArtefact = require('../../../models/abdmM3ConsentArtefact.model');
const AbdmM3HealthInfoRequest = require('../../../models/abdmM3HealthInfoRequest.model');
const AbdmM3RetrievedRecord = require('../../../models/abdmM3RetrievedRecord.model');
const AbdmM3AuditEvent = require('../../../models/abdmM3AuditEvent.model');
const m3Config = require('./m3.config');
const m3Validation = require('./m3.validation');
const m3Callbacks = require('./m3.callback.service');
const m3Consent = require('./m3.consent.service');
const m3DataFlow = require('./m3.dataflow.service');

async function verifyPatientSelfOwnership(req, targetPatientId) {
    if (!targetPatientId || !req.user || !req.user.hospitalId) return false;
    const authUserId = req.user._id || req.user.id || req.user.userId;
    if (!authUserId) return false;
    if (String(authUserId) === String(targetPatientId)) return true;

    const patientAuth = await PatientAuth.findOne({
        _id: authUserId,
        hospitalId: req.user.hospitalId,
        status: 'Active',
    }).select('linkedPatientProfileId').lean();

    return Boolean(
        patientAuth &&
        patientAuth.linkedPatientProfileId &&
        String(patientAuth.linkedPatientProfileId) === String(targetPatientId)
    );
}

/**
 * Authorize M3 endpoints using strict explicit normalized RBAC and server-derived hospitalId.
 */
function authorizeM3(action = 'VIEW_SUMMARY') {
    return async (req, res, next) => {
        try {
            if (!req.user) {
                return res.status(401).json({ success: false, message: 'Authentication required' });
            }

            const queryOrBodyPatientId =
                (req.params && req.params.patientId) ||
                (req.query && req.query.patientId) ||
                (req.body && req.body.patientId) ||
                null;
            if (queryOrBodyPatientId && !mongoose.Types.ObjectId.isValid(String(queryOrBodyPatientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }

            const isAdminPlatform = m3Validation.isPlatformAdmin(req.user);
            let targetHospitalId = null;
            if (isAdminPlatform) {
                const candidate =
                    (req.headers && req.headers['x-hospital-id']) ||
                    (req.query && req.query.hospitalId) ||
                    (req.body && req.body.hospitalId) ||
                    null;
                if (!candidate || !mongoose.Types.ObjectId.isValid(String(candidate).trim())) {
                    return res.status(400).json({ success: false, message: 'Valid hospitalId is required for platform admin M3 HIU access' });
                }
                targetHospitalId = String(candidate).trim();
            } else {
                const ownHospitalId = m3Validation.extractTenantHospitalId(req.user.hospitalId);
                if (ownHospitalId) targetHospitalId = ownHospitalId;
            }

            let hasPatientLevelAccess = true;
            const roleCompact = m3Validation.resolveNormalizedRole(req.user).replace(/[\s_&-]+/g, '');
            if (roleCompact === 'patient') {
                hasPatientLevelAccess = queryOrBodyPatientId
                    ? await verifyPatientSelfOwnership(req, queryOrBodyPatientId)
                    : false;
            }

            const decision = m3Validation.evaluateM3Access(req.user, {
                action,
                targetHospitalId,
                hasPatientLevelAccess,
            });
            if (!decision.allowed) {
                if (targetHospitalId && mongoose.Types.ObjectId.isValid(targetHospitalId)) {
                    AbdmM3AuditEvent.recordEvent({
                        hospitalId: targetHospitalId,
                        actorUserId: req.user._id || req.user.id || null,
                        actorRole: decision.role || m3Validation.resolveNormalizedRole(req.user),
                        patientId: queryOrBodyPatientId || null,
                        action: `RBAC_${String(action).toUpperCase()}_DENIED`,
                        outcome: 'DENIED',
                        reason: decision.reason || 'Access denied',
                    }).catch(() => {});
                }
                return res.status(decision.code || 403).json({
                    success: false,
                    message: decision.reason || 'Access denied for ABDM M3 operation',
                });
            }

            req.effectiveHospitalId = targetHospitalId;
            req.m3Access = decision;
            req.m3PatientIdFilter = queryOrBodyPatientId ? String(queryOrBodyPatientId) : null;
            return next();
        } catch (err) {
            return res.status(500).json({ success: false, message: 'M3 authorization check failed' });
        }
    };
}

function buildFacilitySummary(hospital) {
    if (!hospital) return null;
    const bridgeSvc = require('../abdm.bridge.service');
    const regStatus = typeof bridgeSvc.resolveEffectiveRegistrationStatus === 'function'
        ? bridgeSvc.resolveEffectiveRegistrationStatus(hospital.abdm)
        : (hospital.abdm?.registrationStatus || (hospital.abdm?.hipId && hospital.abdm?.enabled ? 'REGISTERED' : 'NOT_REGISTERED'));
    return {
        hospitalId: String(hospital._id),
        name: hospital.name,
        facilityType: hospital.clinicType === 'clinic' ? 'clinic' : 'hospital',
        clinicType: hospital.clinicType || 'hospital',
        facilityCode: hospital.hospitalCode || hospital.clinicCode || null,
        isActive: hospital.isActive !== false,
        abdmEnabled: Boolean(hospital.abdm && hospital.abdm.enabled),
        hipId: (hospital.abdm && hospital.abdm.hipId) || null,
        hiuId: (hospital.abdm && hospital.abdm.hiuId) || null,
        registrationStatus: regStatus,
        environment: (hospital.abdm && hospital.abdm.environment) || 'sandbox',
        lastRegistrationError: (hospital.abdm && hospital.abdm.lastRegistrationError) || null,
    };
}

async function getStatus(req, res) {
    try {
        if (!req.user) {
            return res.status(401).json({ success: false, message: 'Authentication required' });
        }
        if (req.user.isDemoAccount && !req.user.isPacificDemo) {
            return res.status(403).json({ success: false, message: 'Demo accounts are denied M3 HIU access' });
        }

        const isAdminPlatform = m3Validation.isPlatformAdmin(req.user);
        let targetHospitalId = null;

        if (isAdminPlatform) {
            const candidate =
                (req.headers && req.headers['x-hospital-id']) ||
                (req.query && req.query.hospitalId) ||
                null;
            if (candidate !== null && String(candidate).trim() !== '') {
                const trimmed = String(candidate).trim();
                if (!mongoose.Types.ObjectId.isValid(trimmed)) {
                    return res.status(400).json({ success: false, message: 'Valid hospitalId is required for platform admin M3 HIU status' });
                }
                targetHospitalId = trimmed;
            }
        } else {
            const queryOrBodyPatientId =
                (req.query && req.query.patientId) ||
                (req.body && req.body.patientId) ||
                null;
            if (queryOrBodyPatientId && !mongoose.Types.ObjectId.isValid(String(queryOrBodyPatientId))) {
                return res.status(400).json({ success: false, message: 'Valid patientId is required' });
            }
            targetHospitalId = m3Validation.extractTenantHospitalId(req.user.hospitalId) || null;
            let hasPatientLevelAccess = true;
            const roleCompact = m3Validation.resolveNormalizedRole(req.user).replace(/[\s_&-]+/g, '');
            if (roleCompact === 'patient') {
                hasPatientLevelAccess = queryOrBodyPatientId
                    ? await verifyPatientSelfOwnership(req, queryOrBodyPatientId)
                    : false;
            }
            const decision = m3Validation.evaluateM3Access(req.user, {
                action: 'VIEW_SUMMARY',
                targetHospitalId,
                hasPatientLevelAccess,
            });
            if (!decision.allowed) {
                return res.status(decision.code || 403).json({
                    success: false,
                    message: decision.reason || 'Access denied for ABDM M3 status',
                });
            }
        }

        let hospital = null;
        if (targetHospitalId && mongoose.connection && mongoose.connection.readyState === 1) {
            hospital = await Hospital.findById(targetHospitalId)
                .select('_id name clinicType hospitalCode clinicCode isActive abdm')
                .lean();
            if (!hospital) {
                return res.status(404).json({ success: false, message: 'Selected facility not found' });
            }
        }

        const report = m3Config.getM3ReadinessReport({ hospital });
        return res.json({
            success: true,
            data: {
                enabled: report.enabled,
                runtimeActive: report.runtimeActive,
                env: report.env,
                xCmId: report.xCmId,
                hiuIdConfigured: report.hiuIdConfigured,
                hiuIdSource: report.hiuIdSource,
                fideliusInteropVerified: report.fideliusInteropVerified,
                dataPushUrlConfigured: report.dataPushUrlConfigured,
                dataPushUrlValid: report.dataPushUrlValid,
                dataPushAuthConfigured: report.dataPushAuthConfigured,
                outboundGuardBlocked: report.outboundGuardBlocked,
                outboundGuardMode: report.outboundGuardMode,
                readyForLiveHiuTraffic: report.readyForLiveHiuTraffic,
                prerequisiteChecks: report.prerequisiteChecks,
                remediation: report.remediation,
                blockers: report.blockers,
                pendingExternal: report.pendingExternal,
                facility: buildFacilitySummary(hospital),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to inspect M3 HIU status' });
    }
}

async function getReadiness(req, res) {
    try {
        const hospital = (req.effectiveHospitalId && mongoose.connection && mongoose.connection.readyState === 1)
            ? await Hospital.findById(req.effectiveHospitalId).select('_id name clinicType hospitalCode clinicCode isActive abdm').lean()
            : null;
        if (req.effectiveHospitalId && mongoose.connection && mongoose.connection.readyState === 1 && !hospital) {
            return res.status(404).json({ success: false, message: 'Selected facility not found' });
        }
        return res.json({
            success: true,
            data: {
                ...m3Config.getM3ReadinessReport({ hospital }),
                facility: buildFacilitySummary(hospital),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to inspect M3 HIU readiness' });
    }
}

function sendM3ServiceError(res, err, fallbackMessage) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    const body = {
        success: false,
        code: (err && err.code) || 'M3_ORCHESTRATION_ERROR',
        message: status === 500 ? fallbackMessage : (err && err.message) || fallbackMessage,
    };
    if (err && err.details && status !== 500) {
        body.details = err.details;
    }
    return res.status(status).json(body);
}

function hasLiveOrMockedModelMethod(Model, methodName) {
    if (!Model || typeof Model[methodName] !== 'function') return false;
    if (mongoose.connection && mongoose.connection.readyState === 1) return true;
    return Model[methodName] !== mongoose.Model[methodName];
}

function parsePaginationParams(query = {}, defaultLimit = 25) {
    const page = Math.max(1, parseInt(query && query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query && query.limit, 10) || defaultLimit));
    return { page, limit, skip: (page - 1) * limit };
}

async function runPaginatedQuery(Model, filter, sortSpec, { page, limit, skip }, { lean = false } = {}) {
    let q = Model.find(filter);
    if (q && typeof q.sort === 'function') q = q.sort(sortSpec);
    if (q && typeof q.skip === 'function') q = q.skip(skip);
    if (q && typeof q.limit === 'function') q = q.limit(limit);
    if (lean && q && typeof q.lean === 'function') q = q.lean();
    const [docs, count] = await Promise.all([
        q,
        hasLiveOrMockedModelMethod(Model, 'countDocuments')
            ? Model.countDocuments(filter)
            : Promise.resolve(null),
    ]);
    const list = Array.isArray(docs) ? docs : [];
    const total = Number.isFinite(count) ? count : list.length;
    const hasMore = Number.isFinite(count) ? (skip + list.length < count) : false;
    return {
        docs: list,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasMore,
    };
}

function escapeRegex(raw) {
    return String(raw || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskPhoneLast4(rawPhone) {
    const digits = String(rawPhone || '').replace(/\D/g, '');
    if (!digits) return null;
    const last4 = digits.slice(-4);
    return `${'*'.repeat(Math.max(4, Math.min(8, digits.length - 4)))}${last4}`;
}

function parseIsoDateBoundary(raw, { endOfDay = false } = {}) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
        const d = new Date(`${trimmed}${suffix}`);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d;
}

function resolveDateWindow(query = {}) {
    const rawRange = String((query && query.range) || 'overall').trim().toLowerCase();
    const now = new Date();
    let from = null;
    let to = null;

    if (rawRange === 'today') {
        from = new Date(now);
        from.setHours(0, 0, 0, 0);
        to = new Date(now);
        to.setHours(23, 59, 59, 999);
    } else if (rawRange === 'week') {
        from = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
        from.setHours(0, 0, 0, 0);
        to = now;
    } else if (rawRange === 'month') {
        from = new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000);
        from.setHours(0, 0, 0, 0);
        to = now;
    } else if (rawRange === 'custom') {
        from = parseIsoDateBoundary(query.from, { endOfDay: false });
        to = parseIsoDateBoundary(query.to, { endOfDay: true });
        if ((query.from && !from) || (query.to && !to)) {
            return { error: 'Invalid custom date range format (expected YYYY-MM-DD or ISO timestamp)' };
        }
        if (from && to && from > to) {
            return { error: 'Custom start date cannot be after end date' };
        }
    } else if (query.from || query.to) {
        from = parseIsoDateBoundary(query.from, { endOfDay: false });
        to = parseIsoDateBoundary(query.to, { endOfDay: true });
    }

    return { range: rawRange || 'overall', from, to };
}

async function safeFindList(Model, filter, sortSpec = { createdAt: -1 }, limitVal = 1500) {
    if (!hasLiveOrMockedModelMethod(Model, 'find')) return [];
    try {
        let q = Model.find(filter);
        if (q && typeof q.sort === 'function') q = q.sort(sortSpec);
        if (limitVal && q && typeof q.limit === 'function') q = q.limit(limitVal);
        if (q && typeof q.lean === 'function') q = q.lean();
        const rows = await q;
        return Array.isArray(rows) ? rows : [];
    } catch (_) {
        return [];
    }
}

async function resolveTenantPatientSummaryMap(hospitalId, docs = []) {
    const summaryMap = new Map();
    if (!hospitalId || !Array.isArray(docs) || docs.length === 0) return summaryMap;

    const userIds = new Set();
    const clinicPatientIds = new Set();
    for (const d of docs) {
        if (!d || !d.patientId) continue;
        const pidStr = String(d.patientId);
        if (!mongoose.Types.ObjectId.isValid(pidStr)) continue;
        if (d.patientModel === 'ClinicPatient') clinicPatientIds.add(pidStr);
        else userIds.add(pidStr);
    }

    if (userIds.size > 0 && hasLiveOrMockedModelMethod(User, 'find')) {
        try {
            let q = User.find({
                _id: { $in: Array.from(userIds) },
                hospitalId,
            });
            if (q && typeof q.select === 'function') q = q.select('_id name patientId uhid gender age');
            if (q && typeof q.lean === 'function') q = q.lean();
            const users = await q;
            for (const u of (Array.isArray(users) ? users : [])) {
                summaryMap.set(String(u._id), {
                    name: u.name || 'Patient',
                    mrn: u.uhid || u.patientId || null,
                    patientModel: 'User',
                    gender: u.gender || null,
                    age: Number.isFinite(u.age) ? u.age : null,
                });
            }
        } catch (_) {
            // Non-blocking fallback when User model is unmocked in isolated unit tests
        }
    }

    if (clinicPatientIds.size > 0 && hasLiveOrMockedModelMethod(ClinicPatient, 'find')) {
        try {
            let q = ClinicPatient.find({
                _id: { $in: Array.from(clinicPatientIds) },
                clinicId: hospitalId,
            });
            if (q && typeof q.select === 'function') q = q.select('_id name patientUid gender age');
            if (q && typeof q.lean === 'function') q = q.lean();
            const clinicPatients = await q;
            for (const cp of (Array.isArray(clinicPatients) ? clinicPatients : [])) {
                summaryMap.set(String(cp._id), {
                    name: cp.name || 'Patient',
                    mrn: cp.patientUid || null,
                    patientModel: 'ClinicPatient',
                    gender: cp.gender || null,
                    age: Number.isFinite(cp.age) ? cp.age : null,
                });
            }
        } catch (_) {
            // Non-blocking fallback when ClinicPatient model is unmocked
        }
    }

    return summaryMap;
}

function attachPatientSummaryToItem(item, summaryMap) {
    if (!item || typeof item !== 'object') return item;
    if (item.patientSummary || !item.patientId) return item;
    const summary = summaryMap.get(String(item.patientId));
    return summary ? { ...item, patientSummary: summary } : item;
}

function buildDateFilter(from, to) {
    if (!from && !to) return null;
    const cond = {};
    if (from) cond.$gte = from;
    if (to) cond.$lte = to;
    return cond;
}

async function getM3Overview(req, res) {
    try {
        const win = resolveDateWindow(req.query || {});
        if (win.error) {
            return res.status(400).json({ success: false, code: 'INVALID_DATE_RANGE', message: win.error });
        }
        const hospitalId = req.effectiveHospitalId;
        await m3Consent.reconcileExpiredConsents({
            hospitalId,
            now: new Date(),
        }).catch(() => null);
        const baseFilter = { hospitalId };
        if (req.m3PatientIdFilter) baseFilter.patientId = req.m3PatientIdFilter;
        const createdRange = buildDateFilter(win.from, win.to);

        const reqFilter = createdRange ? { ...baseFilter, createdAt: createdRange } : { ...baseFilter };
        const artFilter = { ...baseFilter };
        const hiFilter = createdRange ? { ...baseFilter, createdAt: createdRange } : { ...baseFilter };
        const recFilter = createdRange ? { ...baseFilter, createdAt: createdRange } : { ...baseFilter };

        const [consentReqs, artefacts, hiReqs, retrievedRecs] = await Promise.all([
            safeFindList(AbdmM3ConsentRequest, reqFilter, { createdAt: -1 }, 1500),
            safeFindList(AbdmM3ConsentArtefact, artFilter, { createdAt: -1 }, 1500),
            safeFindList(AbdmM3HealthInfoRequest, hiFilter, { createdAt: -1 }, 1500),
            safeFindList(AbdmM3RetrievedRecord, recFilter, { createdAt: -1 }, 1500),
        ]);

        const now = new Date();
        const artMap = new Map();
        for (const a of artefacts) {
            if (a && a.consentId) artMap.set(String(a.consentId), a);
        }

        const isArtefactUsable = (a) => Boolean(
            a &&
            a.status === 'GRANTED' &&
            !a.revokedAt &&
            (!a.permission || !a.permission.dataEraseAt || new Date(a.permission.dataEraseAt) > now)
        );

        let activeConsents = 0;
        let pendingConsents = 0;
        let revokedOrExpiredConsents = 0;
        const consentStatusMap = new Map();

        for (const c of consentReqs) {
            const st = String((c && c.status) || 'UNKNOWN').toUpperCase();
            consentStatusMap.set(st, (consentStatusMap.get(st) || 0) + 1);
            if (st === 'GRANTED') {
                const art = (Array.isArray(c.artefactIds) && c.artefactIds[0]) ? artMap.get(String(c.artefactIds[0])) : null;
                if (art ? isArtefactUsable(art) : (!c.permission?.dataEraseAt || new Date(c.permission.dataEraseAt) > now)) {
                    activeConsents += 1;
                } else {
                    revokedOrExpiredConsents += 1;
                }
            } else if (st === 'INITIATED' || st === 'REQUESTED') {
                pendingConsents += 1;
            } else if (['REVOKED', 'EXPIRED', 'DENIED', 'FAILED'].includes(st)) {
                revokedOrExpiredConsents += 1;
            }
        }

        const exchangeStatusMap = new Map();
        let failedOrIncompleteTransfers = 0;
        let retryableReceipts = 0;
        for (const h of hiReqs) {
            const st = String((h && h.status) || 'INITIATED').toUpperCase();
            const rs = String((h && h.receiptStatus) || 'NOT_SENT').toUpperCase();
            exchangeStatusMap.set(st, (exchangeStatusMap.get(st) || 0) + 1);
            if (['FAILED', 'EXPIRED', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED'].includes(st) || rs === 'PERMANENT_FAILED') {
                failedOrIncompleteTransfers += 1;
            }
            if (rs === 'PENDING_RETRY' || (['RECEIVED', 'PARTIAL_RECEIVED'].includes(st) && !h.receiptSentAt && rs === 'NOT_SENT')) {
                retryableReceipts += 1;
            }
        }

        let accessibleRecords = 0;
        let redactedRecords = 0;
        for (const r of retrievedRecs) {
            const art = r && r.consentId ? artMap.get(String(r.consentId)) : null;
            const expired = Boolean(r.purgedAt || !r.dataEraseAt || new Date(r.dataEraseAt) <= now);
            const consentOk = art ? isArtefactUsable(art) : false;
            if (!expired && consentOk) accessibleRecords += 1;
            else redactedRecords += 1;
        }

        // Daily timeline buckets (real timestamps only)
        const bucketMap = new Map();
        const addBucket = (dt, field) => {
            if (!dt) return;
            const d = new Date(dt);
            if (Number.isNaN(d.getTime())) return;
            const key = d.toISOString().slice(0, 10);
            if (!bucketMap.has(key)) {
                bucketMap.set(key, { date: key, consents: 0, requests: 0, records: 0, failures: 0 });
            }
            bucketMap.get(key)[field] += 1;
        };
        for (const c of consentReqs) addBucket(c.createdAt, 'consents');
        for (const h of hiReqs) {
            addBucket(h.createdAt, 'requests');
            if (['FAILED', 'EXPIRED'].includes(String(h.status || '').toUpperCase())) addBucket(h.updatedAt || h.createdAt, 'failures');
        }
        for (const r of retrievedRecs) addBucket(r.createdAt || r.clinicalDate, 'records');

        const timeline = Array.from(bucketMap.values())
            .sort((a, b) => a.date.localeCompare(b.date))
            .slice(-30);

        const patientMap = await resolveTenantPatientSummaryMap(hospitalId, [
            ...consentReqs.slice(0, 15),
            ...hiReqs.slice(0, 15),
            ...retrievedRecs.slice(0, 10),
        ]);

        const recentActivity = [
            ...consentReqs.slice(0, 6).map((c) => ({
                kind: 'CONSENT',
                id: String(c._id || c.requestId || ''),
                referenceId: c.consentRequestId || c.requestId || null,
                status: c.status,
                label: `Consent (${(c.purpose && c.purpose.code) || 'CAREMGT'}) — ${Array.isArray(c.hiTypes) ? c.hiTypes.slice(0, 2).join(', ') : ''}`,
                patientSummary: patientMap.get(String(c.patientId || '')) || null,
                abhaMasked: c.patientAbhaAddress ? m3Consent.maskAbhaAddress(c.patientAbhaAddress) : null,
                occurredAt: c.updatedAt || c.createdAt || null,
            })),
            ...hiReqs.slice(0, 6).map((h) => ({
                kind: 'EXCHANGE',
                id: String(h._id || h.requestId || ''),
                referenceId: h.transactionId || h.requestId || null,
                status: h.status,
                label: `HI Request — ${(h.requestedHiTypes || []).slice(0, 2).join(', ') || h.consentId}`,
                patientSummary: patientMap.get(String(h.patientId || '')) || null,
                abhaMasked: null,
                occurredAt: h.updatedAt || h.createdAt || null,
            })),
        ]
            .sort((a, b) => new Date(b.occurredAt || 0).getTime() - new Date(a.occurredAt || 0).getTime())
            .slice(0, 10);

        return res.json({
            success: true,
            data: {
                range: win.range,
                dateWindow: {
                    from: win.from ? win.from.toISOString() : null,
                    to: win.to ? win.to.toISOString() : null,
                },
                metrics: {
                    totalConsents: consentReqs.length,
                    activeConsents,
                    pendingConsents,
                    revokedOrExpiredConsents,
                    healthInfoRequests: hiReqs.length,
                    receivedRecords: retrievedRecs.length,
                    accessibleRecords,
                    redactedRecords,
                    failedOrIncompleteTransfers,
                    retryableReceipts,
                },
                trends: {
                    consentStatuses: Array.from(consentStatusMap.entries()).map(([status, count]) => ({ status, count })),
                    exchangeStatuses: Array.from(exchangeStatusMap.entries()).map(([status, count]) => ({ status, count })),
                    timeline,
                },
                recentActivity,
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to compute M3 HIU overview statistics' });
    }
}

async function searchM3Patients(req, res) {
    try {
        const roleCompact = m3Validation.resolveNormalizedRole(req.user).replace(/[\s_&-]+/g, '');
        if (roleCompact === 'patient') {
            return res.status(403).json({
                success: false,
                code: 'PATIENT_SEARCH_FORBIDDEN',
                message: 'Patient portal accounts cannot search across facility patient directories',
            });
        }

        const hospitalId = req.effectiveHospitalId;
        const rawQuery = String((req.query && (req.query.q ?? req.query.search)) || '').trim().slice(0, 64);
        const modelFilter = String((req.query && req.query.patientModel) || 'ALL').trim();
        const abhaFilter = String((req.query && req.query.abhaFilter) || 'ALL').trim().toUpperCase();
        const page = Math.max(1, parseInt(req.query && req.query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query && req.query.limit, 10) || 12));

        const searchRx = rawQuery ? new RegExp(escapeRegex(rawQuery), 'i') : null;
        const abhaMatchClause = abhaFilter === 'LINKED'
            ? { 'abdm.abhaAddress': { $type: 'string', $ne: '' } }
            : abhaFilter === 'UNLINKED'
                ? { $or: [{ 'abdm.abhaAddress': null }, { 'abdm.abhaAddress': '' }, { 'abdm.abhaAddress': { $exists: false } }] }
                : null;

        const includeUsers = modelFilter === 'ALL' || modelFilter === 'User';
        const includeClinic = modelFilter === 'ALL' || modelFilter === 'ClinicPatient';

        const userFilter = {
            hospitalId,
            role: 'patient',
            isActive: { $ne: false },
        };
        if (abhaMatchClause) Object.assign(userFilter, abhaMatchClause);
        if (searchRx) {
            const orConds = [
                { name: searchRx },
                { patientId: searchRx },
                { uhid: searchRx },
                { phone: searchRx },
                { 'abdm.abhaAddress': searchRx },
            ];
            if (userFilter.$or) {
                userFilter.$and = [{ $or: userFilter.$or }, { $or: orConds }];
                delete userFilter.$or;
            } else {
                userFilter.$or = orConds;
            }
        }

        const clinicFilter = {
            clinicId: hospitalId,
        };
        if (abhaMatchClause) Object.assign(clinicFilter, abhaMatchClause);
        if (searchRx) {
            const orConds = [
                { name: searchRx },
                { patientUid: searchRx },
                { phone: searchRx },
                { 'abdm.abhaAddress': searchRx },
            ];
            if (clinicFilter.$or) {
                clinicFilter.$and = [{ $or: clinicFilter.$or }, { $or: orConds }];
                delete clinicFilter.$or;
            } else {
                clinicFilter.$or = orConds;
            }
        }

        const fetchSafeUsers = async () => {
            if (!includeUsers || !hasLiveOrMockedModelMethod(User, 'find')) return [];
            try {
                let q = User.find(userFilter);
                if (q && typeof q.select === 'function') {
                    q = q.select('_id name phone patientId uhid age gender createdAt abdm.abhaAddress abdm.isVerified abdm.status');
                }
                if (q && typeof q.sort === 'function') q = q.sort({ createdAt: -1 });
                if (q && typeof q.limit === 'function') q = q.limit(120);
                if (q && typeof q.lean === 'function') q = q.lean();
                const rows = await q;
                return Array.isArray(rows) ? rows : [];
            } catch (_) {
                return [];
            }
        };

        const fetchSafeClinicPatients = async () => {
            if (!includeClinic || !hasLiveOrMockedModelMethod(ClinicPatient, 'find')) return [];
            try {
                let q = ClinicPatient.find(clinicFilter);
                if (q && typeof q.select === 'function') {
                    q = q.select('_id name phone patientUid age gender createdAt abdm.abhaAddress abdm.isVerified abdm.status');
                }
                if (q && typeof q.sort === 'function') q = q.sort({ createdAt: -1 });
                if (q && typeof q.limit === 'function') q = q.limit(120);
                if (q && typeof q.lean === 'function') q = q.lean();
                const rows = await q;
                return Array.isArray(rows) ? rows : [];
            } catch (_) {
                return [];
            }
        };

        const [users, clinicPatients] = await Promise.all([fetchSafeUsers(), fetchSafeClinicPatients()]);
        const combined = [
            ...users.map((u) => ({
                _id: String(u._id),
                patientModel: 'User',
                name: u.name || 'Patient',
                mrn: u.uhid || u.patientId || null,
                gender: u.gender || null,
                age: Number.isFinite(u.age) ? u.age : null,
                phoneMasked: maskPhoneLast4(u.phone),
                abhaVerified: Boolean(u.abdm && u.abdm.isVerified),
                abhaStatus: (u.abdm && u.abdm.status) || 'Not Linked',
                hasAbhaAddress: Boolean(u.abdm && u.abdm.abhaAddress),
                abhaAddressMasked: (u.abdm && u.abdm.abhaAddress) ? m3Consent.maskAbhaAddress(u.abdm.abhaAddress) : null,
                createdAt: u.createdAt || null,
            })),
            ...clinicPatients.map((cp) => ({
                _id: String(cp._id),
                patientModel: 'ClinicPatient',
                name: cp.name || 'Patient',
                mrn: cp.patientUid || null,
                gender: cp.gender || null,
                age: Number.isFinite(cp.age) ? cp.age : null,
                phoneMasked: maskPhoneLast4(cp.phone),
                abhaVerified: Boolean(cp.abdm && cp.abdm.isVerified),
                abhaStatus: (cp.abdm && cp.abdm.status) || 'Not Linked',
                hasAbhaAddress: Boolean(cp.abdm && cp.abdm.abhaAddress),
                abhaAddressMasked: (cp.abdm && cp.abdm.abhaAddress) ? m3Consent.maskAbhaAddress(cp.abdm.abhaAddress) : null,
                createdAt: cp.createdAt || null,
            })),
        ].sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

        const total = combined.length;
        const skip = (page - 1) * limit;
        const pagePatients = combined.slice(skip, skip + limit);
        const pageIds = pagePatients.map((p) => p._id);

        const [reqs, arts, hiReqs, recs] = pageIds.length > 0
            ? await Promise.all([
                safeFindList(AbdmM3ConsentRequest, { hospitalId, patientId: { $in: pageIds } }, { createdAt: -1 }, 500),
                safeFindList(AbdmM3ConsentArtefact, { hospitalId, patientId: { $in: pageIds } }, { createdAt: -1 }, 500),
                safeFindList(AbdmM3HealthInfoRequest, { hospitalId, patientId: { $in: pageIds } }, { createdAt: -1 }, 500),
                safeFindList(AbdmM3RetrievedRecord, { hospitalId, patientId: { $in: pageIds }, purgedAt: null }, { createdAt: -1 }, 500),
            ])
            : [[], [], [], []];

        const now = new Date();
        const enriched = pagePatients.map((p) => {
            const pReqs = reqs.filter((r) => String(r.patientId) === p._id);
            const pArts = arts.filter((a) => String(a.patientId) === p._id);
            const grantedArts = pArts.filter((a) => (
                a.status === 'GRANTED' &&
                !a.revokedAt &&
                (!a.permission || !a.permission.dataEraseAt || new Date(a.permission.dataEraseAt) > now)
            ));
            const pHi = hiReqs.filter((h) => String(h.patientId) === p._id);
            const pRecs = recs.filter((rec) => String(rec.patientId) === p._id);
            const linkedCareContextCount = grantedArts.reduce(
                (acc, a) => acc + (Array.isArray(a.careContexts) ? a.careContexts.length : 0),
                0
            );
            return {
                ...p,
                m3Summary: {
                    consentRequestCount: pReqs.length,
                    grantedConsentCount: grantedArts.length,
                    latestConsentStatus: pReqs[0] ? pReqs[0].status : null,
                    linkedCareContextCount,
                    hiRequestCount: pHi.length,
                    retrievedRecordCount: pRecs.length,
                },
            };
        });

        return res.json({
            success: true,
            data: {
                patients: enriched,
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages: Math.max(1, Math.ceil(total / limit)),
                    hasMore: skip + enriched.length < total,
                },
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to search tenant M3 patients' });
    }
}

async function listConsentRequests(req, res) {
    try {
        const filter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) filter.patientId = req.m3PatientIdFilter;
        const win = resolveDateWindow(req.query || {});
        if (win.error) {
            return res.status(400).json({ success: false, code: 'INVALID_DATE_RANGE', message: win.error });
        }
        const createdRange = buildDateFilter(win.from, win.to);
        if (createdRange) filter.createdAt = createdRange;
        if (req.query && req.query.status) {
            const st = String(req.query.status).trim().toUpperCase();
            if (m3Validation.CONSENT_REQUEST_STATUSES.includes(st)) {
                filter.status = st;
            }
        }
        if (req.query && req.query.purposeCode) {
            const pc = String(req.query.purposeCode).trim().toUpperCase();
            if (m3Validation.PURPOSE_CODES[pc]) {
                filter['purpose.code'] = pc;
            }
        }
        if (req.query && req.query.hiType) {
            const ht = String(req.query.hiType).trim();
            if (m3Validation.ALL_HI_TYPES.includes(ht)) {
                filter.hiTypes = ht;
            }
        }
        if (req.query && req.query.search) {
            const rx = new RegExp(escapeRegex(String(req.query.search).trim().slice(0, 64)), 'i');
            filter.$or = [{ requestId: rx }, { consentRequestId: rx }, { hipId: rx }];
        }

        await m3Consent.reconcileExpiredConsents({
            hospitalId: req.effectiveHospitalId,
            now: new Date(),
        }).catch(() => null);

        const paging = parsePaginationParams(req.query, 25);
        const artFilter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) artFilter.patientId = req.m3PatientIdFilter;

        const [reqPage, artPage] = await Promise.all([
            runPaginatedQuery(AbdmM3ConsentRequest, filter, { createdAt: -1 }, paging),
            runPaginatedQuery(AbdmM3ConsentArtefact, artFilter, { createdAt: -1 }, paging),
        ]);

        const reqItems = reqPage.docs.map((d) => m3Consent.sanitizeConsentRequestForResponse(d));
        const artItems = artPage.docs.map((d) => {
            const j = typeof d.toJSON === 'function' ? d.toJSON() : { ...d };
            if (j.patientAbhaAddress) {
                j.patientAbhaAddress = m3Consent.maskAbhaAddress(j.patientAbhaAddress);
            }
            return j;
        });
        const patientMap = await resolveTenantPatientSummaryMap(req.effectiveHospitalId, [...reqItems, ...artItems]);

        return res.json({
            success: true,
            data: {
                requests: reqItems.map((item) => attachPatientSummaryToItem(item, patientMap)),
                artefacts: artItems.map((item) => attachPatientSummaryToItem(item, patientMap)),
                pagination: {
                    page: paging.page,
                    limit: paging.limit,
                    total: reqPage.total,
                    artefactsTotal: artPage.total,
                    totalPages: Math.max(reqPage.totalPages, artPage.totalPages),
                    hasMore: reqPage.hasMore || artPage.hasMore,
                    requestsHasMore: reqPage.hasMore,
                    artefactsHasMore: artPage.hasMore,
                },
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to fetch M3 consent requests' });
    }
}

async function createConsentRequest(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3Consent.createConsentRequest({
            hospitalId: req.effectiveHospitalId,
            actorUserId,
            actorRole,
            payload: req.body || {},
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to create M3 consent request');
    }
}

async function getConsentRequestDetail(req, res) {
    try {
        const result = await m3Consent.getConsentRequestDetail({
            hospitalId: req.effectiveHospitalId,
            consentRequestIdOrId: req.params && req.params.consentRequestId,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to fetch M3 consent request detail');
    }
}

async function syncConsentRequestStatus(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3Consent.syncConsentRequestStatus({
            hospitalId: req.effectiveHospitalId,
            consentRequestIdOrId: req.params && req.params.consentRequestId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to synchronize M3 consent request status');
    }
}

async function fetchConsentArtefactDetail(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3Consent.fetchConsentArtefactDetail({
            hospitalId: req.effectiveHospitalId,
            consentId: req.params && req.params.consentId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to fetch M3 consent artefact');
    }
}

async function listHealthInfoRequests(req, res) {
    try {
        const filter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) filter.patientId = req.m3PatientIdFilter;
        const win = resolveDateWindow(req.query || {});
        if (win.error) {
            return res.status(400).json({ success: false, code: 'INVALID_DATE_RANGE', message: win.error });
        }
        const createdRange = buildDateFilter(win.from, win.to);
        if (createdRange) filter.createdAt = createdRange;
        if (req.query && req.query.status) {
            const st = String(req.query.status).trim().toUpperCase();
            if (m3Validation.HEALTH_INFO_REQUEST_STATUSES.includes(st)) {
                filter.status = st;
            }
        }
        if (req.query && req.query.receiptStatus) {
            filter.receiptStatus = String(req.query.receiptStatus).trim().toUpperCase();
        }
        if (req.query && req.query.consentId) {
            filter.consentId = String(req.query.consentId).trim();
        }
        if (req.query && req.query.search) {
            const rx = new RegExp(escapeRegex(String(req.query.search).trim().slice(0, 64)), 'i');
            filter.$or = [{ requestId: rx }, { transactionId: rx }, { consentId: rx }, { hipId: rx }];
        }
        const paging = parsePaginationParams(req.query, 25);

        const pageData = await runPaginatedQuery(AbdmM3HealthInfoRequest, filter, { createdAt: -1 }, paging);
        const hiItems = pageData.docs.map((d) => (typeof d.toJSON === 'function' ? d.toJSON() : d));
        const patientMap = await resolveTenantPatientSummaryMap(req.effectiveHospitalId, hiItems);
        return res.json({
            success: true,
            data: {
                requests: hiItems.map((item) => attachPatientSummaryToItem(item, patientMap)),
                pagination: {
                    page: paging.page,
                    limit: paging.limit,
                    total: pageData.total,
                    totalPages: pageData.totalPages,
                    hasMore: pageData.hasMore,
                },
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to fetch M3 health info requests' });
    }
}

async function requestHealthInfoTransfer(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3DataFlow.requestHealthInfoTransfer({
            hospitalId: req.effectiveHospitalId,
            actorUserId,
            actorRole,
            payload: req.body || {},
        });
        return res.status(202).json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to initiate M3 health information request');
    }
}

async function getHealthInfoRequestDetail(req, res) {
    try {
        const result = await m3DataFlow.getHealthInfoRequestDetail({
            hospitalId: req.effectiveHospitalId,
            requestIdOrId: req.params && req.params.requestId,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to fetch M3 health information request detail');
    }
}

async function prepareHealthInfoReceiptNotification(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const prep = await m3DataFlow.prepareHealthInfoReceiptNotification({
            hospitalId: req.effectiveHospitalId,
            transactionId: req.params && req.params.transactionId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
        });
        return res.json({
            success: true,
            data: {
                ready: prep.ready,
                hiuId: prep.hiuId,
                notification: prep.notification,
            },
        });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to prepare M3 receipt notification');
    }
}

async function completeHealthInfoTransfer(req, res) {
    try {
        const overrideCheck = m3Validation.assertNoClientCompletionOverride(req.body || {});
        if (!overrideCheck.ok) {
            return res.status(400).json({
                success: false,
                code: 'CLIENT_STATUS_OVERRIDE_FORBIDDEN',
                message: overrideCheck.reason,
            });
        }
        let correlationId = null;
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'correlationId') && req.body.correlationId !== undefined && req.body.correlationId !== null) {
            if (typeof req.body.correlationId !== 'string' || !m3Validation.UUID_HEADER_REGEX.test(req.body.correlationId.trim())) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_CORRELATION_ID',
                    message: 'correlationId must be a valid RFC 4122 UUID when supplied',
                });
            }
            correlationId = req.body.correlationId.trim().toLowerCase();
        }
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3DataFlow.completeHealthInfoTransfer({
            hospitalId: req.effectiveHospitalId,
            transactionId: req.params && req.params.transactionId,
            actorUserId,
            actorRole,
            patientIdFilter: req.m3PatientIdFilter || null,
            correlationId,
        });
        return res.json({
            success: true,
            data: result,
        });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to complete M3 health information transfer');
    }
}

async function listRetrievedRecords(req, res) {
    try {
        const win = resolveDateWindow(req.query || {});
        if (win.error) {
            return res.status(400).json({ success: false, code: 'INVALID_DATE_RANGE', message: win.error });
        }
        const rawAccessible = req.query && req.query.accessible;
        const accessibleOnly = rawAccessible === 'true' ? true : (rawAccessible === 'false' ? false : null);

        const result = await m3DataFlow.listRetrievedRecords({
            hospitalId: req.effectiveHospitalId,
            patientIdFilter: req.m3PatientIdFilter || null,
            consentId: (req.query && req.query.consentId) || null,
            transactionId: (req.query && req.query.transactionId) || null,
            hiType: (req.query && req.query.hiType) || null,
            validationStatus: (req.query && req.query.validationStatus) || null,
            sourceHipId: (req.query && req.query.sourceHipId) || null,
            accessibleOnly,
            search: (req.query && req.query.search) || null,
            dateFrom: win.from,
            dateTo: win.to,
            page: (req.query && req.query.page) || 1,
            limit: (req.query && req.query.limit) || 25,
        });
        const accessibleRows = Array.isArray(result.records)
            ? result.records.filter((r) => r && r.accessible && !r.redacted)
            : [];
        const patientMap = await resolveTenantPatientSummaryMap(req.effectiveHospitalId, accessibleRows);
        const enrichedRecords = (result.records || []).map((rec) => (
            rec && rec.accessible && !rec.redacted
                ? attachPatientSummaryToItem(rec, patientMap)
                : rec
        ));
        return res.json({ success: true, data: { ...result, records: enrichedRecords } });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to list retrieved M3 clinical records');
    }
}

async function getRetrievedRecordDetail(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const accessType = (req.query && req.query.mode) || 'VIEW';
        const result = await m3DataFlow.getRetrievedRecordDetail({
            hospitalId: req.effectiveHospitalId,
            recordId: req.params && req.params.recordId,
            patientIdFilter: req.m3PatientIdFilter || null,
            accessType,
            actorUserId,
            actorRole,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to retrieve M3 FHIR record');
    }
}

async function purgeExpiredRecords(req, res) {
    try {
        const actorUserId = (req.user && (req.user._id || req.user.id || req.user.userId)) || null;
        const actorRole = (req.m3Access && req.m3Access.role) || m3Validation.resolveNormalizedRole(req.user);
        const result = await m3DataFlow.purgeExpiredRetrievedRecords({
            hospitalId: req.effectiveHospitalId,
            actorUserId,
            actorRole,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        return sendM3ServiceError(res, err, 'Failed to purge expired M3 clinical records');
    }
}

async function listAuditEvents(req, res) {
    try {
        const filter = { hospitalId: req.effectiveHospitalId };
        if (req.m3PatientIdFilter) filter.patientId = req.m3PatientIdFilter;
        const win = resolveDateWindow(req.query || {});
        if (win.error) {
            return res.status(400).json({ success: false, code: 'INVALID_DATE_RANGE', message: win.error });
        }
        const occurredRange = buildDateFilter(win.from, win.to);
        if (occurredRange) filter.occurredAt = occurredRange;
        if (req.query && req.query.consentRequestId) {
            filter.consentRequestId = String(req.query.consentRequestId).trim();
        }
        if (req.query && req.query.consentId) {
            filter.consentId = String(req.query.consentId).trim();
        }
        if (req.query && req.query.transactionId) {
            filter.transactionId = String(req.query.transactionId).trim();
        }
        if (req.query && req.query.action) {
            filter.action = String(req.query.action).trim().toUpperCase();
        }
        if (req.query && req.query.outcome) {
            const out = String(req.query.outcome).trim().toUpperCase();
            if (m3Validation.AUDIT_OUTCOMES.includes(out)) filter.outcome = out;
        }
        if (req.query && req.query.actorRole) {
            filter.actorRole = String(req.query.actorRole).trim().toLowerCase();
        }
        if (req.query && req.query.search) {
            const rx = new RegExp(escapeRegex(String(req.query.search).trim().slice(0, 64)), 'i');
            filter.$or = [
                { action: rx },
                { reason: rx },
                { actorRole: rx },
                { consentId: rx },
                { consentRequestId: rx },
                { transactionId: rx },
            ];
        }
        const paging = parsePaginationParams(req.query, 50);

        const pageData = await runPaginatedQuery(AbdmM3AuditEvent, filter, { occurredAt: -1 }, paging, { lean: true });
        return res.json({
            success: true,
            data: {
                events: pageData.docs,
                pagination: {
                    page: paging.page,
                    limit: paging.limit,
                    total: pageData.total,
                    totalPages: pageData.totalPages,
                    hasMore: pageData.hasMore,
                },
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to fetch M3 audit events' });
    }
}

/**
 * Middleware pre-check for direct peer HIP -> HIU dataPushUrl intake.
 * Authentication (cryptographic JWT/JWKS verification) + mandatory replay headers MUST run
 * before any transaction or page state mutation occurs.
 */
async function verifyM3DataPush(req, res, next) {
    const rawReqId = req.get('REQUEST-ID');
    const requestId = rawReqId ? String(rawReqId).trim() : null;
    if (!m3Config.isM3Enabled()) {
        return res.status(503).json({
            error: {
                code: 503,
                errorCode: 'ABDM_M3_DISABLED',
                message: 'ABDM M3 HIU data-push endpoint is disabled in this environment',
                requestId,
            },
        });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({
            error: {
                code: 400,
                errorCode: 'INVALID_DATA_PUSH_BODY',
                message: 'Malformed data-push JSON body',
                requestId,
            },
        });
    }

    try {
        req.m3DataPushAuth = await m3Callbacks.verifyDataPushBearerToken(req.get('Authorization'));
    } catch (authErr) {
        const status = authErr && Number.isInteger(authErr.status) ? authErr.status : 401;
        return res.status(status).json({
            error: {
                code: status,
                errorCode: (authErr && authErr.code) || 'INVALID_DATA_PUSH_TOKEN',
                message: status === 500 ? 'Peer data-push authentication check failed' : authErr.message,
                requestId,
            },
        });
    }

    const reqIdCheck = m3Validation.validatePushRequestId(rawReqId);
    if (!reqIdCheck.ok) {
        return res.status(400).json({
            error: {
                code: 400,
                errorCode: 'MISSING_OR_INVALID_REQUEST_ID',
                message: reqIdCheck.reason,
                requestId,
            },
        });
    }

    const replayCheck = m3Validation.validateReplayWindow(req.get('TIMESTAMP'));
    if (!replayCheck.ok) {
        return res.status(400).json({
            error: {
                code: 400,
                errorCode: 'DATA_PUSH_REPLAY_WINDOW',
                message: replayCheck.reason,
                requestId: reqIdCheck.value,
            },
        });
    }

    req.m3PushRequestId = reqIdCheck.value;
    req.m3PushTimestamp = replayCheck.timestamp;
    return next();
}

async function m3DataPushHandler(req, res) {
    const requestId = req.m3PushRequestId || req.get('REQUEST-ID') || null;
    try {
        const result = await m3Callbacks.handleDataPush({
            headers: req.headers,
            body: req.body,
            correlationRequestId: requestId,
            _verifiedAuth: req.m3DataPushAuth || null,
        });
        return res.status(202).json({
            status: 'ACK',
            duplicate: Boolean(result.duplicate),
            requestId: result.requestId || requestId,
            transactionId: result.transactionId,
            pageNumber: result.pageNumber,
            pageCount: result.pageCount,
            state: result.status || null,
            decryptionStatus: result.decryptionStatus || null,
            fideliusStatus: result.fideliusStatus,
            fhirValidationStatus: result.fhirValidationStatus || null,
            verifiedEntryCount: Number.isInteger(result.verifiedEntryCount) ? result.verifiedEntryCount : null,
        });
    } catch (err) {
        const status = err && Number.isInteger(err.status) ? err.status : 500;
        return res.status(status).json({
            error: {
                code: status,
                errorCode: (err && err.code) || 'M3_DATA_PUSH_ERROR',
                message: status === 500 ? 'Failed to process ABDM data push envelope' : err.message,
                requestId,
            },
        });
    }
}

module.exports = {
    authorizeM3,
    verifyPatientSelfOwnership,
    getStatus,
    getReadiness,
    getM3Overview,
    searchM3Patients,
    listConsentRequests,
    createConsentRequest,
    getConsentRequestDetail,
    syncConsentRequestStatus,
    fetchConsentArtefactDetail,
    listHealthInfoRequests,
    requestHealthInfoTransfer,
    getHealthInfoRequestDetail,
    prepareHealthInfoReceiptNotification,
    completeHealthInfoTransfer,
    listRetrievedRecords,
    getRetrievedRecordDetail,
    purgeExpiredRecords,
    listAuditEvents,
    verifyM3DataPush,
    m3DataPushHandler,
};
