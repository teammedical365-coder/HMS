import React, { useState, useEffect, useCallback, useMemo } from 'react';
import toast from 'react-hot-toast';
import { confirmToast } from '../../../utils/confirmToast';
import {
    FiShield,
    FiFileText,
    FiActivity,
    FiPlus,
    FiRefreshCw,
    FiCheckCircle,
    FiAlertTriangle,
    FiClock,
    FiLock,
    FiDownload,
    FiList,
    FiSend,
    FiFolder,
    FiEye,
    FiSearch,
    FiTrash2,
    FiGrid,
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
    evaluateOpenViewerAutoClear,
    computeHiuOverviewMetrics,
    canTriggerCompletionOrRetry,
    canDownloadRecord,
    validateCorrelationUuid,
    maskAbhaDisplay,
} from '../../../utils/m3FhirViewer';
import AbdmHiuOverviewPanel from './AbdmHiuOverviewPanel';
import AbdmHiuFhirViewer from './AbdmHiuFhirViewer';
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

const formatDateTime = (val) => {
    if (!val) return '—';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return String(val);
    return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
};

const toDateInputValue = (dateObj) => {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString().slice(0, 10);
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
    compact = false,
    hospitalIdOverride = '',
    portalContext = 'auto',
    authUser = null,
}) => {
    const resolvedAuthContext = portalContext === 'patient'
        ? 'patient'
        : (portalContext === 'staff' ? 'staff' : 'auto');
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
        if (isPatientRole) {
            return String(currentUser?.linkedPatientProfileId || currentUser?._id || currentUser?.id || '');
        }
        return '';
    }, [patient, isPatientRole, currentUser]);

    const missingSelfPatientLink = isPatientRole && !effectivePatientId;

    const queryBaseParams = useMemo(() => {
        const params = {};
        if (effectivePatientId) params.patientId = effectivePatientId;
        if (hospitalIdOverride) params.hospitalId = hospitalIdOverride;
        return params;
    }, [effectivePatientId, hospitalIdOverride]);

    const [activeTab, setActiveTab] = useState('overview');
    const [loading, setLoading] = useState(false);
    const [actionBusy, setActionBusy] = useState(false);
    const [errorMsg, setErrorMsg] = useState('');
    const [fideliusBlockedByServer, setFideliusBlockedByServer] = useState(false);

    const [readiness, setReadiness] = useState(null);
    const [consents, setConsents] = useState([]);
    const [artefacts, setArtefacts] = useState([]);
    const [hiRequests, setHiRequests] = useState([]);
    const [records, setRecords] = useState([]);
    const [recordsSyncCount, setRecordsSyncCount] = useState(0);
    const [auditEvents, setAuditEvents] = useState([]);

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
    const [consentPage, setConsentPage] = useState(1);

    const [hiSearch, setHiSearch] = useState('');
    const [hiFilter, setHiFilter] = useState('ALL');
    const [hiPage, setHiPage] = useState(1);

    const [recordSearch, setRecordSearch] = useState('');
    const [recordHiTypeFilter, setRecordHiTypeFilter] = useState('ALL');
    const [recordAccessFilter, setRecordAccessFilter] = useState('ALL');
    const [recordTxnFilter, setRecordTxnFilter] = useState('');
    const [recordPage, setRecordPage] = useState(1);

    const [auditSearch, setAuditSearch] = useState('');
    const [auditOutcomeFilter, setAuditOutcomeFilter] = useState('ALL');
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
        dateFrom: toDateInputValue(defaultFrom),
        dateTo: toDateInputValue(today),
        dataEraseAt: toDateInputValue(defaultErase),
        frequencyUnit: 'DAY',
        frequencyValue: 1,
        frequencyRepeats: 1,
        requesterName: currentUser?.name || '',
        requesterRegType: 'REGNO',
        requesterRegNumber: currentUser?.registrationNumber || currentUser?.nmcId || '',
    }));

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
        if (patient?._id || effectivePatientId) {
            setConsentForm((prev) => ({
                ...prev,
                patientId: patient?._id ? String(patient._id) : effectivePatientId,
                patientAbhaAddress: patient?.abdm?.abhaAddress || prev.patientAbhaAddress,
            }));
        }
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

    const loadAllData = useCallback(async () => {
        if (!canView || missingSelfPatientLink) return;
        setLoading(true);
        setErrorMsg('');
        try {
            const listParams = { ...queryBaseParams, limit: 100 };
            const [consentRes, hiRes, recordsRes, readinessRes, auditRes] = await Promise.all([
                abdmM3API.listConsents(listParams, apiRequestOptions),
                abdmM3API.listHealthInfoRequests(listParams, apiRequestOptions),
                abdmM3API.listRecords(listParams, apiRequestOptions).catch((recErr) => {
                    if (recErr?.response?.status === 403 || recErr?.response?.status === 401) throw recErr;
                    return { data: { records: [] } };
                }),
                canInspectAudit ? abdmM3API.getReadiness(queryBaseParams, apiRequestOptions).catch(() => null) : Promise.resolve(null),
                canInspectAudit ? abdmM3API.listAuditEvents(listParams, apiRequestOptions).catch(() => null) : Promise.resolve(null),
            ]);

            const loadedConsents = (consentRes?.data?.requests || []).map(sanitizeConsentForUi).filter(Boolean);
            const loadedArtefacts = (consentRes?.data?.artefacts || []).map(sanitizeArtefactForUi).filter(Boolean);
            const artMap = new Map();
            loadedArtefacts.forEach((a) => {
                if (a.consentId) artMap.set(String(a.consentId), a);
            });

            const loadedHi = (hiRes?.data?.requests || []).map(sanitizeHiRequestForUi).filter(Boolean);
            const loadedRecords = (recordsRes?.data?.records || [])
                .map((r) => sanitizeRecordSummaryForUi(r, { artefactByConsentId: artMap }))
                .filter(Boolean);

            setConsents(loadedConsents);
            setArtefacts(loadedArtefacts);
            setHiRequests(loadedHi);
            setRecords(loadedRecords);
            setRecordsSyncCount((n) => n + 1);
            if (readinessRes?.data) {
                setReadiness(readinessRes.data);
                if (readinessRes.data.fideliusInteropVerified === false) {
                    setFideliusBlockedByServer(true);
                } else {
                    setFideliusBlockedByServer(false);
                }
            }
            if (auditRes?.data?.events) {
                setAuditEvents(auditRes.data.events);
            }

            if (loadedConsents.length > 0) {
                const defaultConsentKey = loadedConsents[0].consentRequestId || loadedConsents[0].requestId || loadedConsents[0]._id || loadedConsents[0].id;
                setSelectedConsentKey((prev) => prev || defaultConsentKey);
            }
            if (loadedHi.length > 0) {
                const defaultHiKey = loadedHi[0].requestId || loadedHi[0].transactionId || loadedHi[0]._id || loadedHi[0].id;
                setSelectedHiKey((prev) => prev || defaultHiKey);
            }
        } catch (err) {
            setErrorMsg(err?.response?.data?.message || err?.message || 'Failed to load ABDM M3 HIU data');
            setRecords([]);
            setRecordsSyncCount((n) => n + 1);
        } finally {
            setLoading(false);
        }
    }, [canView, missingSelfPatientLink, canInspectAudit, queryBaseParams, apiRequestOptions]);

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
        setViewerOpen(false);
        setViewerDetail(null);
        setViewerError('');
    }, [effectivePatientId, hospitalIdOverride]);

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
                setHiDetail(sanitizeHiRequestForUi(res.data?.request || null));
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
            const fromIso = new Date(`${consentForm.dateFrom}T00:00:00.000Z`).toISOString();
            const toIso = new Date(`${consentForm.dateTo}T23:59:59.000Z`).toISOString();
            const eraseIso = new Date(`${consentForm.dataEraseAt}T23:59:59.000Z`).toISOString();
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
        setHiForm({
            consentId: artefact?.consentId || '',
            hipId: artefact?.hip?.id || '',
            dateFrom: artefact?.permission?.dateRange?.from ? toDateInputValue(artefact.permission.dateRange.from) : '',
            dateTo: artefact?.permission?.dateRange?.to ? toDateInputValue(artefact.permission.dateRange.to) : '',
            requestedHiTypes: Array.isArray(artefact?.hiTypes) ? artefact.hiTypes : [],
            careContextRefsText: Array.isArray(artefact?.careContexts)
                ? artefact.careContexts.map((c) => c.careContextReference).filter(Boolean).join(', ')
                : '',
        });
        setActiveTab('health-info');
    };

    const handleSubmitHealthInfoRequest = async (e) => {
        e.preventDefault();
        if (!canInitiate) return;
        setHiSubmitError(null);
        if (!hiForm.consentId.trim()) {
            toast.error('Consent ID (Artefact ID) is required');
            return;
        }

        setActionBusy(true);
        try {
            const payload = {
                consentId: hiForm.consentId.trim(),
                hipId: hiForm.hipId.trim() || undefined,
                requestedHiTypes: hiForm.requestedHiTypes.length > 0 ? hiForm.requestedHiTypes : undefined,
                dateRange: (hiForm.dateFrom && hiForm.dateTo)
                    ? {
                        from: new Date(`${hiForm.dateFrom}T00:00:00.000Z`).toISOString(),
                        to: new Date(`${hiForm.dateTo}T23:59:59.000Z`).toISOString(),
                    }
                    : undefined,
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

    const handleOpenRecordViewer = async (rec) => {
        const recId = rec?._id || rec?.id;
        if (!recId) return;
        setViewerOpen(true);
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
        return consents.filter((c) => {
            const st = String(c.status || '').toUpperCase();
            if (consentStatusFilter === 'GRANTED' && st !== 'GRANTED') return false;
            if (consentStatusFilter === 'PENDING' && !['INITIATED', 'REQUESTED'].includes(st)) return false;
            if (consentStatusFilter === 'INACTIVE' && !['REVOKED', 'EXPIRED', 'DENIED', 'FAILED'].includes(st)) return false;
            if (!q) return true;
            const hay = [
                c.consentRequestId,
                c.requestId,
                c.patientAbhaAddressMasked,
                c.patientAbhaAddress,
                c.hipId,
                c.purpose?.code,
                ...(c.hiTypes || []),
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [consents, consentSearch, consentStatusFilter]);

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
            const hay = [r.transactionId, r.requestId, r.consentId, r.hipId, r.status, r.receiptStatus, r.errorCode].filter(Boolean).join(' ').toLowerCase();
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
        return records.filter((rec) => {
            if (recordTxnFilter && String(rec.transactionId || '') !== recordTxnFilter) return false;
            if (recordHiTypeFilter !== 'ALL' && rec.hiType !== recordHiTypeFilter) return false;
            if (recordAccessFilter === 'ACCESSIBLE' && !rec.accessible) return false;
            if (recordAccessFilter === 'REDACTED' && rec.accessible) return false;
            if (!q) return true;
            const hay = [
                rec.accessible ? rec.summary?.title : 'redacted',
                rec.accessible ? rec.summary?.authorName : '',
                rec.accessible ? rec.summary?.encounterType : '',
                rec.hiType,
                rec.sourceHipName,
                rec.sourceHipId,
                rec.careContextReference,
                rec.transactionId,
                rec.consentId,
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [records, recordSearch, recordHiTypeFilter, recordAccessFilter, recordTxnFilter]);

    const recordTotalPages = Math.max(1, Math.ceil(filteredRecords.length / LIST_PAGE_SIZE));
    const pagedRecords = useMemo(() => {
        const p = Math.min(recordPage, recordTotalPages);
        return filteredRecords.slice((p - 1) * LIST_PAGE_SIZE, p * LIST_PAGE_SIZE);
    }, [filteredRecords, recordPage, recordTotalPages]);

    const filteredAuditEvents = useMemo(() => {
        const q = auditSearch.trim().toLowerCase();
        return auditEvents.filter((ev) => {
            if (auditOutcomeFilter !== 'ALL' && String(ev.outcome || '').toUpperCase() !== auditOutcomeFilter) return false;
            if (!q) return true;
            const hay = [ev.action, ev.outcome, ev.actorRole, ev.reason, ev.consentRequestId, ev.consentId, ev.transactionId].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    }, [auditEvents, auditSearch, auditOutcomeFilter]);

    const auditTotalPages = Math.max(1, Math.ceil(filteredAuditEvents.length / LIST_PAGE_SIZE));
    const pagedAuditEvents = useMemo(() => {
        const p = Math.min(auditPage, auditTotalPages);
        return filteredAuditEvents.slice((p - 1) * LIST_PAGE_SIZE, p * LIST_PAGE_SIZE);
    }, [filteredAuditEvents, auditPage, auditTotalPages]);

    const activeGrantedArtefacts = useMemo(() => {
        const nowMs = Date.now();
        return artefacts.filter((a) => {
            const eraseMs = a?.permission?.dataEraseAt ? new Date(a.permission.dataEraseAt).getTime() : NaN;
            return a.status === 'GRANTED' && !a.revokedAt && (Number.isNaN(eraseMs) || eraseMs > nowMs);
        });
    }, [artefacts]);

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
                                    : 'Tenant-scoped Consent Orchestration, Data-Flow Completion & FHIR R4 Viewer'}
                        </p>
                    </div>
                </div>

                <div className="abdm-m3-header-actions">
                    {canInitiate && (
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-primary"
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
                        className="abdm-m3-btn abdm-m3-btn-secondary"
                        onClick={loadAllData}
                        disabled={loading || missingSelfPatientLink}
                    >
                        <FiRefreshCw /> {loading ? 'Refreshing...' : 'Refresh'}
                    </button>
                </div>
            </div>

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
                <div className="abdm-m3-banner abdm-m3-banner-error">
                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>{errorMsg}</span>
                </div>
            )}

            <div className="abdm-m3-tabs" role="tablist">
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'overview'}
                    className={`abdm-m3-tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
                    onClick={() => setActiveTab('overview')}
                >
                    <FiGrid /> Overview
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'consents'}
                    className={`abdm-m3-tab-btn ${activeTab === 'consents' ? 'active' : ''}`}
                    onClick={() => setActiveTab('consents')}
                >
                    <FiFileText /> Consents &amp; Artefacts
                    <span className="abdm-m3-count-pill">{consents.length}</span>
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'health-info'}
                    className={`abdm-m3-tab-btn ${activeTab === 'health-info' ? 'active' : ''}`}
                    onClick={() => setActiveTab('health-info')}
                >
                    <FiActivity /> Health Info Requests
                    <span className="abdm-m3-count-pill">{hiRequests.length}</span>
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'records'}
                    className={`abdm-m3-tab-btn ${activeTab === 'records' ? 'active' : ''}`}
                    onClick={() => setActiveTab('records')}
                >
                    <FiFolder /> Retrieved Records
                    <span className="abdm-m3-count-pill">{records.length}</span>
                </button>
                {canInspectAudit && (
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'audit'}
                        className={`abdm-m3-tab-btn ${activeTab === 'audit' ? 'active' : ''}`}
                        onClick={() => setActiveTab('audit')}
                    >
                        <FiList /> Audit &amp; Readiness
                        <span className="abdm-m3-count-pill">{auditEvents.length}</span>
                    </button>
                )}
            </div>

            {/* ======================== TAB 0: OVERVIEW ======================== */}
            {activeTab === 'overview' && (
                <AbdmHiuOverviewPanel
                    metrics={metrics}
                    hiRequests={hiRequests}
                    records={records}
                    consents={consents}
                    fideliusReady={fideliusReady}
                    canDecrypt={canDecrypt}
                    formatDateTime={formatDateTime}
                    statusBadgeClass={statusBadgeClass}
                    onNavigateTab={handleOverviewNavigate}
                    onSelectHiRequest={(key) => {
                        setSelectedHiKey(key);
                        setActiveTab('health-info');
                    }}
                    onSelectConsent={(key) => {
                        setSelectedConsentKey(key);
                        setActiveTab('consents');
                    }}
                    onOpenRecord={(rec) => {
                        setActiveTab('records');
                        handleOpenRecordViewer(rec);
                    }}
                />
            )}

            {/* ======================== TAB 1: CONSENTS, ARTEFACTS & TIMELINE ======================== */}
            {activeTab === 'consents' && (
                <div>
                    {showCreateForm && canInitiate && (
                        <form className="abdm-m3-card abdm-m3-card-muted" style={{ marginBottom: 16 }} onSubmit={handleCreateConsent}>
                            <div className="abdm-m3-row-between" style={{ marginBottom: 12 }}>
                                <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Create HIU Consent Request</h4>
                                <span className="abdm-m3-badge abdm-m3-badge-pending">Persists INITIATED Before Gateway Call</span>
                            </div>

                            <div className="abdm-m3-form-grid">
                                <div className="abdm-m3-field">
                                    <label>Patient ObjectId *</label>
                                    <input
                                        type="text"
                                        value={consentForm.patientId}
                                        disabled={Boolean(patient?._id)}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, patientId: e.target.value }))}
                                        placeholder="24-char Patient ID"
                                        required
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Patient ABHA Address *</label>
                                    <input
                                        type="text"
                                        value={consentForm.patientAbhaAddress}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, patientAbhaAddress: e.target.value }))}
                                        placeholder="e.g. patient.name@sbx"
                                        required
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Target HIP ID (Optional)</label>
                                    <input
                                        type="text"
                                        value={consentForm.hipId}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, hipId: e.target.value }))}
                                        placeholder="Leave blank for broad discovery"
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Purpose *</label>
                                    <select
                                        value={consentForm.purposeCode}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, purposeCode: e.target.value }))}
                                    >
                                        {PURPOSE_OPTIONS.map((opt) => (
                                            <option key={opt.code} value={opt.code}>{opt.label}</option>
                                        ))}
                                    </select>
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Access Mode *</label>
                                    <select
                                        value={consentForm.accessMode}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, accessMode: e.target.value }))}
                                    >
                                        {ACCESS_MODES.map((m) => (
                                            <option key={m} value={m}>{m}</option>
                                        ))}
                                    </select>
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Date Range From *</label>
                                    <input
                                        type="date"
                                        value={consentForm.dateFrom}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, dateFrom: e.target.value }))}
                                        required
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Date Range To *</label>
                                    <input
                                        type="date"
                                        value={consentForm.dateTo}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, dateTo: e.target.value }))}
                                        required
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Data Erase At *</label>
                                    <input
                                        type="date"
                                        value={consentForm.dataEraseAt}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, dataEraseAt: e.target.value }))}
                                        required
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Frequency Unit</label>
                                    <select
                                        value={consentForm.frequencyUnit}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, frequencyUnit: e.target.value }))}
                                    >
                                        {FREQUENCY_UNITS.map((u) => (
                                            <option key={u} value={u}>{u}</option>
                                        ))}
                                    </select>
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Frequency Value / Repeats</label>
                                    <div style={{ display: 'flex', gap: 6 }}>
                                        <input
                                            type="number"
                                            min="1"
                                            max="366"
                                            value={consentForm.frequencyValue}
                                            onChange={(e) => setConsentForm((p) => ({ ...p, frequencyValue: e.target.value }))}
                                            style={{ width: '50%' }}
                                            title="Frequency value"
                                        />
                                        <input
                                            type="number"
                                            min="0"
                                            max="100"
                                            value={consentForm.frequencyRepeats}
                                            onChange={(e) => setConsentForm((p) => ({ ...p, frequencyRepeats: e.target.value }))}
                                            style={{ width: '50%' }}
                                            title="Max repeats"
                                        />
                                    </div>
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Requester Name *</label>
                                    <input
                                        type="text"
                                        value={consentForm.requesterName}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, requesterName: e.target.value }))}
                                        placeholder="Dr. Full Name"
                                        required
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Registration Type *</label>
                                    <select
                                        value={consentForm.requesterRegType}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, requesterRegType: e.target.value }))}
                                    >
                                        <option value="REGNO">REGNO</option>
                                        <option value="NMC">NMC</option>
                                    </select>
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Practitioner Reg No. *</label>
                                    <input
                                        type="text"
                                        value={consentForm.requesterRegNumber}
                                        onChange={(e) => setConsentForm((p) => ({ ...p, requesterRegNumber: e.target.value }))}
                                        placeholder="e.g. MH-12345"
                                        required
                                    />
                                </div>
                            </div>

                            <div style={{ marginTop: 12 }}>
                                <label style={{ fontSize: '0.76rem', fontWeight: 600, color: '#334155' }}>HI Types *</label>
                                <div className="abdm-m3-hi-grid">
                                    {CLINICAL_HI_TYPES.map((type) => (
                                        <label key={type} className="abdm-m3-hi-option">
                                            <input
                                                type="checkbox"
                                                checked={consentForm.hiTypes.includes(type)}
                                                onChange={() => toggleHiType(type)}
                                            />
                                            <span>{type}</span>
                                        </label>
                                    ))}
                                </div>
                            </div>

                            <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-secondary"
                                    onClick={() => setShowCreateForm(false)}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    className="abdm-m3-btn abdm-m3-btn-primary"
                                    disabled={actionBusy}
                                >
                                    <FiSend /> {actionBusy ? 'Submitting...' : 'Submit Consent Request'}
                                </button>
                            </div>
                        </form>
                    )}

                    <div className="abdm-m3-banner abdm-m3-banner-info" style={{ marginBottom: 12 }}>
                        <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                        <span>
                            <strong>ABDM HIE-CM v3 Consent Lifecycle Boundary:</strong> Grant, Deny, and Revoke actions are executed by the patient in their ABHA PHR App and delivered to this HIU asynchronously via signed ABDM Gateway callbacks (`hiu/notify`). Use <strong>Sync Status</strong> or <strong>Fetch Artefact</strong> for Gateway polling.
                        </span>
                    </div>

                    <div className="abdm-m3-filter-bar">
                        <div className="abdm-m3-search-wrap">
                            <FiSearch className="abdm-m3-search-icon" />
                            <input
                                type="text"
                                value={consentSearch}
                                onChange={(e) => { setConsentSearch(e.target.value); setConsentPage(1); }}
                                placeholder="Search Consent ID, ABHA, Purpose, HI Type..."
                                className="abdm-m3-search-input"
                            />
                        </div>
                        <div className="abdm-m3-filter-pills">
                            {['ALL', 'GRANTED', 'PENDING', 'INACTIVE'].map((flt) => (
                                <button
                                    key={flt}
                                    type="button"
                                    className={`abdm-m3-pill-btn ${consentStatusFilter === flt ? 'active' : ''}`}
                                    onClick={() => { setConsentStatusFilter(flt); setConsentPage(1); }}
                                >
                                    {flt}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="abdm-m3-split">
                        <div>
                            <div className="abdm-m3-list">
                                {pagedConsents.length === 0 ? (
                                    <div className="abdm-m3-empty">
                                        {loading ? 'Loading consent requests...' : 'No HIU consent requests match the current filters.'}
                                    </div>
                                ) : (
                                    pagedConsents.map((c) => {
                                        const key = c.consentRequestId || c.requestId || c._id || c.id;
                                        const isSelected = selectedConsentKey === key;
                                        return (
                                            <div
                                                key={key}
                                                className={`abdm-m3-list-item ${isSelected ? 'selected' : ''}`}
                                                onClick={() => setSelectedConsentKey(key)}
                                            >
                                                <div className="abdm-m3-row-between">
                                                    <span className="abdm-m3-mono" style={{ fontWeight: 700 }}>
                                                        {c.consentRequestId || `Req:${String(c.requestId || key).slice(0, 14)}`}
                                                    </span>
                                                    <span className={statusBadgeClass(c.status)}>{c.status}</span>
                                                </div>
                                                <div style={{ fontSize: '0.78rem', color: '#475569', marginTop: 6 }}>
                                                    <span>ABHA: <strong>{c.patientAbhaAddressMasked || maskAbhaDisplay(c.patientAbhaAddress) || '—'}</strong></span>
                                                    {' • '}
                                                    <span>Purpose: <strong>{c.purpose?.code || '—'}</strong></span>
                                                    {' • '}
                                                    <span>Mode: <strong>{c.permission?.accessMode || '—'}</strong></span>
                                                </div>
                                                <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: 3 }}>
                                                    Expiry (Data Erase): {formatDateTime(c.permission?.dataEraseAt)}
                                                </div>
                                                <div className="abdm-m3-chips" style={{ marginTop: 6 }}>
                                                    {(c.hiTypes || []).slice(0, 4).map((t) => (
                                                        <span key={t} className="abdm-m3-chip">{t}</span>
                                                    ))}
                                                    {(c.hiTypes || []).length > 4 && (
                                                        <span className="abdm-m3-chip">+{c.hiTypes.length - 4}</span>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                            {consentTotalPages > 1 && (
                                <div className="abdm-m3-pagination">
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={consentPage <= 1} onClick={() => setConsentPage((p) => p - 1)}>Prev</button>
                                    <span>Page {consentPage} / {consentTotalPages}</span>
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={consentPage >= consentTotalPages} onClick={() => setConsentPage((p) => p + 1)}>Next</button>
                                </div>
                            )}
                        </div>

                        <div className="abdm-m3-card">
                            {!selectedConsentKey ? (
                                <div className="abdm-m3-empty">Select a consent request to inspect its lifecycle timeline and artefacts.</div>
                            ) : detailLoading ? (
                                <div className="abdm-m3-empty">Loading consent request detail...</div>
                            ) : !consentDetail?.consentRequest ? (
                                <div className="abdm-m3-empty">Consent request detail unavailable.</div>
                            ) : (
                                <div>
                                    <div className="abdm-m3-row-between">
                                        <div>
                                            <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Consent Request Details</h4>
                                            <span className="abdm-m3-mono" style={{ color: '#64748b' }}>
                                                Gateway ID: {consentDetail.consentRequest.consentRequestId || 'Awaiting on-init'}
                                            </span>
                                        </div>
                                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                            <span className={statusBadgeClass(consentDetail.consentRequest.status)}>
                                                {consentDetail.consentRequest.status}
                                            </span>
                                            {canInitiate && consentDetail.consentRequest.consentRequestId && (
                                                <button
                                                    type="button"
                                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                    disabled={actionBusy}
                                                    onClick={() => handleSyncConsent(consentDetail.consentRequest.consentRequestId)}
                                                >
                                                    <FiRefreshCw /> Sync Status
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    <div className="abdm-m3-meta-grid">
                                        <div className="abdm-m3-meta-cell">
                                            <span className="abdm-m3-meta-label">Patient ABHA (Masked)</span>
                                            <span className="abdm-m3-meta-val">{consentDetail.consentRequest.patientAbhaAddressMasked || maskAbhaDisplay(consentDetail.consentRequest.patientAbhaAddress) || '—'}</span>
                                        </div>
                                        <div className="abdm-m3-meta-cell">
                                            <span className="abdm-m3-meta-label">Purpose / Mode</span>
                                            <span className="abdm-m3-meta-val">{consentDetail.consentRequest.purpose?.code} • {consentDetail.consentRequest.permission?.accessMode}</span>
                                        </div>
                                        <div className="abdm-m3-meta-cell">
                                            <span className="abdm-m3-meta-label">Data Range</span>
                                            <span className="abdm-m3-meta-val">
                                                {formatDateTime(consentDetail.consentRequest.permission?.dateRange?.from)} → {formatDateTime(consentDetail.consentRequest.permission?.dateRange?.to)}
                                            </span>
                                        </div>
                                        <div className="abdm-m3-meta-cell">
                                            <span className="abdm-m3-meta-label">Data Erase At (Expiry)</span>
                                            <span className="abdm-m3-meta-val">{formatDateTime(consentDetail.consentRequest.permission?.dataEraseAt)}</span>
                                        </div>
                                    </div>

                                    {consentDetail.consentRequest.errorMessage && (
                                        <div className="abdm-m3-banner abdm-m3-banner-error">
                                            <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                            <div>
                                                <strong>{consentDetail.consentRequest.errorCode || 'ERROR'}:</strong> {consentDetail.consentRequest.errorMessage}
                                            </div>
                                        </div>
                                    )}

                                    <h5 style={{ margin: '12px 0 6px', fontSize: '0.84rem' }}>
                                        Linked Artefacts ({(consentDetail.artefacts || []).length})
                                    </h5>
                                    {(consentDetail.artefacts || []).length === 0 ? (
                                        <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '4px 0 10px' }}>No consent artefacts persisted yet.</p>
                                    ) : (
                                        <div className="abdm-m3-list" style={{ marginBottom: 12 }}>
                                            {consentDetail.artefacts.map((art) => (
                                                <div key={art.consentId} className="abdm-m3-card abdm-m3-card-muted" style={{ padding: 10 }}>
                                                    <div className="abdm-m3-row-between">
                                                        <span className="abdm-m3-mono" style={{ fontWeight: 700 }}>{art.consentId}</span>
                                                        <span className={statusBadgeClass(art.revokedAt ? 'REVOKED' : art.status)}>
                                                            {art.revokedAt ? 'REVOKED' : art.status}
                                                        </span>
                                                    </div>
                                                    <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 4 }}>
                                                        HIP: <strong>{art.hip?.name || art.hip?.id || '—'}</strong> • Mode: <strong>{art.permission?.accessMode || '—'}</strong> • Sig: <strong>{art.signatureVerificationStatus || 'NONE'}</strong>
                                                    </div>
                                                    <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: 3 }}>
                                                        Erase At: {formatDateTime(art.permission?.dataEraseAt)}
                                                        {Array.isArray(art.careContexts) ? ` • ${art.careContexts.length} Care Context(s)` : ''}
                                                    </div>
                                                    {canInitiate && art.status === 'GRANTED' && !art.revokedAt && (
                                                        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                                                            <button
                                                                type="button"
                                                                className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                disabled={actionBusy}
                                                                onClick={() => handleFetchArtefact(art.consentId)}
                                                            >
                                                                <FiDownload /> Fetch Artefact
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                                disabled={actionBusy}
                                                                onClick={() => prefillHealthInfoFormFromArtefact(art)}
                                                            >
                                                                <FiActivity /> Request Health Info
                                                            </button>
                                                        </div>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    <h5 style={{ margin: '12px 0 6px', fontSize: '0.84rem' }}>Lifecycle Timeline</h5>
                                    {(consentDetail.timeline || []).length === 0 ? (
                                        <p style={{ fontSize: '0.8rem', color: '#64748b' }}>No lifecycle events recorded yet.</p>
                                    ) : (
                                        <div className="abdm-m3-timeline">
                                            {consentDetail.timeline.map((ev, idx) => (
                                                <div key={ev._id || `${ev.action}-${idx}`} className="abdm-m3-timeline-item">
                                                    <span className="abdm-m3-timeline-dot" />
                                                    <div className="abdm-m3-row-between">
                                                        <strong>{ev.action}</strong>
                                                        <span className={statusBadgeClass(ev.outcome)}>{ev.outcome}</span>
                                                    </div>
                                                    <div style={{ color: '#475569', marginTop: 3 }}>{ev.reason || 'Recorded ABDM M3 lifecycle event'}</div>
                                                    <div style={{ color: '#64748b', fontSize: '0.72rem', marginTop: 3 }}>
                                                        <FiClock style={{ verticalAlign: 'middle' }} /> {formatDateTime(ev.occurredAt || ev.createdAt)}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* ======================== TAB 2: HEALTH INFO REQUESTS & COMPLETION ======================== */}
            {activeTab === 'health-info' && (
                <div>
                    {canInitiate && (
                        <form className="abdm-m3-card abdm-m3-card-muted" style={{ marginBottom: 16 }} onSubmit={handleSubmitHealthInfoRequest}>
                            <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                                <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Initiate Health Information Request</h4>
                                <span className={`abdm-m3-badge ${fideliusReady ? 'abdm-m3-badge-granted' : 'abdm-m3-badge-warn'}`}>
                                    {fideliusReady ? 'M3-E Fidelius Wei25519 Active' : 'M3-E Crypto Fail-Closed'}
                                </span>
                            </div>

                            {hiSubmitError && (
                                <div className="abdm-m3-banner abdm-m3-banner-error">
                                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                    <div>
                                        <strong>{hiSubmitError.code}:</strong> {hiSubmitError.message}
                                    </div>
                                </div>
                            )}

                            <div className="abdm-m3-form-grid">
                                <div className="abdm-m3-field">
                                    <label>Granted Consent Artefact ID *</label>
                                    {activeGrantedArtefacts.length > 0 ? (
                                        <select
                                            value={hiForm.consentId}
                                            onChange={(e) => {
                                                const art = artefactByConsentId.get(e.target.value);
                                                if (art) {
                                                    prefillHealthInfoFormFromArtefact(art);
                                                } else {
                                                    setHiForm((p) => ({ ...p, consentId: e.target.value }));
                                                }
                                            }}
                                            required
                                        >
                                            <option value="">Select granted consent artefact...</option>
                                            {activeGrantedArtefacts.map((a) => (
                                                <option key={a.consentId} value={a.consentId}>
                                                    {a.consentId.slice(0, 14)}... ({a.hip?.name || a.hip?.id || 'HIP'} • {a.permission?.accessMode})
                                                </option>
                                            ))}
                                        </select>
                                    ) : (
                                        <input
                                            type="text"
                                            value={hiForm.consentId}
                                            onChange={(e) => setHiForm((p) => ({ ...p, consentId: e.target.value }))}
                                            placeholder="Granted consentId UUID"
                                            required
                                        />
                                    )}
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Consented HIP ID</label>
                                    <input
                                        type="text"
                                        value={hiForm.hipId}
                                        onChange={(e) => setHiForm((p) => ({ ...p, hipId: e.target.value }))}
                                        placeholder="Optional if on artefact"
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Narrowed Date From</label>
                                    <input
                                        type="date"
                                        value={hiForm.dateFrom}
                                        onChange={(e) => setHiForm((p) => ({ ...p, dateFrom: e.target.value }))}
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Narrowed Date To</label>
                                    <input
                                        type="date"
                                        value={hiForm.dateTo}
                                        onChange={(e) => setHiForm((p) => ({ ...p, dateTo: e.target.value }))}
                                    />
                                </div>
                                <div className="abdm-m3-field">
                                    <label>Care Context References (comma-separated)</label>
                                    <input
                                        type="text"
                                        value={hiForm.careContextRefsText}
                                        onChange={(e) => setHiForm((p) => ({ ...p, careContextRefsText: e.target.value }))}
                                        placeholder="Optional narrow subset"
                                    />
                                </div>
                            </div>

                            <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end' }}>
                                <button
                                    type="submit"
                                    className="abdm-m3-btn abdm-m3-btn-primary"
                                    disabled={actionBusy}
                                >
                                    <FiSend /> {actionBusy ? 'Submitting...' : 'Submit Health Info Request'}
                                </button>
                            </div>
                        </form>
                    )}

                    <div className="abdm-m3-filter-bar">
                        <div className="abdm-m3-search-wrap">
                            <FiSearch className="abdm-m3-search-icon" />
                            <input
                                type="text"
                                value={hiSearch}
                                onChange={(e) => { setHiSearch(e.target.value); setHiPage(1); }}
                                placeholder="Search Transaction ID, Consent ID, HIP, Status..."
                                className="abdm-m3-search-input"
                            />
                        </div>
                        <div className="abdm-m3-filter-pills">
                            {[
                                { key: 'ALL', label: 'All' },
                                { key: 'ATTENTION', label: 'Incomplete / Attention' },
                                { key: 'RETRYABLE', label: 'Pending Retry' },
                                { key: 'COMPLETED', label: 'Completed' },
                            ].map((flt) => (
                                <button
                                    key={flt.key}
                                    type="button"
                                    className={`abdm-m3-pill-btn ${hiFilter === flt.key ? 'active' : ''}`}
                                    onClick={() => { setHiFilter(flt.key); setHiPage(1); }}
                                >
                                    {flt.label}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="abdm-m3-split">
                        <div>
                            <div className="abdm-m3-list">
                                {pagedHiRequests.length === 0 ? (
                                    <div className="abdm-m3-empty">No Health Information requests match the current filters.</div>
                                ) : (
                                    pagedHiRequests.map((r) => {
                                        const key = r.requestId || r.transactionId || r._id || r.id;
                                        const isSelected = selectedHiKey === key;
                                        const receivedCount = Array.isArray(r.receivedPages) ? r.receivedPages.length : 0;
                                        return (
                                            <div
                                                key={key}
                                                className={`abdm-m3-list-item ${isSelected ? 'selected' : ''}`}
                                                onClick={() => setSelectedHiKey(key)}
                                            >
                                                <div className="abdm-m3-row-between">
                                                    <span className="abdm-m3-mono" style={{ fontWeight: 700 }}>
                                                        {r.transactionId ? `Txn:${String(r.transactionId).slice(0, 14)}` : `Req:${String(r.requestId || key).slice(0, 14)}`}
                                                    </span>
                                                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                        <span className={statusBadgeClass(r.status)}>{r.status}</span>
                                                        {r.receiptStatus && r.receiptStatus !== 'NOT_SENT' && (
                                                            <span className={statusBadgeClass(r.receiptStatus)}>
                                                                {r.receiptStatus}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                                <div style={{ fontSize: '0.78rem', color: '#475569', marginTop: 5 }}>
                                                    Consent: <span className="abdm-m3-mono">{String(r.consentId || '').slice(0, 16)}</span>
                                                    {' • '}
                                                    HIP: <strong>{r.hipId || '—'}</strong>
                                                </div>
                                                <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: 3 }}>
                                                    Pages: <strong>{receivedCount}{r.expectedPageCount ? ` / ${r.expectedPageCount}` : ''}</strong>
                                                    {' • '}
                                                    Requested: {formatDateTime(r.createdAt)}
                                                    {r.errorCode ? ` • Error: ${r.errorCode}` : ''}
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                            {hiTotalPages > 1 && (
                                <div className="abdm-m3-pagination">
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={hiPage <= 1} onClick={() => setHiPage((p) => p - 1)}>Prev</button>
                                    <span>Page {hiPage} / {hiTotalPages}</span>
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={hiPage >= hiTotalPages} onClick={() => setHiPage((p) => p + 1)}>Next</button>
                                </div>
                            )}
                        </div>

                        <div className="abdm-m3-card">
                            {!selectedHiKey ? (
                                <div className="abdm-m3-empty">Select a Health Info request to inspect page transfer progress, receipt status, and completion actions.</div>
                            ) : hiDetailLoading ? (
                                <div className="abdm-m3-empty">Loading Health Info request detail...</div>
                            ) : !hiDetail ? (
                                <div className="abdm-m3-empty">Health Info request detail unavailable.</div>
                            ) : (() => {
                                const completionGate = canTriggerCompletionOrRetry(hiDetail, { canInitiate, fideliusReady });
                                return (
                                    <div>
                                        <div className="abdm-m3-row-between">
                                            <div>
                                                <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Health Info Transfer &amp; Receipt Tracker</h4>
                                                <span className="abdm-m3-mono" style={{ color: '#64748b' }}>
                                                    Txn: {hiDetail.transactionId || 'Awaiting hiu/on-request'}
                                                </span>
                                            </div>
                                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                <span className={statusBadgeClass(hiDetail.status)}>{hiDetail.status}</span>
                                                <span className={statusBadgeClass(hiDetail.receiptStatus || 'NOT_SENT')}>
                                                    Receipt: {hiDetail.receiptStatus || 'NOT_SENT'}
                                                </span>
                                            </div>
                                        </div>

                                        <div className="abdm-m3-meta-grid">
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Consent Artefact</span>
                                                <span className="abdm-m3-meta-val abdm-m3-mono">{hiDetail.consentReference?.consentId || '—'}</span>
                                            </div>
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Source HIP</span>
                                                <span className="abdm-m3-meta-val">{hiDetail.hip?.name || hiDetail.hip?.id || '—'}</span>
                                            </div>
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Date Range</span>
                                                <span className="abdm-m3-meta-val">
                                                    {formatDateTime(hiDetail.dateRange?.from)} → {formatDateTime(hiDetail.dateRange?.to)}
                                                </span>
                                            </div>
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Completed / Receipt Sent</span>
                                                <span className="abdm-m3-meta-val">
                                                    {hiDetail.completedAt ? formatDateTime(hiDetail.completedAt) : (hiDetail.receiptSentAt ? formatDateTime(hiDetail.receiptSentAt) : 'Not sent yet')}
                                                </span>
                                            </div>
                                        </div>

                                        <div className="abdm-m3-meta-grid">
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Receipt Session / Retries</span>
                                                <span className="abdm-m3-meta-val">
                                                    {hiDetail.receiptSessionStatus || '—'} • Retries: {hiDetail.receiptRetryCount || 0}
                                                </span>
                                            </div>
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Verified / Failed Entries</span>
                                                <span className="abdm-m3-meta-val">
                                                    {hiDetail.pageProgress?.processedEntryCount || 0} valid • {hiDetail.pageProgress?.failedEntryCount || 0} failed
                                                </span>
                                            </div>
                                        </div>

                                        {hiDetail.failure && (
                                            <div className="abdm-m3-banner abdm-m3-banner-error">
                                                <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                                <div>
                                                    <strong>{hiDetail.failure.errorCode || 'TRANSFER_ERROR'}:</strong> {hiDetail.failure.errorMessage}
                                                </div>
                                            </div>
                                        )}

                                        <div style={{ margin: '10px 0' }}>
                                            <div className="abdm-m3-row-between" style={{ fontSize: '0.8rem' }}>
                                                <span><strong>Page Push Progress</strong></span>
                                                <span>
                                                    {hiDetail.pageProgress?.receivedCount || 0}
                                                    {hiDetail.pageProgress?.expectedPageCount ? ` / ${hiDetail.pageProgress.expectedPageCount}` : ' pages received'}
                                                </span>
                                            </div>
                                            <div className="abdm-m3-progress-track">
                                                <div
                                                    className="abdm-m3-progress-fill"
                                                    style={{
                                                        width: hiDetail.pageProgress?.expectedPageCount
                                                            ? `${Math.min(100, Math.round(((hiDetail.pageProgress.receivedCount || 0) / hiDetail.pageProgress.expectedPageCount) * 100))}%`
                                                            : '0%',
                                                    }}
                                                />
                                            </div>
                                        </div>

                                        {(hiDetail.pageProgress?.stagedPages || []).length > 0 && (
                                            <div className="abdm-m3-table-wrap" style={{ marginTop: 8 }}>
                                                <table className="abdm-m3-table">
                                                    <thead>
                                                        <tr>
                                                            <th>Page</th>
                                                            <th>Entries</th>
                                                            <th>Crypto State</th>
                                                            <th>Expires At</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {hiDetail.pageProgress.stagedPages.map((pg, idx) => (
                                                            <tr key={`${pg.pageNumber}-${idx}`}>
                                                                <td>{pg.pageNumber}{pg.pageCount ? ` / ${pg.pageCount}` : ''}</td>
                                                                <td>{pg.entryCount}</td>
                                                                <td><span className={statusBadgeClass(pg.decryptionStatus)}>{pg.decryptionStatus}</span></td>
                                                                <td>{formatDateTime(pg.expiresAt)}</td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}

                                        <div className="abdm-m3-completion-box">
                                            {canInitiate && hiDetail.transactionId && (
                                                <>
                                                    {completionGate.allowed ? (
                                                        <div className="abdm-m3-completion-row">
                                                            <input
                                                                type="text"
                                                                value={correlationIdInput}
                                                                onChange={(e) => setCorrelationIdInput(e.target.value)}
                                                                placeholder="Optional UUID correlationId (blank = server UUID)"
                                                                className="abdm-m3-corr-input"
                                                            />
                                                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                                                <button
                                                                    type="button"
                                                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                    disabled={actionBusy}
                                                                    onClick={() => handlePrepareReceipt(hiDetail.transactionId)}
                                                                >
                                                                    Check Receipt Readiness
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    data-testid="abdm-hiu-complete-btn"
                                                                    className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                                    disabled={actionBusy}
                                                                    onClick={() => handleCompleteOrRetryTransfer(hiDetail)}
                                                                >
                                                                    <FiCheckCircle />{' '}
                                                                    {completionGate.mode === 'RETRY'
                                                                        ? 'Retry Receipt Notify'
                                                                        : 'Complete & Send Receipt'}
                                                                </button>
                                                            </div>
                                                        </div>
                                                    ) : (
                                                        <div style={{ fontSize: '0.77rem', color: '#64748b' }}>
                                                            <strong>Receipt / Completion Status:</strong> {completionGate.reason}
                                                        </div>
                                                    )}
                                                </>
                                            )}

                                            {['COMPLETED', 'PARTIAL_RECEIVED'].includes(hiDetail.status) && hiDetail.transactionId && (
                                                <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end' }}>
                                                    <button
                                                        type="button"
                                                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                                                        onClick={() => {
                                                            setRecordTxnFilter(hiDetail.transactionId);
                                                            setRecordPage(1);
                                                            setActiveTab('records');
                                                        }}
                                                    >
                                                        <FiFolder /> View Retrieved Records for Transaction
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })()}
                        </div>
                    </div>
                </div>
            )}

            {/* ======================== TAB 3: RETRIEVED HEALTH RECORDS & VIEWER ======================== */}
            {activeTab === 'records' && (
                <div data-testid="abdm-hiu-records-tab">
                    <div className="abdm-m3-filter-bar">
                        <div className="abdm-m3-search-wrap">
                            <FiSearch className="abdm-m3-search-icon" />
                            <input
                                type="text"
                                value={recordSearch}
                                onChange={(e) => { setRecordSearch(e.target.value); setRecordPage(1); }}
                                placeholder="Search title, doctor, encounter, HIP, care context..."
                                className="abdm-m3-search-input"
                            />
                        </div>
                        <div className="abdm-m3-filter-controls">
                            <select
                                value={recordHiTypeFilter}
                                onChange={(e) => { setRecordHiTypeFilter(e.target.value); setRecordPage(1); }}
                                className="abdm-m3-select-sm"
                                aria-label="Filter by HI Type"
                            >
                                <option value="ALL">All HI Types</option>
                                {ALL_HI_TYPE_FILTERS.map((t) => (
                                    <option key={t} value={t}>{t}</option>
                                ))}
                            </select>
                            <select
                                value={recordAccessFilter}
                                onChange={(e) => { setRecordAccessFilter(e.target.value); setRecordPage(1); }}
                                className="abdm-m3-select-sm"
                                aria-label="Filter by Access State"
                            >
                                <option value="ALL">All Records</option>
                                <option value="ACCESSIBLE">Accessible Only</option>
                                <option value="REDACTED">Redacted / Expired</option>
                            </select>
                            {canPurge && (
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                    disabled={actionBusy}
                                    onClick={handlePurgeExpiredRecords}
                                >
                                    <FiTrash2 /> Purge Expired
                                </button>
                            )}
                        </div>
                    </div>

                    {recordTxnFilter && (
                        <div className="abdm-m3-banner abdm-m3-banner-info" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                            <span>
                                Filtered by Transaction ID: <span className="abdm-m3-mono">{recordTxnFilter}</span>
                            </span>
                            <button
                                type="button"
                                className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                                onClick={() => setRecordTxnFilter('')}
                            >
                                Clear Filter
                            </button>
                        </div>
                    )}

                    {pagedRecords.length === 0 ? (
                        <div className="abdm-m3-empty">
                            {loading ? 'Loading retrieved records...' : 'No retrieved ABDM clinical records found for the current filters.'}
                        </div>
                    ) : (
                        <>
                            <div className="abdm-m3-table-wrap">
                                <table className="abdm-m3-table" data-testid="abdm-hiu-records-table">
                                    <thead>
                                        <tr>
                                            <th>Record / Context</th>
                                            <th>Patient</th>
                                            <th>HI Type</th>
                                            <th>Author / Encounter</th>
                                            <th>Received / Clinical Date</th>
                                            <th>Consent &amp; Expiry</th>
                                            <th>Status</th>
                                            <th>Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {pagedRecords.map((rec) => {
                                            const recId = rec._id || rec.id;
                                            const accessible = Boolean(rec.accessible);
                                            const art = rec.consentId ? artefactByConsentId.get(String(rec.consentId)) : null;
                                            const dlGate = canDownloadRecord(rec, art, { canDecrypt, fideliusReady });
                                            const patientLabel = patient?.name
                                                ? patient.name
                                                : (consentMaskedAbhaByPatientId.get(String(rec.patientId || '')) || (rec.patientId ? `Patient …${String(rec.patientId).slice(-6)}` : '—'));

                                            return (
                                                <tr key={recId}>
                                                    <td>
                                                        <div style={{ fontWeight: 700, color: accessible ? '#0f172a' : '#991b1b' }}>
                                                            {accessible ? (rec.summary?.title || `${rec.hiType} Bundle`) : 'Redacted / Inaccessible Record'}
                                                        </div>
                                                        <div style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                                            HIP: {rec.sourceHipName || rec.sourceHipId || '—'} • Ctx: <span className="abdm-m3-mono">{rec.careContextReference}</span>
                                                        </div>
                                                    </td>
                                                    <td>{patientLabel}</td>
                                                    <td><span className="abdm-m3-chip">{rec.hiType}</span></td>
                                                    <td>
                                                        {accessible ? (
                                                            <div>
                                                                <div>{rec.summary?.authorName || '—'}</div>
                                                                <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                                                    {rec.summary?.encounterType || 'Clinical Encounter'}
                                                                    {rec.summary?.resourceCount ? ` • ${rec.summary.resourceCount} entries` : ''}
                                                                </div>
                                                            </div>
                                                        ) : (
                                                            <span style={{ color: '#991b1b', fontSize: '0.76rem' }}>Hidden (Consent / Retention)</span>
                                                        )}
                                                    </td>
                                                    <td>{formatDateTime(rec.clinicalDate || rec.createdAt)}</td>
                                                    <td>
                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                                            <span className={statusBadgeClass(rec.consentValid === false ? 'REVOKED' : 'GRANTED')}>
                                                                {rec.consentValid === false ? 'Consent Invalid' : 'Consent Valid'}
                                                            </span>
                                                            <span style={{ fontSize: '0.72rem', color: rec.expired ? '#b91c1c' : '#64748b' }}>
                                                                Erase: {formatDateTime(rec.dataEraseAt)}
                                                            </span>
                                                        </div>
                                                    </td>
                                                    <td>
                                                        <span className={statusBadgeClass(accessible ? 'ACCESSIBLE' : 'REDACTED')}>
                                                            {accessible ? 'Accessible' : (rec.purgedAt ? 'Purged' : 'Redacted')}
                                                        </span>
                                                    </td>
                                                    <td>
                                                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                            {!accessible ? (
                                                                <span className="abdm-m3-badge abdm-m3-badge-danger">
                                                                    <FiLock /> Unavailable
                                                                </span>
                                                            ) : !canDecrypt ? (
                                                                <span className="abdm-m3-badge abdm-m3-badge-neutral" title="FHIR decryption restricted to clinical roles">
                                                                    <FiLock /> Clinical Only
                                                                </span>
                                                            ) : (
                                                                <>
                                                                    <button
                                                                        type="button"
                                                                        className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                                        onClick={() => handleOpenRecordViewer(rec)}
                                                                    >
                                                                        <FiEye /> View FHIR
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                        disabled={!dlGate.allowed || viewerDownloading}
                                                                        title={dlGate.allowed ? 'Download verified FHIR JSON' : dlGate.reason}
                                                                        onClick={() => handleDownloadRecordJson(recId)}
                                                                    >
                                                                        <FiDownload />
                                                                    </button>
                                                                </>
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                            {recordTotalPages > 1 && (
                                <div className="abdm-m3-pagination">
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={recordPage <= 1} onClick={() => setRecordPage((p) => p - 1)}>Prev</button>
                                    <span>Page {recordPage} / {recordTotalPages}</span>
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={recordPage >= recordTotalPages} onClick={() => setRecordPage((p) => p + 1)}>Next</button>
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}

            {/* ======================== TAB 4: AUDIT EVENTS & READINESS ======================== */}
            {activeTab === 'audit' && canInspectAudit && (
                <div>
                    {readiness && (
                        <div style={{ marginBottom: 14 }}>
                            <div className="abdm-m3-meta-grid">
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">M3 Environment / Status</span>
                                    <span className="abdm-m3-meta-val">
                                        {String(readiness.env || 'sandbox').toUpperCase()} • {readiness.readyForLiveHiuTraffic ? 'LIVE READY' : 'GATE RESTRICTED'}
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Facility HIU Scope</span>
                                    <span className="abdm-m3-meta-val">
                                        {readiness.hiuIdConfigured ? `Configured (${readiness.hiuIdSource || 'tenant'})` : 'Not Registered'}
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Fidelius Interop (M3-E)</span>
                                    <span className="abdm-m3-meta-val">{readiness.fideliusInteropVerified ? 'VERIFIED' : 'BLOCKED'}</span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Peer Push Auth / Guard</span>
                                    <span className="abdm-m3-meta-val">
                                        {readiness.dataPushAuthConfigured ? 'JWT/JWKS Verified' : 'Unconfigured'} • {readiness.outboundGuardBlocked ? 'Outbound Blocked' : 'Outbound Permitted'}
                                    </span>
                                </div>
                            </div>
                            {Array.isArray(readiness.blockers) && readiness.blockers.length > 0 && (
                                <div className="abdm-m3-banner abdm-m3-banner-warn" style={{ marginTop: 8 }}>
                                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                    <div>
                                        <strong>Configuration / Sandbox Blockers:</strong> {readiness.blockers.join(' • ')}
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    <div className="abdm-m3-filter-bar">
                        <div className="abdm-m3-search-wrap">
                            <FiSearch className="abdm-m3-search-icon" />
                            <input
                                type="text"
                                value={auditSearch}
                                onChange={(e) => { setAuditSearch(e.target.value); setAuditPage(1); }}
                                placeholder="Search audit action, role, transactionId, reason..."
                                className="abdm-m3-search-input"
                            />
                        </div>
                        <div className="abdm-m3-filter-pills">
                            {['ALL', 'SUCCESS', 'DENIED', 'FAILURE'].map((out) => (
                                <button
                                    key={out}
                                    type="button"
                                    className={`abdm-m3-pill-btn ${auditOutcomeFilter === out ? 'active' : ''}`}
                                    onClick={() => { setAuditOutcomeFilter(out); setAuditPage(1); }}
                                >
                                    {out}
                                </button>
                            ))}
                        </div>
                    </div>

                    {pagedAuditEvents.length === 0 ? (
                        <div className="abdm-m3-empty">No M3 audit events match the current filters.</div>
                    ) : (
                        <>
                            <div className="abdm-m3-table-wrap">
                                <table className="abdm-m3-table">
                                    <thead>
                                        <tr>
                                            <th>Timestamp</th>
                                            <th>Action</th>
                                            <th>Outcome</th>
                                            <th>Actor Role</th>
                                            <th>Correlation</th>
                                            <th>Reason / Context</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {pagedAuditEvents.map((ev, idx) => (
                                            <tr key={ev._id || idx}>
                                                <td>{formatDateTime(ev.occurredAt || ev.createdAt)}</td>
                                                <td className="abdm-m3-mono">{ev.action}</td>
                                                <td><span className={statusBadgeClass(ev.outcome)}>{ev.outcome}</span></td>
                                                <td>{ev.actorRole || '—'}</td>
                                                <td className="abdm-m3-mono">{ev.transactionId || ev.consentId || ev.consentRequestId || '—'}</td>
                                                <td>{ev.reason || '—'}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {auditTotalPages > 1 && (
                                <div className="abdm-m3-pagination">
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={auditPage <= 1} onClick={() => setAuditPage((p) => p - 1)}>Prev</button>
                                    <span>Page {auditPage} / {auditTotalPages}</span>
                                    <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={auditPage >= auditTotalPages} onClick={() => setAuditPage((p) => p + 1)}>Next</button>
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}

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
