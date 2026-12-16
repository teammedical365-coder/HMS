import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import toast from 'react-hot-toast';
import { confirmToast } from '../../../utils/confirmToast';
import {
    FiShield,
    FiFileText,
    FiActivity,
    FiPlus,
    FiRefreshCw,
    FiAlertTriangle,
    FiLock,
    FiList,
    FiFolder,
    FiGrid,
    FiUsers,
    FiEye,
    FiServer,
    FiSettings,
    FiCheckCircle,
    FiXCircle,
} from 'react-icons/fi';
import { abdmM3API } from '../../../utils/abdmApi';
import {
    canAccessM3HiuSummary,
    canInitiateM3Hiu,
    canInspectM3Readiness,
    canDecryptM3Fhir,
    canAdminPurgeM3,
    getM3UserRoleProfile,
    getCurrentAuthUser,
} from '../../../utils/abdmAccess';
import {
    sanitizeConsentForUi,
    sanitizeArtefactForUi,
    sanitizeHiRequestForUi,
    sanitizeRecordSummaryForUi,
    sanitizeRecordDetailForUi,
    stripForbiddenUiFields,
    evaluateOpenViewerAutoClear,
    computeHiuOverviewMetrics,
    canTriggerCompletionOrRetry,
    canDownloadRecord,
    validateCorrelationUuid,
    maskAbhaDisplay,
} from '../../../utils/m3FhirViewer';
import AbdmHiuOverviewPanel from './AbdmHiuOverviewPanel';
import AbdmHiuFhirViewer from './AbdmHiuFhirViewer';
import AbdmHiuPatientSearchPanel from './AbdmHiuPatientSearchPanel';
import AbdmHiuConsentsPanel from './AbdmHiuConsentsPanel';
import AbdmHiuRequestWorkflowPanel from './AbdmHiuRequestWorkflowPanel';
import AbdmHiuRecordsPanel from './AbdmHiuRecordsPanel';
import AbdmHiuViewerWorkspace from './AbdmHiuViewerWorkspace';
import AbdmHiuMonitoringPanel from './AbdmHiuMonitoringPanel';
import AbdmHiuAuditPanel from './AbdmHiuAuditPanel';
import AbdmHiuConfigPanel from './AbdmHiuConfigPanel';
import './AbdmHiuDashboard.css';

const PURPOSE_OPTIONS = [
    { code: 'CAREMGT', label: 'Care Management (CAREMGT)' },
    { code: 'BTG', label: 'Break the Glass / Emergency (BTG)' },
    { code: 'PUBHLTH', label: 'Public Health (PUBHLTH)' },
    { code: 'HPAYMT', label: 'Healthcare Payment (HPAYMT)' },
    { code: 'DSRCH', label: 'Disease Specific Research (DSRCH)' },
    { code: 'PATRQT', label: 'Self Requested (PATRQT)' },
];

const CLINICAL_HI_TYPES = [
    'Prescription',
    'DiagnosticReport',
    'OPConsultation',
    'DischargeSummary',
    'ImmunizationRecord',
    'WellnessRecord',
    'HealthDocumentRecord',
];

const ALL_HI_TYPE_FILTERS = [...CLINICAL_HI_TYPES, 'Invoice'];
const ACCESS_MODES = ['VIEW', 'STORE', 'QUERY', 'STREAM'];
const FREQUENCY_UNITS = ['HOUR', 'DAY', 'WEEK', 'MONTH', 'YEAR'];
const LIST_PAGE_SIZE = 8;
const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

async function fetchAllPaginatedPages(fetchPageFn, baseParams = {}, maxPages = 15) {
    const pages = [];
    let page = 1;
    let lastPagination = null;
    while (page <= maxPages) {
        const res = await fetchPageFn({ ...baseParams, page, limit: 100 });
        pages.push(res);
        const pag = res?.data?.pagination;
        lastPagination = pag || null;
        if (!pag || !pag.hasMore) break;
        page += 1;
    }
    return { pages, pagination: lastPagination };
}

const formatDateTime = (val) => {
    if (!val) return '—';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return String(val);
    return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
};

const toDateTimeLocalValue = (dateObj, { roundUpMinute = false } = {}) => {
    const raw = dateObj instanceof Date ? new Date(dateObj.getTime()) : new Date(dateObj);
    if (Number.isNaN(raw.getTime())) return '';
    const d = (roundUpMinute && (raw.getSeconds() !== 0 || raw.getMilliseconds() !== 0))
        ? new Date(Math.ceil(raw.getTime() / 60000) * 60000)
        : raw;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const parseDateTimeInputToIso = (rawVal, { endOfDayFallback = false, clampToNow = false } = {}) => {
    const s = String(rawVal || '').trim();
    if (!s) return '';
    const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
    const parsed = isDateOnly
        ? new Date(`${s}T${endOfDayFallback ? '23:59:59.000' : '00:00:00.000'}`)
        : new Date(s);
    if (Number.isNaN(parsed.getTime())) return '';
    const nowMs = Date.now();
    // Prevent "Today" dateTo or local timezone offset from tripping future-date rejection on ABDM Gateway
    if (clampToNow && parsed.getTime() > nowMs) {
        return new Date(nowMs - 1000).toISOString();
    }
    return parsed.toISOString();
};

const statusBadgeClass = (status) => {
    const s = String(status || '').toUpperCase();
    if (['GRANTED', 'RECEIVED', 'COMPLETED', 'SENT', 'VALID', 'SUCCESS', 'ACCESSIBLE'].includes(s)) {
        return 'abdm-m3-badge abdm-m3-badge-granted';
    }
    if (['REVOKED', 'DENIED', 'FAILED', 'FAILURE', 'PERMANENT_FAILED', 'REDACTED'].includes(s)) {
        return 'abdm-m3-badge abdm-m3-badge-danger';
    }
    if (['EXPIRED', 'STAGED_UNVERIFIED', 'PARTIAL_RECEIVED', 'PENDING_RETRY'].includes(s)) {
        return 'abdm-m3-badge abdm-m3-badge-warn';
    }
    if (['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'NOT_SENT'].includes(s)) {
        return 'abdm-m3-badge abdm-m3-badge-pending';
    }
    return 'abdm-m3-badge abdm-m3-badge-neutral';
};

/**
 * ABDM HIE-CM v3 Milestone 3 (M3-D..M3-G) HIU Dashboard, Orchestration & Retrieved Health Information Viewer.
 *
 * Security & Compliance:
 * - Strictly enforces M3 RBAC parity (`VIEW_SUMMARY`, `INITIATE`, `DECRYPT_FHIR`, `ADMIN_PURGE`, `READINESS`)
 *   while relying authoritatively on server `authorizeM3`.
 * - Strips backend secret/staging fields before storing responses in UI state.
 * - Immediately wipes any open decrypted FHIR view if backend refresh reveals revoked/expired/purged consent.
 * - Never sends client completion status overrides (`status`, `sessionStatus`, `completedAt`, etc.).
 */
const AbdmHiuDashboard = ({
    patient = null,
    patientId = '',
    compact = false,
    portalContext = 'auto',
    clinicalPatientOnly = false,
    authUser = null,
}) => {
    const hospitalIdOverride = '';
    const resolvedAuthContext = portalContext === 'patient'
        ? 'patient'
        : (['staff', 'hospitaladmin', 'doctor'].includes(portalContext) ? 'staff' : 'auto');
    const currentUser = useMemo(() => {
        if (authUser && typeof authUser === 'object') {
            return resolvedAuthContext === 'patient'
                ? (getCurrentAuthUser({ context: 'patient', fallbackUser: authUser }) || {})
                : authUser;
        }
        return getCurrentAuthUser({ context: resolvedAuthContext }) || {};
    }, [authUser, resolvedAuthContext]);
    const roleProfile = useMemo(() => getM3UserRoleProfile(currentUser), [currentUser]);
    const isPatientRole = roleProfile.isPatient;
    const apiRequestOptions = useMemo(
        () => ((resolvedAuthContext === 'patient' || isPatientRole) ? { authScope: 'patient' } : {}),
        [resolvedAuthContext, isPatientRole]
    );

    const canView = canAccessM3HiuSummary(currentUser);
    const canInitiate = canInitiateM3Hiu(currentUser);
    const canInspectAudit = canInspectM3Readiness(currentUser);
    const canPurge = canAdminPurgeM3(currentUser);
    const canDecrypt = canDecryptM3Fhir(currentUser, {
        requireTargetHospital: roleProfile.isPlatformAdmin,
        targetHospitalId: hospitalIdOverride || currentUser?.hospitalId || '',
    });

    const effectivePatientId = useMemo(() => {
        if (patient?._id) return String(patient._id);
        if (patientId && OBJECT_ID_REGEX.test(String(patientId).trim())) return String(patientId).trim();
        if (isPatientRole) {
            return String(currentUser?.linkedPatientProfileId || currentUser?._id || currentUser?.id || '');
        }
        return '';
    }, [patient, patientId, isPatientRole, currentUser]);

    const missingSelfPatientLink = isPatientRole && !effectivePatientId;

    const queryBaseParams = useMemo(() => {
        const params = {};
        if (effectivePatientId) params.patientId = effectivePatientId;
        if (hospitalIdOverride) params.hospitalId = hospitalIdOverride;
        return params;
    }, [effectivePatientId]);

    const [activeTab, setActiveTab] = useState('overview');
    const [loading, setLoading] = useState(false);
    const [actionBusy, setActionBusy] = useState(false);
    const [errorMsg, setErrorMsg] = useState('');
    const [fideliusBlockedByServer, setFideliusBlockedByServer] = useState(false);
    const [lastUpdatedAt, setLastUpdatedAt] = useState(null);

    const [pickedPatient, setPickedPatient] = useState(null);
    const activePatientContext = patient?._id ? patient : pickedPatient;

    const [overviewData, setOverviewData] = useState(null);
    const [overviewLoading, setOverviewLoading] = useState(false);
    const [overviewError, setOverviewError] = useState('');
    const [dateRangeFilter, setDateRangeFilter] = useState('overall');
    const [customDateFrom, setCustomDateFrom] = useState('');
    const [customDateTo, setCustomDateTo] = useState('');
    const overviewFilterRef = useRef({ range: 'overall', from: '', to: '' });

    const [readiness, setReadiness] = useState(null);
    const [m3Status, setM3Status] = useState(null);
    const [m3DisabledInfo, setM3DisabledInfo] = useState(null);
    const [consents, setConsents] = useState([]);
    const [artefacts, setArtefacts] = useState([]);
    const [hiRequests, setHiRequests] = useState([]);
    const [records, setRecords] = useState([]);
    const [recordsSyncCount, setRecordsSyncCount] = useState(0);
    const [auditEvents, setAuditEvents] = useState([]);
    const [paginationTotals, setPaginationTotals] = useState({
        consentsMore: false,
        hiMore: false,
        recordsMore: false,
        auditMore: false,
    });
    const activeLoadIdRef = useRef(0);
    const lastContextKeyRef = useRef('');

    // Detail & Viewer states
    const [selectedConsentKey, setSelectedConsentKey] = useState('');
    const [consentDetail, setConsentDetail] = useState(null);
    const [detailLoading, setDetailLoading] = useState(false);

    const [selectedHiKey, setSelectedHiKey] = useState('');
    const [hiDetail, setHiDetail] = useState(null);
    const [hiDetailLoading, setHiDetailLoading] = useState(false);
    const [correlationIdInput, setCorrelationIdInput] = useState('');

    // Clinical FHIR Viewer drawer state
    const [viewerOpen, setViewerOpen] = useState(false);
    const [viewerLoading, setViewerLoading] = useState(false);
    const [viewerDownloading, setViewerDownloading] = useState(false);
    const [viewerError, setViewerError] = useState('');
    const [viewerDetail, setViewerDetail] = useState(null);

    // Search, filters, and pagination state
    const [consentSearch, setConsentSearch] = useState('');
    const [consentStatusFilter, setConsentStatusFilter] = useState('ALL');
    const [consentPurposeFilter, setConsentPurposeFilter] = useState('ALL');
    const [consentDateFrom, setConsentDateFrom] = useState('');
    const [consentDateTo, setConsentDateTo] = useState('');
    const [consentPage, setConsentPage] = useState(1);

    const [hiSearch, setHiSearch] = useState('');
    const [hiFilter, setHiFilter] = useState('ALL');
    const [hiPage, setHiPage] = useState(1);

    const [recordSearch, setRecordSearch] = useState('');
    const [recordHiTypeFilter, setRecordHiTypeFilter] = useState('ALL');
    const [recordValidationFilter, setRecordValidationFilter] = useState('ALL');
    const [recordHipFilter, setRecordHipFilter] = useState('');
    const [recordAccessFilter, setRecordAccessFilter] = useState('ALL');
    const [recordTxnFilter, setRecordTxnFilter] = useState('');
    const [recordPage, setRecordPage] = useState(1);

    const [auditSearch, setAuditSearch] = useState('');
    const [auditOutcomeFilter, setAuditOutcomeFilter] = useState('ALL');
    const [auditActionFilter, setAuditActionFilter] = useState('');
    const [auditDateFrom, setAuditDateFrom] = useState('');
    const [auditDateTo, setAuditDateTo] = useState('');
    const [auditPage, setAuditPage] = useState(1);

    // Create Consent Request form
    const [showCreateForm, setShowCreateForm] = useState(false);
    const today = useMemo(() => new Date(), []);
    const defaultFrom = useMemo(() => new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000), [today]);
    const defaultErase = useMemo(() => new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000), [today]);

    const [consentForm, setConsentForm] = useState(() => ({
        patientId: effectivePatientId,
        patientAbhaAddress: maskAbhaDisplay(patient?.abdm?.abhaAddress || '') ? (patient?.abdm?.abhaAddress || '') : '',
        hipId: '',
        purposeCode: 'CAREMGT',
        hiTypes: ['Prescription', 'DiagnosticReport', 'OPConsultation'],
        allowInvoice: false,
        accessMode: 'VIEW',
        dateFrom: toDateTimeLocalValue(defaultFrom),
        dateTo: toDateTimeLocalValue(today),
        dataEraseAt: toDateTimeLocalValue(defaultErase),
        frequencyUnit: 'DAY',
        frequencyValue: 1,
        frequencyRepeats: 1,
        requesterName: currentUser?.name || '',
        requesterRegType: 'REGNO',
        requesterRegNumber: currentUser?.registrationNumber || currentUser?.nmcId || '',
    }));
    const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true);

    const [hiForm, setHiForm] = useState({
        consentId: '',
        hipId: '',
        dateFrom: '',
        dateTo: '',
        requestedHiTypes: [],
        careContextRefsText: '',
    });
    const [hiSubmitError, setHiSubmitError] = useState(null);

    useEffect(() => {
        const ctxKey = `${effectivePatientId || ''}|${hospitalIdOverride || ''}`;
        const contextChanged = lastContextKeyRef.current !== ctxKey;
        lastContextKeyRef.current = ctxKey;
        const resolvedAbha = patient?.abdm?.abhaAddress || '';
        setConsentForm((prev) => ({
            ...prev,
            patientId: patient?._id ? String(patient._id) : effectivePatientId,
            patientAbhaAddress: contextChanged
                ? resolvedAbha
                : (resolvedAbha || prev.patientAbhaAddress),
        }));
    }, [patient, effectivePatientId]);

    const artefactByConsentId = useMemo(() => {
        const m = new Map();
        for (const a of artefacts) {
            if (a?.consentId) m.set(String(a.consentId), a);
        }
        return m;
    }, [artefacts]);

    const consentMaskedAbhaByPatientId = useMemo(() => {
        const m = new Map();
        for (const c of consents) {
            if (c?.patientId && (c.patientAbhaAddressMasked || c.patientAbhaAddress)) {
                m.set(String(c.patientId), c.patientAbhaAddressMasked || c.patientAbhaAddress);
            }
        }
        return m;
    }, [consents]);

    const fideliusReady = useMemo(() => {
        if (fideliusBlockedByServer) return false;
        if (readiness) return Boolean(readiness.fideliusInteropVerified);
        if (hiRequests.some((r) => r.status === 'STAGED_UNVERIFIED')) return false;
        return true;
    }, [fideliusBlockedByServer, readiness, hiRequests]);

    const isM3DisabledError = useCallback((err) => {
        const st = err?.response?.status;
        const code = err?.response?.data?.code;
        const msg = String(err?.response?.data?.message || '');
        return st === 503 && (code === 'ABDM_M3_DISABLED' || /ABDM M3 HIU workflows are disabled/i.test(msg));
    }, []);

    const loadOverviewStats = useCallback(async (rangeArg, fromArg, toArg) => {
        if (!canView || missingSelfPatientLink) return;
        const trimmedOverride = String(hospitalIdOverride || '').trim();
        if (roleProfile.isPlatformAdmin && !OBJECT_ID_REGEX.test(trimmedOverride)) return;
        if (trimmedOverride && !OBJECT_ID_REGEX.test(trimmedOverride)) return;

        const range = rangeArg ?? overviewFilterRef.current.range;
        const fromDate = fromArg ?? overviewFilterRef.current.from;
        const toDate = toArg ?? overviewFilterRef.current.to;

        setOverviewLoading(true);
        setOverviewError('');
        try {
            const params = { ...queryBaseParams, range };
            if (range === 'custom') {
                if (fromDate) params.from = new Date(`${fromDate}T00:00:00.000Z`).toISOString();
                if (toDate) params.to = new Date(`${toDate}T23:59:59.000Z`).toISOString();
            }
            const res = await abdmM3API.getOverview(params, apiRequestOptions);
            if (res?.success && res?.data) {
                setOverviewData(stripForbiddenUiFields(res.data));
            }
        } catch (err) {
            if (isM3DisabledError(err)) {
                setOverviewError('');
                setM3DisabledInfo((prev) => prev || {
                    runtimeActive: false,
                    message: err?.response?.data?.message || 'ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)',
                });
            } else if (err?.response?.status && err.response.status !== 404) {
                setOverviewError(err?.response?.data?.message || 'Unable to fetch date-filtered overview statistics');
            }
        } finally {
            setOverviewLoading(false);
        }
    }, [canView, missingSelfPatientLink, roleProfile.isPlatformAdmin, queryBaseParams, apiRequestOptions, isM3DisabledError]);

    const handleChangeDateRangeFilter = (nextRange) => {
        setDateRangeFilter(nextRange);
        overviewFilterRef.current = { range: nextRange, from: customDateFrom, to: customDateTo };
        if (nextRange !== 'custom') {
            loadOverviewStats(nextRange, customDateFrom, customDateTo);
        }
    };

    const loadAllData = useCallback(async () => {
        if (!canView || missingSelfPatientLink) return;
        const reqId = ++activeLoadIdRef.current;

        setLoading(true);
        setErrorMsg('');
        try {
            const statusRes = typeof abdmM3API.getStatus === 'function'
                ? await abdmM3API.getStatus(queryBaseParams, apiRequestOptions).catch(() => null)
                : null;
            if (reqId !== activeLoadIdRef.current) return;
            if (statusRes?.success && statusRes?.data) {
                setM3Status(statusRes.data);
                setReadiness(statusRes.data);
                setFideliusBlockedByServer(statusRes.data.fideliusInteropVerified === false);
                if (statusRes.data.runtimeActive === false) {
                    setM3DisabledInfo(statusRes.data);
                    setOverviewData(null);
                    setOverviewError('');
                    setConsents([]);
                    setArtefacts([]);
                    setHiRequests([]);
                    setRecords([]);
                    if (canInspectAudit && typeof abdmM3API.getReadiness === 'function') {
                        const readinessOnly = await abdmM3API.getReadiness(queryBaseParams, apiRequestOptions).catch(() => null);
                        if (reqId === activeLoadIdRef.current && readinessOnly?.data) {
                            setReadiness(readinessOnly.data);
                        }
                    }
                    setLoading(false);
                    return;
                }
            }
            setM3DisabledInfo(null);
            loadOverviewStats();
            const [consentPaged, hiPaged, recordsPaged, readinessRes, auditPaged] = await Promise.all([
                fetchAllPaginatedPages((p) => abdmM3API.listConsents(p, apiRequestOptions), queryBaseParams),
                fetchAllPaginatedPages((p) => abdmM3API.listHealthInfoRequests(p, apiRequestOptions), queryBaseParams),
                fetchAllPaginatedPages(
                    (p) => abdmM3API.listRecords(p, apiRequestOptions),
                    queryBaseParams
                ).catch((recErr) => {
                    if (recErr?.response?.status === 403 || recErr?.response?.status === 401) throw recErr;
                    return { pages: [{ data: { records: [] } }], pagination: null };
                }),
                canInspectAudit ? abdmM3API.getReadiness(queryBaseParams, apiRequestOptions).catch(() => null) : Promise.resolve(null),
                canInspectAudit
                    ? fetchAllPaginatedPages((p) => abdmM3API.listAuditEvents(p, apiRequestOptions), queryBaseParams).catch(() => null)
                    : Promise.resolve(null),
            ]);
            if (reqId !== activeLoadIdRef.current) return;

            const rawConsents = [];
            const seenConsentKeys = new Set();
            const rawArtefacts = [];
            const seenArtefactKeys = new Set();
            for (const cPage of consentPaged.pages) {
                for (const c of (cPage?.data?.requests || [])) {
                    const ck = String(c?._id || c?.id || c?.requestId || c?.consentRequestId || rawConsents.length);
                    if (!seenConsentKeys.has(ck)) {
                        seenConsentKeys.add(ck);
                        rawConsents.push(c);
                    }
                }
                for (const a of (cPage?.data?.artefacts || [])) {
                    const ak = String(a?.consentId || a?._id || rawArtefacts.length);
                    if (!seenArtefactKeys.has(ak)) {
                        seenArtefactKeys.add(ak);
                        rawArtefacts.push(a);
                    }
                }
            }
            const loadedConsents = rawConsents.map(sanitizeConsentForUi).filter(Boolean);
            const loadedArtefacts = rawArtefacts.map(sanitizeArtefactForUi).filter(Boolean);
            const artMap = new Map();
            loadedArtefacts.forEach((a) => {
                if (a.consentId) artMap.set(String(a.consentId), a);
            });

            const rawHi = [];
            const seenHiKeys = new Set();
            for (const hPage of hiPaged.pages) {
                for (const h of (hPage?.data?.requests || [])) {
                    const hk = String(h?._id || h?.id || h?.requestId || h?.transactionId || rawHi.length);
                    if (!seenHiKeys.has(hk)) {
                        seenHiKeys.add(hk);
                        rawHi.push(h);
                    }
                }
            }
            const loadedHi = rawHi.map(sanitizeHiRequestForUi).filter(Boolean);

            const rawRecs = [];
            const seenRecKeys = new Set();
            for (const rPage of (recordsPaged?.pages || [])) {
                for (const rec of (rPage?.data?.records || [])) {
                    const rk = String(rec?._id || rec?.id || `${rec?.transactionId}:${rec?.pageNumber}:${rec?.entryIndex}` || rawRecs.length);
                    if (!seenRecKeys.has(rk)) {
                        seenRecKeys.add(rk);
                        rawRecs.push(rec);
                    }
                }
            }
            const loadedRecords = rawRecs
                .map((r) => sanitizeRecordSummaryForUi(r, { artefactByConsentId: artMap }))
                .filter(Boolean);

            const loadedAudit = [];
            for (const aPage of (auditPaged?.pages || [])) {
                loadedAudit.push(...(aPage?.data?.events || []));
            }

            setConsents(loadedConsents);
            setArtefacts(loadedArtefacts);
            setHiRequests(loadedHi);
            setRecords(loadedRecords);
            setRecordsSyncCount((n) => n + 1);
            setPaginationTotals({
                consentsMore: Boolean(consentPaged?.pagination?.hasMore),
                hiMore: Boolean(hiPaged?.pagination?.hasMore),
                recordsMore: Boolean(recordsPaged?.pagination?.hasMore),
                auditMore: Boolean(auditPaged?.pagination?.hasMore),
            });
            if (readinessRes?.data) {
                setReadiness(readinessRes.data);
                if (readinessRes.data.fideliusInteropVerified === false) {
                    setFideliusBlockedByServer(true);
                } else {
                    setFideliusBlockedByServer(false);
                }
            }
            if (auditPaged) {
                setAuditEvents(loadedAudit);
            }

            if (loadedConsents.length > 0) {
                const defaultConsentKey = loadedConsents[0].consentRequestId || loadedConsents[0].requestId || loadedConsents[0]._id || loadedConsents[0].id;
                setSelectedConsentKey((prev) => prev || defaultConsentKey);
            } else {
                setSelectedConsentKey('');
            }
            if (loadedHi.length > 0) {
                const defaultHiKey = loadedHi[0].requestId || loadedHi[0].transactionId || loadedHi[0]._id || loadedHi[0].id;
                setSelectedHiKey((prev) => prev || defaultHiKey);
            } else {
                setSelectedHiKey('');
            }
        } catch (err) {
            if (reqId !== activeLoadIdRef.current) return;
            if (isM3DisabledError(err)) {
                setM3DisabledInfo({
                    runtimeActive: false,
                    message: err?.response?.data?.message || 'ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true)',
                });
                setErrorMsg('');
                setOverviewError('');
            } else {
                setErrorMsg(err?.response?.data?.message || err?.message || 'Failed to load ABDM M3 HIU data');
            }
            setRecords([]);
            setRecordsSyncCount((n) => n + 1);
        } finally {
            if (reqId === activeLoadIdRef.current) {
                setLoading(false);
                setLastUpdatedAt(new Date());
            }
        }
    }, [canView, missingSelfPatientLink, canInspectAudit, queryBaseParams, apiRequestOptions, loadOverviewStats, isM3DisabledError]);

    // Immediately purge open decrypted clinical content if refreshed records/artefacts reveal revocation, expiry, or record removal
    useEffect(() => {
        const decision = evaluateOpenViewerAutoClear({
            viewerOpen,
            viewerDetail,
            records,
            artefactByConsentId,
            hasSyncedRecords: recordsSyncCount > 0,
        });
        if (decision.shouldClear) {
            setViewerDetail(null);
            setViewerError(decision.reason);
        }
    }, [records, artefactByConsentId, recordsSyncCount, viewerOpen, viewerDetail]);

    useEffect(() => {
        activeLoadIdRef.current += 1;
        setViewerOpen(false);
        setViewerDetail(null);
        setViewerError('');
        setConsents([]);
        setArtefacts([]);
        setHiRequests([]);
        setRecords([]);
        setRecordsSyncCount(0);
        setAuditEvents([]);
        setReadiness(null);
        setM3Status(null);
        setM3DisabledInfo(null);
        setErrorMsg('');
        setPickedPatient(null);
        setOverviewData(null);
        setOverviewError('');
        setFideliusBlockedByServer(false);
        setSelectedConsentKey('');
        setConsentDetail(null);
        setSelectedHiKey('');
        setHiDetail(null);
        setCorrelationIdInput('');
        setHiForm({
            consentId: '',
            hipId: '',
            dateFrom: '',
            dateTo: '',
            requestedHiTypes: [],
            careContextRefsText: '',
        });
        setHiSubmitError(null);
        setShowCreateForm(false);
        setConsentPage(1);
        setHiPage(1);
        setRecordPage(1);
        setAuditPage(1);
    }, [effectivePatientId]);

    useEffect(() => {
        loadAllData();
    }, [loadAllData]);

    const loadConsentDetail = useCallback(async (key) => {
        if (!key || !canView || missingSelfPatientLink) {
            setConsentDetail(null);
            return;
        }
        setDetailLoading(true);
        try {
            const res = await abdmM3API.getConsentDetail(key, queryBaseParams, apiRequestOptions);
            if (res?.success && res?.data) {
                setConsentDetail({
                    consentRequest: sanitizeConsentForUi(res.data.consentRequest),
                    artefacts: (res.data.artefacts || []).map(sanitizeArtefactForUi).filter(Boolean),
                    timeline: Array.isArray(res.data.timeline) ? res.data.timeline : [],
                });
            }
        } catch (err) {
            setConsentDetail(null);
            toast.error(err?.response?.data?.message || 'Could not load consent details');
        } finally {
            setDetailLoading(false);
        }
    }, [canView, missingSelfPatientLink, queryBaseParams, apiRequestOptions]);

    useEffect(() => {
        if (selectedConsentKey) {
            loadConsentDetail(selectedConsentKey);
        }
    }, [selectedConsentKey, loadConsentDetail]);

    const loadHiDetail = useCallback(async (key) => {
        if (!key || !canView || missingSelfPatientLink) {
            setHiDetail(null);
            return;
        }
        setHiDetailLoading(true);
        try {
            const res = await abdmM3API.getHealthInfoRequestDetail(key, queryBaseParams, apiRequestOptions);
            if (res?.success) {
                const cleanReq = sanitizeHiRequestForUi(res.data?.request || null);
                if (cleanReq && Array.isArray(res.data?.securityStages)) {
                    cleanReq.securityStages = stripForbiddenUiFields(res.data.securityStages);
                }
                setHiDetail(cleanReq);
            }
        } catch (err) {
            setHiDetail(null);
            toast.error(err?.response?.data?.message || 'Could not load health information request detail');
        } finally {
            setHiDetailLoading(false);
        }
    }, [canView, missingSelfPatientLink, queryBaseParams, apiRequestOptions]);

    useEffect(() => {
        if (selectedHiKey) {
            loadHiDetail(selectedHiKey);
        }
    }, [selectedHiKey, loadHiDetail]);

    const toggleHiType = (hiType) => {
        setConsentForm((prev) => {
            const exists = prev.hiTypes.includes(hiType);
            const next = exists ? prev.hiTypes.filter((t) => t !== hiType) : [...prev.hiTypes, hiType];
            return { ...prev, hiTypes: next };
        });
    };

    const toggleAllowInvoice = (checked) => {
        setConsentForm((prev) => ({
            ...prev,
            allowInvoice: Boolean(checked),
            hiTypes: checked ? prev.hiTypes : prev.hiTypes.filter((t) => t !== 'Invoice'),
        }));
    };

    const applyConsentPreset = (presetKey) => {
        const now = new Date();
        setConsentForm((prev) => {
            if (presetKey === 'ALL_8_HI') {
                return { ...prev, allowInvoice: true, hiTypes: [...ALL_HI_TYPE_FILTERS] };
            }
            if (presetKey === 'EXPIRY_5_MIN') {
                return { ...prev, dataEraseAt: toDateTimeLocalValue(new Date(now.getTime() + 5 * 60 * 1000)) };
            }
            if (presetKey === 'TODAY_SO_FAR') {
                const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
                return {
                    ...prev,
                    dateFrom: toDateTimeLocalValue(startOfToday),
                    dateTo: toDateTimeLocalValue(now),
                };
            }
            return prev;
        });
    };

    const toggleRequestedHiType = (hiType) => {
        setHiForm((prev) => {
            const exists = prev.requestedHiTypes.includes(hiType);
            const next = exists
                ? prev.requestedHiTypes.filter((t) => t !== hiType)
                : [...prev.requestedHiTypes, hiType];
            return { ...prev, requestedHiTypes: next };
        });
    };

    const handleCreateConsent = async (e) => {
        e.preventDefault();
        if (!canInitiate) return;
        if (!consentForm.patientId || !consentForm.patientAbhaAddress) {
            toast.error('Patient ID and ABHA Address are required');
            return;
        }
        if (consentForm.hiTypes.length === 0) {
            toast.error('Select at least one HI Type');
            return;
        }
        if (!consentForm.requesterName.trim() || !consentForm.requesterRegNumber.trim()) {
            toast.error('Practitioner Name and NMC / REGNO Registration Number are required');
            return;
        }

        setActionBusy(true);
        try {
            const fromIso = parseDateTimeInputToIso(consentForm.dateFrom, { endOfDayFallback: false, clampToNow: false });
            const toIso = parseDateTimeInputToIso(consentForm.dateTo, { endOfDayFallback: true, clampToNow: true });
            const eraseIso = parseDateTimeInputToIso(consentForm.dataEraseAt, { endOfDayFallback: true, clampToNow: false });
            if (!fromIso || !toIso || !eraseIso) {
                toast.error('Enter valid Date Range and Data Erase At timestamps');
                setActionBusy(false);
                return;
            }
            const res = await abdmM3API.createConsent({
                patientId: consentForm.patientId.trim(),
                patientAbhaAddress: consentForm.patientAbhaAddress.trim(),
                hipId: consentForm.hipId.trim() || undefined,
                allowInvoice: consentForm.allowInvoice,
                purpose: { code: consentForm.purposeCode },
                hiTypes: consentForm.hiTypes,
                requester: {
                    name: consentForm.requesterName.trim(),
                    identifier: {
                        type: consentForm.requesterRegType,
                        value: consentForm.requesterRegNumber.trim(),
                        system: 'https://www.nmc.org.in',
                    },
                },
                permission: {
                    accessMode: consentForm.accessMode,
                    dateRange: { from: fromIso, to: toIso },
                    dataEraseAt: eraseIso,
                    frequency: {
                        unit: consentForm.frequencyUnit,
                        value: Number(consentForm.frequencyValue) || 1,
                        repeats: Number(consentForm.frequencyRepeats) || 0,
                    },
                },
            }, hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {});

            toast.success('HIU Consent Request submitted');
            setShowCreateForm(false);
            await loadAllData();
            if (res?.data?.requestId) {
                setSelectedConsentKey(res.data.requestId);
                await loadConsentDetail(res.data.requestId);
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || err?.message || 'Consent creation failed');
        } finally {
            setActionBusy(false);
        }
    };

    const handleSyncConsent = async (consentKey) => {
        if (!canInitiate || !consentKey) return;

        setActionBusy(true);
        try {
            await abdmM3API.syncConsentStatus(consentKey, hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {});
            toast.success('Consent status sync requested');
            await loadConsentDetail(consentKey);
            await loadAllData();
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Consent status sync failed');
        } finally {
            setActionBusy(false);
        }
    };

    const handleFetchArtefact = async (consentId) => {
        if (!canInitiate || !consentId) return;

        setActionBusy(true);
        try {
            await abdmM3API.fetchArtefact(consentId, hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {});
            toast.success('Consent artefact fetch submitted');
            if (selectedConsentKey) await loadConsentDetail(selectedConsentKey);
            await loadAllData();
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Consent artefact fetch failed');
        } finally {
            setActionBusy(false);
        }
    };

    const prefillHealthInfoFormFromArtefact = (artefact) => {
        setHiSubmitError(null);
        const artFromRaw = artefact?.permission?.dateRange?.from || '';
        const artToRaw = artefact?.permission?.dateRange?.to || '';
        const artToMs = artToRaw ? new Date(artToRaw).getTime() : NaN;
        let prefillFrom = artFromRaw ? toDateTimeLocalValue(artFromRaw, { roundUpMinute: true }) : '';
        const prefillTo = artToRaw ? toDateTimeLocalValue(artToRaw) : '';
        // If rounding `from` up by 1 minute pushed it past `to`, fall back to unrounded local minute cleanly
        if (prefillFrom && !Number.isNaN(artToMs) && new Date(prefillFrom).getTime() > artToMs) {
            prefillFrom = toDateTimeLocalValue(artFromRaw, { roundUpMinute: false });
        }
        setHiForm({
            consentId: artefact?.consentId || '',
            hipId: artefact?.hip?.id || '',
            dateFrom: prefillFrom,
            dateTo: prefillTo,
            requestedHiTypes: Array.isArray(artefact?.hiTypes) ? artefact.hiTypes : [],
            careContextRefsText: Array.isArray(artefact?.careContexts)
                ? artefact.careContexts.map((c) => c.careContextReference).filter(Boolean).join(', ')
                : '',
        });
        setActiveTab('health-info');
    };

    const handleSelectPatientForConsent = (pat) => {
        if (!canInitiate || !pat?._id) return;
        setPickedPatient(pat);
        setConsentForm((prev) => ({
            ...prev,
            patientId: String(pat._id),
            patientAbhaAddress: pat.abhaAddress || '',
        }));
        setShowCreateForm(true);
        setActiveTab('consents');
    };

    const handleSelectPatientForHiRequest = (pat) => {
        if (!canInitiate || !pat?._id) return;
        setPickedPatient(pat);
        const matchingArt = activeGrantedArtefacts.find((a) => String(a.patientId || '') === String(pat._id));
        if (matchingArt) {
            prefillHealthInfoFormFromArtefact(matchingArt);
        } else {
            setActiveTab('health-info');
        }
    };

    const handleSubmitHealthInfoRequest = async (e) => {
        e.preventDefault();
        if (!canInitiate) return;
        setHiSubmitError(null);
        if (!hiForm.consentId.trim()) {
            toast.error('Consent ID (Artefact ID) is required');
            return;
        }

        const selectedArtefact = artefactByConsentId.get(hiForm.consentId.trim()) || null;
        const availableHiTypes = (selectedArtefact && Array.isArray(selectedArtefact.hiTypes) && selectedArtefact.hiTypes.length > 0)
            ? selectedArtefact.hiTypes
            : [];
        if (availableHiTypes.length > 0 && (!Array.isArray(hiForm.requestedHiTypes) || hiForm.requestedHiTypes.length === 0)) {
            toast.error('Select at least one Requested HI Type');
            return;
        }

        setActionBusy(true);
        try {
            let resolvedRange;
            if (hiForm.dateFrom && hiForm.dateTo) {
                let fromIso = parseDateTimeInputToIso(hiForm.dateFrom, { endOfDayFallback: false, clampToNow: false });
                const toIso = parseDateTimeInputToIso(hiForm.dateTo, { endOfDayFallback: true, clampToNow: false });
                const artFromMs = selectedArtefact?.permission?.dateRange?.from
                    ? new Date(selectedArtefact.permission.dateRange.from).getTime()
                    : NaN;
                const parsedFromMs = fromIso ? new Date(fromIso).getTime() : NaN;
                const parsedToMs = toIso ? new Date(toIso).getTime() : NaN;
                if (
                    !Number.isNaN(artFromMs) &&
                    !Number.isNaN(parsedFromMs) &&
                    parsedFromMs < artFromMs &&
                    (artFromMs - parsedFromMs) < 60000 &&
                    (Number.isNaN(parsedToMs) || artFromMs <= parsedToMs)
                ) {
                    fromIso = new Date(artFromMs).toISOString();
                }
                resolvedRange = { from: fromIso, to: toIso };
            }
            const payload = {
                consentId: hiForm.consentId.trim(),
                hipId: hiForm.hipId.trim() || undefined,
                requestedHiTypes: hiForm.requestedHiTypes.length > 0 ? hiForm.requestedHiTypes : undefined,
                dateRange: resolvedRange,
                careContextReferences: hiForm.careContextRefsText
                    ? hiForm.careContextRefsText.split(',').map((s) => s.trim()).filter(Boolean)
                    : undefined,
            };

            const res = await abdmM3API.requestHealthInfo(payload, hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {});
            toast.success('Health Information request submitted');
            await loadAllData();
            if (res?.data?.requestId) {
                setSelectedHiKey(res.data.requestId);
                await loadHiDetail(res.data.requestId);
            }
        } catch (err) {
            const errData = err?.response?.data;
            if (err?.response?.status === 503 && errData?.code === 'M3E_CRYPTO_BLOCKED') {
                setFideliusBlockedByServer(true);
            }
            const errMsg = errData?.message || err?.message || 'Health information request blocked';
            setHiSubmitError({
                code: errData?.code || `HTTP_${err?.response?.status || 500}`,
                message: errMsg,
            });
            toast.error(errMsg);
        } finally {
            setActionBusy(false);
        }
    };

    const handlePrepareReceipt = async (transactionId) => {
        if (!canInitiate || !transactionId) return;

        setActionBusy(true);
        try {
            const res = await abdmM3API.prepareReceipt(transactionId, hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {});
            const sessionSt = res?.data?.notification?.statusNotification?.sessionStatus || 'READY';
            toast.success(`Receipt notification ready (${sessionSt})`);
        } catch (err) {
            const errData = err?.response?.data;
            if (err?.response?.status === 503 && errData?.code === 'M3E_RECEIPT_NOT_AUTHORIZED') {
                setFideliusBlockedByServer(true);
            }
            toast.error(errData?.message || 'Receipt notification preparation blocked');
        } finally {
            setActionBusy(false);
        }
    };

    const handleCompleteOrRetryTransfer = async (hiReqDoc) => {
        const txnId = hiReqDoc?.transactionId;
        const gate = canTriggerCompletionOrRetry(hiReqDoc, { canInitiate, fideliusReady });
        if (!gate.allowed || !txnId) {
            toast.error(gate.reason || 'Completion is not permitted for this transfer');
            return;
        }
        const corrCheck = validateCorrelationUuid(correlationIdInput);
        if (!corrCheck.valid) {
            toast.error(corrCheck.error);
            return;
        }

        const isRetry = gate.mode === 'RETRY';
        const confirmed = await confirmToast(
            isRetry
                ? `Retry dispatching ABDM HIE-CM v3 receipt notification for transaction ${txnId}? The existing receiptRequestId will be preserved cleanly.`
                : `Validate all staged FHIR R4 bundles, persist clinical records encrypted at rest, and dispatch ABDM receipt notification for transaction ${txnId}?`,
            {
                title: isRetry ? 'Retry Receipt Notification' : 'Complete Transfer & Dispatch Receipt',
                confirmText: isRetry ? 'Retry Dispatch' : 'Validate & Complete',
                cancelText: 'Cancel',
                danger: false,
            }
        );
        if (!confirmed) return;

        setActionBusy(true);
        try {
            const body = corrCheck.value ? { correlationId: corrCheck.value } : {};
            const res = await abdmM3API.completeHealthInfoTransfer(
                txnId,
                body,
                hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {}
            );
            const data = res?.data || {};
            if (data.idempotent || data.duplicate) {
                toast.success(`Receipt already dispatched (${data.status})`);
            } else {
                toast.success(`Transfer ${data.status || 'COMPLETED'}: ${data.persistedCount || 0} record(s) persisted`);
            }
            setCorrelationIdInput('');
            await loadAllData();
            if (selectedHiKey) await loadHiDetail(selectedHiKey);
        } catch (err) {
            const errData = err?.response?.data;
            if (err?.response?.status === 503 && errData?.code === 'M3E_RECEIPT_NOT_AUTHORIZED') {
                setFideliusBlockedByServer(true);
            }
            toast.error(errData?.message || err?.message || 'Completion / receipt notification failed');
            await loadAllData();
            if (selectedHiKey) await loadHiDetail(selectedHiKey);
        } finally {
            setActionBusy(false);
        }
    };

    const handleOpenRecordViewer = async (rec, { inlineOnly = false } = {}) => {
        const recId = rec?._id || rec?.id;
        if (!recId) return;
        if (!inlineOnly) {
            setViewerOpen(true);
        }
        setViewerError('');
        setViewerDetail(null);

        if (!canDecrypt) {
            return;
        }
        if (!rec.accessible || rec.expired || rec.consentValid === false || rec.purgedAt) {
            setViewerDetail({ record: sanitizeRecordSummaryForUi(rec, { artefactByConsentId }), accessType: 'VIEW', fhirBundle: null });
            return;
        }

        setViewerLoading(true);
        try {
            const res = await abdmM3API.getRecordDetail(recId, {
                ...queryBaseParams,
                mode: 'VIEW',
            }, apiRequestOptions);
            if (res?.success && res?.data) {
                setViewerDetail(sanitizeRecordDetailForUi(res.data, { artefactByConsentId }));
            } else {
                setViewerError('Retrieved clinical record payload unavailable');
            }
        } catch (err) {
            setViewerDetail(null);
            const msg = err?.response?.data?.message || err?.message || 'Unable to decrypt retrieved clinical record';
            setViewerError(msg);
            toast.error(msg);
            // Re-sync records list immediately on 403/410 revocation/expiry response
            if ([403, 404, 410].includes(err?.response?.status)) {
                loadAllData();
            }
        } finally {
            setViewerLoading(false);
        }
    };

    const handleDownloadRecordJson = async (recordId) => {
        if (!recordId || !canDecrypt) return;
        const listRec = records.find((r) => String(r._id || r.id) === String(recordId));
        const art = listRec?.consentId ? artefactByConsentId.get(String(listRec.consentId)) : null;
        const dlCheck = canDownloadRecord(listRec, art, { canDecrypt, fideliusReady });
        if (!dlCheck.allowed) {
            toast.error(dlCheck.reason || 'Download not permitted by consent');
            return;
        }

        setViewerDownloading(true);
        try {
            const res = await abdmM3API.getRecordDetail(recordId, {
                ...queryBaseParams,
                mode: 'DOWNLOAD',
            }, apiRequestOptions);
            const safeData = sanitizeRecordDetailForUi(res?.data, { artefactByConsentId });
            if (!safeData?.fhirBundle) {
                toast.error('No downloadable FHIR bundle returned');
                return;
            }
            const blob = new Blob([JSON.stringify(safeData.fhirBundle, null, 2)], { type: 'application/fhir+json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const cleanType = String(safeData.record?.hiType || 'ABDMRecord').replace(/[^a-z0-9_-]/gi, '_');
            a.href = url;
            a.download = `${cleanType}_${String(recordId).slice(-8)}.fhir.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            toast.success('Verified FHIR R4 Bundle downloaded');
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Download blocked by consent / retention policy');
            if ([403, 410].includes(err?.response?.status)) {
                setViewerDetail(null);
                loadAllData();
            }
        } finally {
            setViewerDownloading(false);
        }
    };

    const handlePurgeExpiredRecords = async () => {
        if (!canPurge) return;
        const confirmed = await confirmToast(
            'Permanently purge all expired (dataEraseAt elapsed) or consent-revoked FHIR bundles in this tenant? This action cannot be undone.',
            {
                title: 'Purge Expired & Revoked Clinical Bundles',
                confirmText: 'Purge Now',
                cancelText: 'Cancel',
                danger: true,
            }
        );
        if (!confirmed) return;

        setActionBusy(true);
        try {
            const res = await abdmM3API.purgeExpiredRecords(hospitalIdOverride ? { hospitalId: hospitalIdOverride } : {});
            const count = res?.data?.purgedCount ?? 0;
            toast.success(`Purged ${count} expired or consent-revoked record(s)`);
            await loadAllData();
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Purge failed');
        } finally {
            setActionBusy(false);
        }
    };

    // Derived overview KPIs
    const metrics = useMemo(() => computeHiuOverviewMetrics({
        consents,
        artefacts,
        hiRequests,
        records,
    }), [consents, artefacts, hiRequests, records]);

    // Filtered + paginated lists
    const filteredConsents = useMemo(() => {
        const q = consentSearch.trim().toLowerCase();
        const fromMs = consentDateFrom ? new Date(`${consentDateFrom}T00:00:00.000Z`).getTime() : NaN;
        const toMs = consentDateTo ? new Date(`${consentDateTo}T23:59:59.999Z`).getTime() : NaN;
        return consents.filter((c) => {
            const st = String(c.status || '').toUpperCase();
            if (consentStatusFilter === 'GRANTED' && st !== 'GRANTED') return false;
            if (consentStatusFilter === 'PENDING' && !['INITIATED', 'REQUESTED'].includes(st)) return false;
            if (consentStatusFilter === 'INACTIVE' && !['REVOKED', 'EXPIRED', 'DENIED', 'FAILED'].includes(st)) return false;
            if (consentPurposeFilter !== 'ALL' && String(c.purpose?.code || '').toUpperCase() !== consentPurposeFilter) return false;
            const cMs = c.createdAt ? new Date(c.createdAt).getTime() : NaN;
            if (!Number.isNaN(fromMs) && !Number.isNaN(cMs) && cMs < fromMs) return false;
            if (!Number.isNaN(toMs) && !Number.isNaN(cMs) && cMs > toMs) return false;
            if (!q) return true;
            const hay = [
                c.consentRequestId,
                c.requestId,
                c.patientSummary?.name,
                c.patientSummary?.mrn,
                c.patientAbhaAddressMasked,
                c.patientAbhaAddress,
                c.hipId,
                c.purpose?.code,
                ...(c.hiTypes || []),
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [consents, consentSearch, consentStatusFilter, consentPurposeFilter, consentDateFrom, consentDateTo]);

    const consentTotalPages = Math.max(1, Math.ceil(filteredConsents.length / LIST_PAGE_SIZE));
    const pagedConsents = useMemo(() => {
        const p = Math.min(consentPage, consentTotalPages);
        return filteredConsents.slice((p - 1) * LIST_PAGE_SIZE, p * LIST_PAGE_SIZE);
    }, [filteredConsents, consentPage, consentTotalPages]);

    const filteredHiRequests = useMemo(() => {
        const q = hiSearch.trim().toLowerCase();
        return hiRequests.filter((r) => {
            const st = String(r.status || '').toUpperCase();
            const rs = String(r.receiptStatus || 'NOT_SENT').toUpperCase();
            if (hiFilter === 'ATTENTION' && !(['FAILED', 'EXPIRED', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED', 'RECEIVED'].includes(st) || rs === 'PENDING_RETRY' || rs === 'PERMANENT_FAILED')) {
                return false;
            }
            if (hiFilter === 'COMPLETED' && st !== 'COMPLETED') return false;
            if (hiFilter === 'RETRYABLE' && !(['RECEIVED', 'PARTIAL_RECEIVED'].includes(st) && !r.receiptSentAt && rs === 'PENDING_RETRY')) return false;
            if (!q) return true;
            const hay = [r.transactionId, r.requestId, r.consentId, r.hipId, r.patientSummary?.name, r.status, r.receiptStatus, r.errorCode].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [hiRequests, hiSearch, hiFilter]);

    const hiTotalPages = Math.max(1, Math.ceil(filteredHiRequests.length / LIST_PAGE_SIZE));
    const pagedHiRequests = useMemo(() => {
        const p = Math.min(hiPage, hiTotalPages);
        return filteredHiRequests.slice((p - 1) * LIST_PAGE_SIZE, p * LIST_PAGE_SIZE);
    }, [filteredHiRequests, hiPage, hiTotalPages]);

    const filteredRecords = useMemo(() => {
        const q = recordSearch.trim().toLowerCase();
        const hipQ = recordHipFilter.trim().toLowerCase();
        return records.filter((rec) => {
            if (recordTxnFilter && String(rec.transactionId || '') !== recordTxnFilter) return false;
            if (recordHiTypeFilter !== 'ALL' && rec.hiType !== recordHiTypeFilter) return false;
            if (recordValidationFilter !== 'ALL' && String(rec.validationStatus || '').toUpperCase() !== recordValidationFilter) return false;
            if (recordAccessFilter === 'ACCESSIBLE' && !rec.accessible) return false;
            if (recordAccessFilter === 'REDACTED' && rec.accessible) return false;
            if (hipQ) {
                const hipHay = `${rec.sourceHipId || ''} ${rec.sourceHipName || ''}`.toLowerCase();
                if (!hipHay.includes(hipQ)) return false;
            }
            if (!q) return true;
            const hay = [
                rec.accessible ? rec.summary?.title : 'redacted',
                rec.accessible ? rec.summary?.authorName : '',
                rec.accessible ? rec.summary?.encounterType : '',
                rec.accessible ? rec.patientSummary?.name : '',
                rec.hiType,
                rec.sourceHipName,
                rec.sourceHipId,
                rec.careContextReference,
                rec.transactionId,
                rec.consentId,
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [records, recordSearch, recordHiTypeFilter, recordValidationFilter, recordHipFilter, recordAccessFilter, recordTxnFilter]);

    const recordTotalPages = Math.max(1, Math.ceil(filteredRecords.length / LIST_PAGE_SIZE));
    const pagedRecords = useMemo(() => {
        const p = Math.min(recordPage, recordTotalPages);
        return filteredRecords.slice((p - 1) * LIST_PAGE_SIZE, p * LIST_PAGE_SIZE);
    }, [filteredRecords, recordPage, recordTotalPages]);

    const filteredAuditEvents = useMemo(() => {
        const q = auditSearch.trim().toLowerCase();
        const actQ = auditActionFilter.trim().toLowerCase();
        const fromMs = auditDateFrom ? new Date(`${auditDateFrom}T00:00:00.000Z`).getTime() : NaN;
        const toMs = auditDateTo ? new Date(`${auditDateTo}T23:59:59.999Z`).getTime() : NaN;
        return auditEvents.filter((ev) => {
            if (auditOutcomeFilter !== 'ALL' && String(ev.outcome || '').toUpperCase() !== auditOutcomeFilter) return false;
            if (actQ && !String(ev.action || '').toLowerCase().includes(actQ)) return false;
            const evMs = (ev.occurredAt || ev.createdAt) ? new Date(ev.occurredAt || ev.createdAt).getTime() : NaN;
            if (!Number.isNaN(fromMs) && !Number.isNaN(evMs) && evMs < fromMs) return false;
            if (!Number.isNaN(toMs) && !Number.isNaN(evMs) && evMs > toMs) return false;
            if (!q) return true;
            const hay = [ev.action, ev.outcome, ev.actorRole, ev.reason, ev.consentRequestId, ev.consentId, ev.transactionId].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [auditEvents, auditSearch, auditOutcomeFilter, auditActionFilter, auditDateFrom, auditDateTo]);

    const auditTotalPages = Math.max(1, Math.ceil(filteredAuditEvents.length / LIST_PAGE_SIZE));
    const pagedAuditEvents = useMemo(() => {
        const p = Math.min(auditPage, auditTotalPages);
        return filteredAuditEvents.slice((p - 1) * LIST_PAGE_SIZE, p * LIST_PAGE_SIZE);
    }, [filteredAuditEvents, auditPage, auditTotalPages]);

    const activeGrantedArtefacts = useMemo(() => {
        const nowMs = Date.now();
        return artefacts.filter((a) => {
            const eraseMs = a?.permission?.dataEraseAt ? new Date(a.permission.dataEraseAt).getTime() : NaN;
            return a.status === 'GRANTED' && !a.revokedAt && !a.supersededByConsentId && (Number.isNaN(eraseMs) || eraseMs > nowMs);
        });
    }, [artefacts]);

    const hasInFlightActivity = useMemo(() => {
        const hasPendingConsent = consents.some((c) => ['INITIATED', 'REQUESTED'].includes(String(c?.status || '').toUpperCase()));
        const hasActiveHi = hiRequests.some((r) => ['INITIATED', 'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'PARTIAL_RECEIVED'].includes(String(r?.status || '').toUpperCase()));
        return hasPendingConsent || hasActiveHi;
    }, [consents, hiRequests]);

    useEffect(() => {
        if (!autoRefreshEnabled || !hasInFlightActivity || !canView || missingSelfPatientLink) return undefined;
        const timer = setInterval(() => {
            loadAllData().catch(() => {});
        }, 8000);
        return () => clearInterval(timer);
    }, [autoRefreshEnabled, hasInFlightActivity, canView, missingSelfPatientLink, loadAllData]);

    if (!canView) {
        if (compact) return null;
        return (
            <section className="abdm-m3-wrap" data-testid="abdm-hiu-unauthorized">
                <div className="abdm-m3-banner abdm-m3-banner-error">
                    <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                    <div>
                        <strong>403 Unauthorized — ABDM HIU Access Denied:</strong>{' '}
                        Your account role is not authorized to view or manage ABDM HIE-CM v3 HIU consents or health records.
                    </div>
                </div>
            </section>
        );
    }

    const viewerGoverningArtefact = viewerDetail?.record?.consentId
        ? artefactByConsentId.get(String(viewerDetail.record.consentId)) || null
        : null;

    const handleOverviewNavigate = (tab, presetFilter = '') => {
        setActiveTab(tab);
        if (tab === 'consents' && presetFilter) {
            setConsentStatusFilter(presetFilter);
            setConsentPage(1);
        }
        if (tab === 'health-info' && presetFilter) {
            setHiFilter(presetFilter);
            setHiPage(1);
        }
    };

    const platformNeedsFacilitySelection = Boolean(
        roleProfile.isPlatformAdmin && !OBJECT_ID_REGEX.test(String(hospitalIdOverride || '').trim())
    );
    const isM3Disabled = Boolean(m3DisabledInfo && m3DisabledInfo.runtimeActive === false);
    const resolvedFacility = m3Status?.facility || readiness?.facility || null;

    return (
        <section className={`abdm-m3-wrap ${compact ? 'compact' : ''}`} data-testid="abdm-hiu-dashboard">
            <div className="abdm-m3-header">
                <div className="abdm-m3-title-group">
                    <div className="abdm-m3-icon-box">
                        <FiShield />
                    </div>
                    <div>
                        <h3 className="abdm-m3-title">ABDM HIE-CM v3 — HIU Dashboard &amp; Clinical Health Information Viewer</h3>
                        <p className="abdm-m3-subtitle">
                            {patient?.name
                                ? `Patient Scope: ${patient.name}${patient?.abdm?.abhaAddress ? ` • ${maskAbhaDisplay(patient.abdm.abhaAddress)}` : ''}`
                                : isPatientRole
                                    ? 'My External ABDM Health Information Consents & Retrieved Records (Self-Only)'
                                    : resolvedFacility
                                        ? `${resolvedFacility.name} (${String(resolvedFacility.facilityType || 'hospital').toUpperCase()}) • HIP: ${resolvedFacility.hipId || 'Unregistered'}`
                                        : 'Tenant-scoped Consent Orchestration, Data-Flow Completion & FHIR R4 Viewer'}
                        </p>
                    </div>
                </div>

                <div className="abdm-m3-header-actions">
                    {canInitiate && (
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-primary"
                            disabled={isM3Disabled || platformNeedsFacilitySelection}
                            title={isM3Disabled ? 'Enable ABDM_M3_ENABLED=true before initiating consents' : (platformNeedsFacilitySelection ? 'Select a facility first' : undefined)}
                            onClick={() => {
                                setActiveTab('consents');
                                setShowCreateForm((prev) => !prev);
                            }}
                        >
                            <FiPlus /> {showCreateForm ? 'Close Consent Form' : 'New Consent Request'}
                        </button>
                    )}
                    <button
                        type="button"
                        className={`abdm-m3-btn ${autoRefreshEnabled ? 'abdm-m3-btn-outline' : 'abdm-m3-btn-secondary'}`}
                        onClick={() => setAutoRefreshEnabled((v) => !v)}
                        title="Automatically polls every 8s while waiting for PHR consent approval or HIP data push"
                    >
                        {autoRefreshEnabled ? (hasInFlightActivity ? 'Auto-Sync: ON (Active)' : 'Auto-Sync: Standby') : 'Auto-Sync: OFF'}
                    </button>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-secondary"
                        onClick={loadAllData}
                        disabled={loading || missingSelfPatientLink}
                    >
                        <FiRefreshCw /> {loading ? 'Refreshing...' : 'Refresh'}
                    </button>
                </div>
            </div>

            {resolvedFacility && !isPatientRole && (
                <div className="abdm-m3-banner abdm-m3-banner-info" data-testid="abdm-hiu-facility-context">
                    <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                        <strong>Active Facility Context:</strong> {resolvedFacility.name} ({String(resolvedFacility.facilityType || 'hospital').toUpperCase()}) •{' '}
                        HIP ID: <span className="abdm-m3-mono">{resolvedFacility.hipId || 'Not Registered'}</span> •{' '}
                        HIU ID: <span className="abdm-m3-mono">{resolvedFacility.hiuId || (m3Status?.hiuIdConfigured ? `Configured (${m3Status.hiuIdSource})` : 'Not Configured')}</span> •{' '}
                        Registration: <strong>{resolvedFacility.registrationStatus || (resolvedFacility.abdmEnabled ? 'REGISTERED' : 'NOT_REGISTERED')}</strong> •{' '}
                        Last Updated: <strong>{lastUpdatedAt ? formatDateTime(lastUpdatedAt) : 'Syncing...'}</strong>
                    </span>
                </div>
            )}

            {resolvedFacility && !isPatientRole && !isM3Disabled && !resolvedFacility.hiuId && !m3Status?.hiuIdConfigured && (
                <div className="abdm-m3-banner abdm-m3-banner-warn" data-testid="abdm-hiu-missing-id-warning">
                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                        <strong>Facility HIU Configuration Warning:</strong> HIU ID is not configured for{' '}
                        <strong>{resolvedFacility.name}</strong>. Please ask your Super Admin to map and verify this facility&apos;s HIU ID in Operational Readiness before initiating live ABDM consent requests.
                    </span>
                </div>
            )}

            {platformNeedsFacilitySelection && (
                <div className="abdm-m3-card" data-testid="m3-platform-select-prompt" style={{ marginBottom: 14, background: '#f8fafc', borderColor: '#bfdbfe' }}>
                    <strong style={{ fontSize: '0.94rem', color: '#0f172a', display: 'block', marginBottom: 6 }}>
                        Select a Hospital or Clinic Above to Open Its M3 HIU Workspace
                    </strong>
                    <div style={{ fontSize: '0.82rem', color: '#475569' }}>
                        Platform administrators must select an authorized facility from the database directory before viewing tenant consents, patients, health information requests, or FHIR records.
                    </div>
                </div>
            )}

            {isM3Disabled && (
                <div className="abdm-m3-card" data-testid="abdm-m3-disabled-card" style={{ marginBottom: 14, borderColor: '#f59e0b', background: '#fffbeb' }}>
                    <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                        <strong style={{ fontSize: '0.94rem', color: '#92400e', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <FiAlertTriangle /> ABDM M3 HIU Workflows Are Disabled in This Environment
                        </strong>
                        <span className="abdm-m3-badge abdm-m3-badge-danger">ABDM_M3_ENABLED = FALSE</span>
                    </div>
                    <p style={{ margin: '0 0 10px', fontSize: '0.82rem', color: '#78350f', lineHeight: 1.45 }}>
                        {m3DisabledInfo?.message || 'ABDM M3 HIU workflows are disabled in this environment (set ABDM_M3_ENABLED=true).'} Operational KPIs and clinical workflows are hidden so unconfigured zero counts are not mistaken for empty patient history.
                    </p>
                    {m3DisabledInfo?.prerequisiteChecks && (
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8, marginBottom: 10 }}>
                            {Object.values(m3DisabledInfo.prerequisiteChecks).map((chk) => (
                                <div
                                    key={chk.key}
                                    style={{
                                        padding: '8px 10px',
                                        borderRadius: 8,
                                        background: '#ffffff',
                                        border: `1px solid ${chk.status === 'PASS' ? '#86efac' : (chk.status === 'WARN' ? '#fcd34d' : '#fca5a5')}`,
                                        fontSize: '0.78rem',
                                    }}
                                >
                                    <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5, marginBottom: 2 }}>
                                        {chk.status === 'PASS' ? <FiCheckCircle color="#16a34a" /> : (chk.status === 'WARN' ? <FiAlertTriangle color="#d97706" /> : <FiXCircle color="#dc2626" />)}
                                        <span>{chk.label}</span>
                                    </div>
                                    <div style={{ color: '#475569' }}>{chk.detail}</div>
                                </div>
                            ))}
                        </div>
                    )}
                    <div style={{ fontSize: '0.8rem', color: '#78350f', fontWeight: 600 }}>
                        {roleProfile.isPlatformAdmin
                            ? 'Super Admin Action: Configure ABDM_M3_ENABLED=true and resolve every failed prerequisite check above on the API server.'
                            : roleProfile.isHospitalAdmin
                                ? 'Hospital Admin Action: Check Operational Readiness for facility HIP/HIU details and request M3 activation from the Platform Super Admin.'
                                : 'Clinical Notice: Contact your Hospital or Platform Administrator to enable M3 HIU workflows and verify HIU/Fidelius prerequisites.'}
                    </div>
                </div>
            )}

            {missingSelfPatientLink && (
                <div className="abdm-m3-banner abdm-m3-banner-info">
                    <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                        Your Patient Portal login is not yet linked to a registered hospital profile ID (`linkedPatientProfileId`). External ABDM HIU records will appear once hospital linking completes.
                    </span>
                </div>
            )}

            {!fideliusReady && (
                <div className="abdm-m3-banner abdm-m3-banner-warn" data-testid="abdm-hiu-fidelius-blocked">
                    <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                    <div>
                        <strong>M3-E Cryptography Fail-Closed on Server:</strong>{' '}
                        Consent creation, sync, and artefact fetching remain active. Outbound health-information requests and completion dispatches fail closed until verified Fidelius configuration is active.
                    </div>
                </div>
            )}

            {!canDecrypt && !isPatientRole && (
                <div className="abdm-m3-banner abdm-m3-banner-info" data-testid="abdm-hiu-admin-clinical-restriction">
                    <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                        <strong>Governance / Summary-Only Role Mode:</strong>{' '}
                        Hospital &amp; clinic administrators can orchestrate consents, inspect readiness/audit logs, and purge expired bundles, while decrypted clinical FHIR payloads remain restricted to clinical practitioners (`DECRYPT_FHIR`).
                    </span>
                </div>
            )}

            {errorMsg && (
                <div className="abdm-m3-banner abdm-m3-banner-error" data-testid="abdm-hiu-error-banner" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <FiAlertTriangle style={{ flexShrink: 0 }} />
                        <span>{errorMsg}</span>
                    </div>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                        onClick={loadAllData}
                        disabled={loading}
                    >
                        <FiRefreshCw /> Retry
                    </button>
                </div>
            )}

            {(paginationTotals.consentsMore || paginationTotals.hiMore || paginationTotals.recordsMore || paginationTotals.auditMore) && (
                <div className="abdm-m3-banner abdm-m3-banner-info" data-testid="m3-pagination-more-banner">
                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>Showing latest 1,500 records per category. Use search filters to narrow older items.</span>
                </div>
            )}

            {(() => {
                const showOperationalTabs = !isM3Disabled && !platformNeedsFacilitySelection;
                const navItems = [
                    ...(showOperationalTabs ? [
                        { id: 'overview', label: 'Overview', group: 'Workspace', icon: <FiGrid /> },
                        { id: 'consents', label: 'Consent Management', count: consents.length, group: 'Workspace', icon: <FiFileText /> },
                        ...(!isPatientRole && !clinicalPatientOnly ? [{ id: 'patients', label: 'Patient Search', group: 'Workspace', icon: <FiUsers /> }] : []),
                        { id: 'health-info', label: 'Health Info Requests', count: hiRequests.length, group: 'Clinical Exchange', icon: <FiActivity /> },
                        { id: 'records', label: 'Received Records', count: records.length, group: 'Clinical Exchange', icon: <FiFolder /> },
                        { id: 'viewer', label: 'Health Info Viewer', group: 'Clinical Exchange', icon: <FiEye /> },
                        { id: 'monitoring', label: clinicalPatientOnly ? 'Transfer Monitor' : 'Data Exchange Monitor', group: 'Operations', icon: <FiServer /> },
                    ] : []),
                    ...(canInspectAudit && !clinicalPatientOnly ? [
                        ...(showOperationalTabs ? [{ id: 'audit', label: 'Audit & Readiness', count: auditEvents.length, group: 'Operations', icon: <FiList /> }] : []),
                        { id: 'config', label: 'Configuration', group: 'Operations', icon: <FiSettings /> },
                    ] : []),
                ];
                if (navItems.length === 0) return null;
                const effectiveTab = navItems.some((n) => n.id === activeTab) ? activeTab : navItems[0].id;

                const renderNavButtons = (vertical = false) => {
                    if (!vertical) {
                        return (
                            <div className="abdm-m3-tabs" role="tablist">
                                {navItems.map((item) => (
                                    <button
                                        key={item.id}
                                        type="button"
                                        role="tab"
                                        aria-selected={effectiveTab === item.id}
                                        className={`abdm-m3-tab-btn ${effectiveTab === item.id ? 'active' : ''}`}
                                        onClick={() => setActiveTab(item.id)}
                                    >
                                        {item.icon} {item.label}
                                        {item.count !== undefined && (
                                            <span className="abdm-m3-count-pill">{item.count}</span>
                                        )}
                                    </button>
                                ))}
                            </div>
                        );
                    }

                    const groups = Array.from(new Set(navItems.map((n) => n.group)));
                    return (
                        <nav className="abdm-m3-sidebar" aria-label="ABDM M3 HIU Sections">
                            {groups.map((grp) => (
                                <React.Fragment key={grp}>
                                    <div className="abdm-m3-nav-group-label">{grp}</div>
                                    {navItems.filter((n) => n.group === grp).map((item) => (
                                        <button
                                            key={item.id}
                                            type="button"
                                            className={`abdm-m3-nav-item ${effectiveTab === item.id ? 'active' : ''}`}
                                            onClick={() => setActiveTab(item.id)}
                                        >
                                            <span className="abdm-m3-nav-item-left">
                                                {item.icon}
                                                <span>{item.label}</span>
                                            </span>
                                            {item.count !== undefined && (
                                                <span className="abdm-m3-count-pill">{item.count}</span>
                                            )}
                                        </button>
                                    ))}
                                </React.Fragment>
                            ))}
                        </nav>
                    );
                };

                return (
                    <div className={compact ? '' : 'abdm-m3-shell'}>
                        {!compact ? renderNavButtons(true) : null}
                        <div className="abdm-m3-main">
                            {compact ? renderNavButtons(false) : null}

                            {/* ======================== 1. OVERVIEW ======================== */}
                            {showOperationalTabs && effectiveTab === 'overview' && (
                                <AbdmHiuOverviewPanel
                                    metrics={metrics}
                                    overviewData={overviewData}
                                    overviewLoading={overviewLoading}
                                    overviewError={overviewError}
                                    dateRangeFilter={dateRangeFilter}
                                    onChangeDateRangeFilter={handleChangeDateRangeFilter}
                                    customDateFrom={customDateFrom}
                                    customDateTo={customDateTo}
                                    onChangeCustomDateFrom={(val) => {
                                        setCustomDateFrom(val);
                                        overviewFilterRef.current = { ...overviewFilterRef.current, from: val };
                                    }}
                                    onChangeCustomDateTo={(val) => {
                                        setCustomDateTo(val);
                                        overviewFilterRef.current = { ...overviewFilterRef.current, to: val };
                                    }}
                                    onApplyCustomDateRange={() => loadOverviewStats('custom', customDateFrom, customDateTo)}
                                    onRefreshOverview={() => loadOverviewStats(dateRangeFilter, customDateFrom, customDateTo)}
                                    hiRequests={hiRequests}
                                    records={records}
                                    consents={consents}
                                    fideliusReady={fideliusReady}
                                    canDecrypt={canDecrypt}
                                    canInitiate={canInitiate}
                                    formatDateTime={formatDateTime}
                                    statusBadgeClass={statusBadgeClass}
                                    onNavigateTab={handleOverviewNavigate}
                                    onSelectHiRequest={(req) => {
                                        const k = typeof req === 'string' ? req : (req?.requestId || req?.transactionId || req?._id || '');
                                        setSelectedHiKey(k);
                                        setActiveTab('monitoring');
                                    }}
                                    onSelectConsent={(c) => {
                                        const k = typeof c === 'string' ? c : (c?.consentRequestId || c?.requestId || c?._id || '');
                                        setSelectedConsentKey(k);
                                        setActiveTab('consents');
                                    }}
                                    onOpenRecord={(recOrId) => {
                                        const rec = typeof recOrId === 'string'
                                            ? records.find((r) => String(r._id || r.id) === recOrId) || { _id: recOrId, accessible: true }
                                            : recOrId;
                                        setActiveTab('records');
                                        handleOpenRecordViewer(rec);
                                    }}
                                />
                            )}

                            {/* ======================== 2. CONSENT MANAGEMENT ======================== */}
                            {showOperationalTabs && effectiveTab === 'consents' && (
                                <AbdmHiuConsentsPanel
                                    patient={activePatientContext}
                                    canInitiate={canInitiate}
                                    showCreateForm={showCreateForm}
                                    setShowCreateForm={setShowCreateForm}
                                    consentForm={consentForm}
                                    setConsentForm={setConsentForm}
                                    handleCreateConsent={handleCreateConsent}
                                    actionBusy={actionBusy}
                                    PURPOSE_OPTIONS={PURPOSE_OPTIONS}
                                    ACCESS_MODES={ACCESS_MODES}
                                    FREQUENCY_UNITS={FREQUENCY_UNITS}
                                    ALL_HI_TYPE_FILTERS={ALL_HI_TYPE_FILTERS}
                                    CLINICAL_HI_TYPES={CLINICAL_HI_TYPES}
                                    toggleAllowInvoice={toggleAllowInvoice}
                                    toggleHiType={toggleHiType}
                                    applyConsentPreset={applyConsentPreset}
                                    consentSearch={consentSearch}
                                    setConsentSearch={setConsentSearch}
                                    consentStatusFilter={consentStatusFilter}
                                    setConsentStatusFilter={setConsentStatusFilter}
                                    consentPurposeFilter={consentPurposeFilter}
                                    setConsentPurposeFilter={setConsentPurposeFilter}
                                    consentDateFrom={consentDateFrom}
                                    setConsentDateFrom={setConsentDateFrom}
                                    consentDateTo={consentDateTo}
                                    setConsentDateTo={setConsentDateTo}
                                    setConsentPage={setConsentPage}
                                    consentPage={consentPage}
                                    consentTotalPages={consentTotalPages}
                                    pagedConsents={pagedConsents}
                                    loading={loading}
                                    selectedConsentKey={selectedConsentKey}
                                    setSelectedConsentKey={setSelectedConsentKey}
                                    detailLoading={detailLoading}
                                    consentDetail={consentDetail}
                                    handleSyncConsent={handleSyncConsent}
                                    handleFetchArtefact={handleFetchArtefact}
                                    prefillHealthInfoFormFromArtefact={prefillHealthInfoFormFromArtefact}
                                    formatDateTime={formatDateTime}
                                    statusBadgeClass={statusBadgeClass}
                                />
                            )}

                            {/* ======================== 3. PATIENT SEARCH ======================== */}
                            {showOperationalTabs && effectiveTab === 'patients' && !isPatientRole && (
                                <AbdmHiuPatientSearchPanel
                                    hospitalIdOverride={hospitalIdOverride}
                                    apiRequestOptions={apiRequestOptions}
                                    canInitiate={canInitiate}
                                    onSelectPatientForConsent={handleSelectPatientForConsent}
                                    onSelectPatientForHiRequest={handleSelectPatientForHiRequest}
                                    statusBadgeClass={statusBadgeClass}
                                    initialSelectedPatient={activePatientContext}
                                />
                            )}

                            {/* ======================== 4. HEALTH INFO REQUESTS (GUIDED 8-STEP) ======================== */}
                            {showOperationalTabs && effectiveTab === 'health-info' && (
                                <AbdmHiuRequestWorkflowPanel
                                    canInitiate={canInitiate}
                                    fideliusReady={fideliusReady}
                                    actionBusy={actionBusy}
                                    patient={activePatientContext}
                                    activeGrantedArtefacts={activeGrantedArtefacts}
                                    artefactByConsentId={artefactByConsentId}
                                    hiForm={hiForm}
                                    setHiForm={setHiForm}
                                    hiSubmitError={hiSubmitError}
                                    prefillHealthInfoFormFromArtefact={prefillHealthInfoFormFromArtefact}
                                    toggleRequestedHiType={toggleRequestedHiType}
                                    handleSubmitHealthInfoRequest={handleSubmitHealthInfoRequest}
                                    ALL_HI_TYPE_FILTERS={ALL_HI_TYPE_FILTERS}
                                    hiRequests={hiRequests}
                                    selectedHiKey={selectedHiKey}
                                    setSelectedHiKey={setSelectedHiKey}
                                    hiDetail={hiDetail}
                                    onNavigateTab={setActiveTab}
                                    formatDateTime={formatDateTime}
                                    statusBadgeClass={statusBadgeClass}
                                />
                            )}

                            {/* ======================== 5. RECEIVED HEALTH RECORDS ======================== */}
                            {showOperationalTabs && effectiveTab === 'records' && (
                                <AbdmHiuRecordsPanel
                                    patient={activePatientContext}
                                    canDecrypt={canDecrypt}
                                    canPurge={canPurge}
                                    fideliusReady={fideliusReady}
                                    actionBusy={actionBusy}
                                    viewerDownloading={viewerDownloading}
                                    loading={loading}
                                    ALL_HI_TYPE_FILTERS={ALL_HI_TYPE_FILTERS}
                                    recordSearch={recordSearch}
                                    setRecordSearch={setRecordSearch}
                                    recordHiTypeFilter={recordHiTypeFilter}
                                    setRecordHiTypeFilter={setRecordHiTypeFilter}
                                    recordValidationFilter={recordValidationFilter}
                                    setRecordValidationFilter={setRecordValidationFilter}
                                    recordHipFilter={recordHipFilter}
                                    setRecordHipFilter={setRecordHipFilter}
                                    recordAccessFilter={recordAccessFilter}
                                    setRecordAccessFilter={setRecordAccessFilter}
                                    recordTxnFilter={recordTxnFilter}
                                    setRecordTxnFilter={setRecordTxnFilter}
                                    recordPage={recordPage}
                                    setRecordPage={setRecordPage}
                                    recordTotalPages={recordTotalPages}
                                    pagedRecords={pagedRecords}
                                    artefactByConsentId={artefactByConsentId}
                                    consentMaskedAbhaByPatientId={consentMaskedAbhaByPatientId}
                                    canDownloadRecord={canDownloadRecord}
                                    handlePurgeExpiredRecords={handlePurgeExpiredRecords}
                                    handleOpenRecordViewer={handleOpenRecordViewer}
                                    handleDownloadRecordJson={handleDownloadRecordJson}
                                    formatDateTime={formatDateTime}
                                    statusBadgeClass={statusBadgeClass}
                                />
                            )}

                            {/* ======================== 6. CLINICAL FHIR VIEWER WORKSPACE ======================== */}
                            {showOperationalTabs && effectiveTab === 'viewer' && (
                                <AbdmHiuViewerWorkspace
                                    records={records}
                                    viewerDetail={viewerDetail}
                                    viewerLoading={viewerLoading}
                                    viewerError={viewerError}
                                    viewerDownloading={viewerDownloading}
                                    artefactByConsentId={artefactByConsentId}
                                    canDecrypt={canDecrypt}
                                    fideliusReady={fideliusReady}
                                    formatDateTime={formatDateTime}
                                    handleOpenRecordViewer={handleOpenRecordViewer}
                                    handleOpenModalViewer={viewerDetail ? () => setViewerOpen(true) : null}
                                    handleDownloadRecordJson={handleDownloadRecordJson}
                                    onNavigateTab={setActiveTab}
                                />
                            )}

                            {/* ======================== 7. DATA EXCHANGE MONITORING & FIDELIUS PIPELINE ======================== */}
                            {showOperationalTabs && effectiveTab === 'monitoring' && (
                                <AbdmHiuMonitoringPanel
                                    canInitiate={canInitiate}
                                    fideliusReady={fideliusReady}
                                    actionBusy={actionBusy}
                                    hiSearch={hiSearch}
                                    setHiSearch={setHiSearch}
                                    hiFilter={hiFilter}
                                    setHiFilter={setHiFilter}
                                    hiPage={hiPage}
                                    setHiPage={setHiPage}
                                    hiTotalPages={hiTotalPages}
                                    pagedHiRequests={pagedHiRequests}
                                    selectedHiKey={selectedHiKey}
                                    setSelectedHiKey={setSelectedHiKey}
                                    hiDetailLoading={hiDetailLoading}
                                    hiDetail={hiDetail}
                                    auditEvents={auditEvents}
                                    correlationIdInput={correlationIdInput}
                                    setCorrelationIdInput={setCorrelationIdInput}
                                    canTriggerCompletionOrRetry={canTriggerCompletionOrRetry}
                                    handlePrepareReceipt={handlePrepareReceipt}
                                    handleCompleteOrRetryTransfer={handleCompleteOrRetryTransfer}
                                    onOpenRecordsForTransaction={(txnId) => {
                                        setRecordTxnFilter(txnId);
                                        setRecordPage(1);
                                        setActiveTab('records');
                                    }}
                                    onNavigateTab={setActiveTab}
                                    formatDateTime={formatDateTime}
                                    statusBadgeClass={statusBadgeClass}
                                />
                            )}

                            {/* ======================== 8. AUDIT & ACTIVITY LOGS ======================== */}
                            {showOperationalTabs && effectiveTab === 'audit' && canInspectAudit && (
                                <AbdmHiuAuditPanel
                                    auditSearch={auditSearch}
                                    setAuditSearch={setAuditSearch}
                                    auditOutcomeFilter={auditOutcomeFilter}
                                    setAuditOutcomeFilter={setAuditOutcomeFilter}
                                    auditActionFilter={auditActionFilter}
                                    setAuditActionFilter={setAuditActionFilter}
                                    auditDateFrom={auditDateFrom}
                                    setAuditDateFrom={setAuditDateFrom}
                                    auditDateTo={auditDateTo}
                                    setAuditDateTo={setAuditDateTo}
                                    auditPage={auditPage}
                                    setAuditPage={setAuditPage}
                                    auditTotalPages={auditTotalPages}
                                    pagedAuditEvents={pagedAuditEvents}
                                    allFilteredAuditEvents={filteredAuditEvents}
                                    formatDateTime={formatDateTime}
                                    statusBadgeClass={statusBadgeClass}
                                />
                            )}

                            {/* ======================== 9. CONFIGURATION & READINESS ======================== */}
                            {effectiveTab === 'config' && canInspectAudit && (
                                <AbdmHiuConfigPanel
                                    readiness={readiness}
                                    m3Status={m3Status}
                                    isHospitalAdmin={roleProfile.isHospitalAdmin}
                                    isPlatformAdmin={roleProfile.isPlatformAdmin}
                                    selectedHospitalId={hospitalIdOverride}
                                />
                            )}
                        </div>
                    </div>
                );
            })()}

            <AbdmHiuFhirViewer
                open={viewerOpen}
                loading={viewerLoading}
                downloading={viewerDownloading}
                error={viewerError}
                detail={viewerDetail}
                governingArtefact={viewerGoverningArtefact}
                canDecrypt={canDecrypt}
                fideliusReady={fideliusReady}
                formatDateTime={formatDateTime}
                onClose={() => {
                    setViewerOpen(false);
                    setViewerDetail(null);
                    setViewerError('');
                }}
                onDownloadJson={handleDownloadRecordJson}
            />
        </section>
    );
};

export default AbdmHiuDashboard;
