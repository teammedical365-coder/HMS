import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import toast from 'react-hot-toast';
import {
    FiLink,
    FiRefreshCw,
    FiPlus,
    FiCode,
    FiMessageSquare,
    FiCheckCircle,
    FiClock,
    FiAlertCircle,
    FiBell,
    FiX,
    FiCopy,
} from 'react-icons/fi';
import {
    getPatientCareContexts,
    getPatientSourceRecords,
    createCareContext,
    getPatientLinkTokenStatus,
    generatePatientLinkToken,
    linkPatientCareContexts,
    notifyCareContextUpdated,
    getPatientSmsNotifications,
    addPatientClinicalRecord,
    previewCareContextFhir,
    formatHipApiError,
} from '../../../utils/abdmHipApi';
import HipSmsDeepLinkModal from './HipSmsDeepLinkModal';
import './AbdmHip.css';

const HI_TYPE_OPTIONS = [
    { value: 'OPConsultation', label: 'OPD Consultation Note' },
    { value: 'Prescription', label: 'Prescription' },
    { value: 'DiagnosticReport', label: 'Diagnostic / Lab Report' },
    { value: 'DischargeSummary', label: 'IPD Discharge Summary' },
    { value: 'HealthDocumentRecord', label: 'Uploaded Health Document' },
    { value: 'ImmunizationRecord', label: 'Immunization Record' },
    { value: 'WellnessRecord', label: 'Wellness / Vitals Record' },
    { value: 'Invoice', label: 'Billing Invoice' },
];

const SOURCE_MODEL_OPTIONS = [
    { value: 'Appointment', label: 'OPD Appointment', defaultHiType: 'OPConsultation', defaultDb: 'master' },
    { value: 'LabReport', label: 'Lab / Diagnostic Report', defaultHiType: 'DiagnosticReport', defaultDb: 'master' },
    { value: 'Admission', label: 'IPD Admission', defaultHiType: 'DischargeSummary', defaultDb: 'tenant' },
    { value: 'ClinicalVisit', label: 'Clinical Intake / Visit', defaultHiType: 'OPConsultation', defaultDb: 'master' },
    { value: 'PharmacyOrder', label: 'Pharmacy Prescription Order', defaultHiType: 'Prescription', defaultDb: 'master' },
    { value: 'Report', label: 'Uploaded Diagnostic Report', defaultHiType: 'HealthDocumentRecord', defaultDb: 'master' },
    { value: 'UserDocument', label: 'Patient Uploaded Document', defaultHiType: 'HealthDocumentRecord', defaultDb: 'master' },
    { value: 'ClinicPatientReport', label: 'Clinic Report File', defaultHiType: 'HealthDocumentRecord', defaultDb: 'master' },
    { value: 'ImmunizationEntry', label: 'Immunization Record', defaultHiType: 'ImmunizationRecord', defaultDb: 'master' },
    { value: 'WellnessEntry', label: 'Wellness & Vitals Assessment', defaultHiType: 'WellnessRecord', defaultDb: 'master' },
    { value: 'IPDVitals', label: 'IPD Vitals Chart', defaultHiType: 'WellnessRecord', defaultDb: 'tenant' },
    { value: 'Invoice', label: 'Billing / Lab Invoice', defaultHiType: 'Invoice', defaultDb: 'master' },
];

const formatRecordPickerOption = (rawDate, title, idStr, status = null) => {
    const d = rawDate ? new Date(rawDate) : null;
    const validDate = d && !Number.isNaN(d.getTime()) ? d : null;
    const dateLabel = validDate
        ? validDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
        : '';
    const dateOnly = validDate ? validDate.toISOString().slice(0, 10) : null;
    const cleanTitle = String(title || 'Clinical Record').trim().slice(0, 80);
    const shortId = idStr.length > 10 ? `...${idStr.slice(-6)}` : idStr;
    const statusSuffix = status ? ` [${status}]` : '';
    const label = `${dateLabel ? `${dateLabel} · ` : ''}${cleanTitle}${statusSuffix} (${shortId})`;
    const display = `${cleanTitle}${dateLabel ? ` - ${dateLabel}` : ''}`.slice(0, 100);
    return { recordDate: dateOnly, label, display };
};

const extractLocalProfileRecords = ({ patient, timeline, records, sourceModel, sourceDb }) => {
    const items = [];
    const seen = new Set();
    const pushItem = (item) => {
        if (!item || !item.sourceRecordId || seen.has(item.sourceRecordId)) return;
        seen.add(item.sourceRecordId);
        items.push(item);
    };

    if (Array.isArray(records)) {
        for (const r of records) {
            if (!r) continue;
            if (r.sourceModel && r.sourceModel !== sourceModel) continue;
            const idStr = String(r.sourceRecordId || r._id || r.id || '').trim();
            if (!idStr) continue;
            const fmt = formatRecordPickerOption(
                r.recordDate || r.appointmentDate || r.createdAt,
                r.display || r.label || r.title || sourceModel,
                idStr,
                r.status
            );
            pushItem({
                sourceRecordId: idStr,
                sourceModel,
                sourceDb: r.sourceDb || sourceDb,
                suggestedHiType: r.suggestedHiType || null,
                recordDate: r.recordDate || fmt.recordDate,
                label: r.label || fmt.label,
                display: r.display || fmt.display,
            });
        }
    }

    if (Array.isArray(timeline)) {
        const timelineTypeForModel = {
            Appointment: 'appointment',
            ClinicalVisit: 'clinicalVisit',
            LabReport: 'labReport',
            PharmacyOrder: 'pharmacyOrder',
        }[sourceModel];

        if (timelineTypeForModel) {
            for (const entry of timeline) {
                if (!entry || entry.type !== timelineTypeForModel) continue;
                const d = entry.data || entry;
                const idStr = String(d._id || d.id || '').trim();
                if (!idStr) continue;
                let title = sourceModel;
                if (sourceModel === 'Appointment') {
                    title = [d.visitType || 'OPD Visit', d.doctorName ? `Dr. ${d.doctorName}` : '', d.department ? `(${d.department})` : '']
                        .filter(Boolean)
                        .join(' ');
                } else if (sourceModel === 'ClinicalVisit') {
                    title = d.intake?.chiefComplaint || d.doctorConsultation?.diagnosis?.[0] || 'Clinical Visit';
                } else if (sourceModel === 'LabReport') {
                    const testNames = Array.isArray(d.tests) ? d.tests.map((t) => t?.testName).filter(Boolean).slice(0, 2) : [];
                    title = testNames.join(', ') || d.reportNumber || 'Lab Report';
                } else if (sourceModel === 'PharmacyOrder') {
                    const count = Array.isArray(d.items) ? d.items.length : 0;
                    title = `Prescription Order (${count} item${count === 1 ? '' : 's'})`;
                }
                const fmt = formatRecordPickerOption(
                    d.appointmentDate || d.visitDate || d.reportDate || entry.date || d.createdAt,
                    title,
                    idStr,
                    d.status
                );
                pushItem({
                    sourceRecordId: idStr,
                    sourceModel,
                    sourceDb,
                    recordDate: fmt.recordDate,
                    label: fmt.label,
                    display: fmt.display,
                });
            }
        }
    }

    if (sourceModel === 'UserDocument' && Array.isArray(patient?.fertilityProfile?.documents)) {
        patient.fertilityProfile.documents.forEach((doc, idx) => {
            if (!doc) return;
            const idStr = String(doc._id || doc.fileId || `index:${idx}`).trim();
            const fmt = formatRecordPickerOption(
                doc.uploadedAt || doc.date,
                doc.fileName || doc.name || doc.docType || 'Patient Document',
                idStr
            );
            pushItem({
                sourceRecordId: idStr,
                sourceModel,
                sourceDb: 'master',
                suggestedHiType: 'HealthDocumentRecord',
                recordDate: fmt.recordDate,
                label: fmt.label,
                display: fmt.display,
            });
        });
    }

    if (sourceModel === 'ClinicPatientReport' && Array.isArray(patient?.reports)) {
        patient.reports.forEach((rep, idx) => {
            if (!rep) return;
            const idStr = String(rep._id || rep.filename || `index:${idx}`).trim();
            const fmt = formatRecordPickerOption(
                rep.uploadedAt || rep.date,
                rep.name || rep.filename || 'Clinic Report',
                idStr
            );
            pushItem({
                sourceRecordId: idStr,
                sourceModel,
                sourceDb: 'master',
                suggestedHiType: 'HealthDocumentRecord',
                recordDate: fmt.recordDate,
                label: fmt.label,
                display: fmt.display,
            });
        });
    }

    return items;
};

const formatDateTime = (value) => {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
};

const formatDateOnly = (value) => {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
    });
};

const todayIsoDate = () => new Date().toISOString().slice(0, 10);

const renderLinkStatusPill = (status, cc = null) => {
    switch (status) {
        case 'LINKED':
            return (
                <span className="abdm-hip-pill abdm-hip-pill--green">
                    <FiCheckCircle size={12} />
                    Linked
                </span>
            );
        case 'LINK_REQUESTED':
            if (cc?.retryAvailable || cc?.stalePending) {
                return (
                    <span className="abdm-hip-pill abdm-hip-pill--amber">
                        <FiAlertCircle size={12} />
                        Pending Timeout — Retry Available
                    </span>
                );
            }
            return (
                <span className="abdm-hip-pill abdm-hip-pill--amber">
                    <FiClock size={12} />
                    Queued / Pending Callback
                </span>
            );
        case 'FAILED':
            return (
                <span className="abdm-hip-pill abdm-hip-pill--red">
                    <FiAlertCircle size={12} />
                    Failed
                </span>
            );
        case 'CREATED':
        default:
            return (
                <span className="abdm-hip-pill abdm-hip-pill--slate">
                    Created (Unlinked)
                </span>
            );
    }
};

const renderTokenStatusPill = (tokenStatus) => {
    const status = tokenStatus?.status || 'NOT_REQUESTED';
    if (status === 'MOCKED' || (tokenStatus?.mocked && !tokenStatus?.isUsable)) {
        return (
            <span className="abdm-hip-pill abdm-hip-pill--amber">
                <FiAlertCircle size={12} />
                Simulated (Mock) — Refresh for Live ABDM
            </span>
        );
    }
    if (status === 'READY' && tokenStatus?.isUsable) {
        return (
            <span className="abdm-hip-pill abdm-hip-pill--green">
                <FiCheckCircle size={12} />
                Token Ready (6 Months)
            </span>
        );
    }
    if (status === 'PENDING') {
        return (
            <span className="abdm-hip-pill abdm-hip-pill--amber">
                <FiClock size={12} />
                Queued / Pending Callback
            </span>
        );
    }
    if (status === 'EXPIRED' || status === 'REVOKED' || status === 'FAILED' || (status === 'READY' && !tokenStatus?.isUsable)) {
        return (
            <span className="abdm-hip-pill abdm-hip-pill--red">
                <FiAlertCircle size={12} />
                {status === 'READY' ? 'Expired' : status}
            </span>
        );
    }
    return (
        <span className="abdm-hip-pill abdm-hip-pill--slate">
            Not Requested
        </span>
    );
};

const HipCareContextPanel = ({
    patient = null,
    patientId: propPatientId = null,
    patientModel = 'User',
    timeline = null,
    records = null,
    className = '',
}) => {
    const resolvedPatientId = propPatientId || patient?._id || patient?.id || null;

    const [careContexts, setCareContexts] = useState([]);
    const [smsNotifications, setSmsNotifications] = useState([]);
    const [tokenStatus, setTokenStatus] = useState(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState('');

    const [selectedRefs, setSelectedRefs] = useState([]);
    const [generatingToken, setGeneratingToken] = useState(false);
    const [tokenRetryCooldownActive, setTokenRetryCooldownActive] = useState(false);
    const linkTokenSubmitRef = useRef(false);
    const tokenCooldownTimerRef = useRef(null);
    const [linkingRefs, setLinkingRefs] = useState(false);
    const [notifyingRef, setNotifyingRef] = useState(null);

    // Modals
    const [smsModalOpen, setSmsModalOpen] = useState(false);
    const [clinicalModalOpen, setClinicalModalOpen] = useState(false);
    const [clinicalRecordType, setClinicalRecordType] = useState('ImmunizationRecord');
    const [clinicalSaving, setClinicalSaving] = useState(false);
    const [clinicalForm, setClinicalForm] = useState({
        vaccineName: '',
        doseNumber: '',
        administeredAt: todayIsoDate(),
        lotNumber: '',
        bloodPressure: '',
        pulse: '',
        temperature: '',
        spo2: '',
        weight: '',
        bloodGlucose: '',
        notes: '',
    });
    const [createModalOpen, setCreateModalOpen] = useState(false);
    const [creatingContext, setCreatingContext] = useState(false);
    const [createError, setCreateError] = useState('');
    const [manualRecordMode, setManualRecordMode] = useState(false);
    const [loadingRecords, setLoadingRecords] = useState(false);
    const [recordsError, setRecordsError] = useState('');
    const [availableRecords, setAvailableRecords] = useState([]);
    const [lastAutoDisplay, setLastAutoDisplay] = useState('');
    const [recordsReloadSeq, setRecordsReloadSeq] = useState(0);
    const [createForm, setCreateForm] = useState({
        hiType: 'OPConsultation',
        sourceDb: 'master',
        sourceModel: 'Appointment',
        sourceRecordId: '',
        recordDate: todayIsoDate(),
        display: '',
    });

    const [fhirModalOpen, setFhirModalOpen] = useState(false);
    const [fhirLoading, setFhirLoading] = useState(false);
    const [fhirPreview, setFhirPreview] = useState(null);
    const [fhirError, setFhirError] = useState('');

    const fetchAll = useCallback(async ({ silent = false } = {}) => {
        if (!resolvedPatientId) return;
        if (!silent) setLoading(true);
        setLoadError('');
        try {
            const [ccRes, tokRes, smsRes] = await Promise.all([
                getPatientCareContexts(resolvedPatientId, { patientModel }),
                getPatientLinkTokenStatus(resolvedPatientId, { patientModel }),
                getPatientSmsNotifications(resolvedPatientId, { patientModel }).catch(() => ({ data: [] })),
            ]);
            setCareContexts(Array.isArray(ccRes?.data) ? ccRes.data : []);
            setTokenStatus(tokRes?.data || { status: 'NOT_REQUESTED', isUsable: false, expiresAt: null });
            setSmsNotifications(Array.isArray(smsRes?.data) ? smsRes.data : []);
        } catch (err) {
            const msg = formatHipApiError(err, 'Unable to load HIP care contexts');
            setLoadError(msg);
        } finally {
            if (!silent) setLoading(false);
        }
    }, [resolvedPatientId, patientModel]);

    useEffect(() => {
        if (!resolvedPatientId) return undefined;
        let cancelled = false;
        const initTimer = setTimeout(() => {
            if (!cancelled) fetchAll();
        }, 0);
        return () => {
            cancelled = true;
            clearTimeout(initTimer);
        };
    }, [resolvedPatientId, fetchAll]);

    useEffect(() => {
        return () => {
            if (tokenCooldownTimerRef.current) {
                clearTimeout(tokenCooldownTimerRef.current);
                tokenCooldownTimerRef.current = null;
            }
        };
    }, []);

    const hasPendingAsyncWork = useMemo(() => {
        if (tokenStatus?.status === 'PENDING') return true;
        if (careContexts.some((cc) => cc.linkStatus === 'LINK_REQUESTED')) return true;
        if (careContexts.some((cc) => cc.metadata?.lastContextNotify?.status === 'PENDING')) return true;
        if (smsNotifications.some((s) => s.status === 'REQUESTED')) return true;
        return false;
    }, [tokenStatus, careContexts, smsNotifications]);

    useEffect(() => {
        if (!hasPendingAsyncWork || !resolvedPatientId) return undefined;
        const intervalId = setInterval(() => {
            fetchAll({ silent: true });
        }, 6000);
        return () => clearInterval(intervalId);
    }, [hasPendingAsyncWork, resolvedPatientId, fetchAll]);

    const linkableCareContexts = useMemo(
        () => careContexts.filter(
            (cc) => cc.linkStatus === 'CREATED' ||
                (cc.linkStatus === 'FAILED' && !cc.maxRetriesReached) ||
                (cc.linkStatus === 'LINKED' && (Boolean(cc.metadata?.mockLinked) || Boolean(cc.isUnverifiedLegacyLink))) ||
                (cc.linkStatus === 'LINK_REQUESTED' && Boolean(cc.retryAvailable))
        ),
        [careContexts]
    );

    const registeredRecordIds = useMemo(
        () => new Set(careContexts.map((cc) => String(cc.sourceRecordId || '').trim()).filter(Boolean)),
        [careContexts]
    );

    const localProfileRecords = useMemo(
        () => extractLocalProfileRecords({
            patient,
            timeline,
            records,
            sourceModel: createForm.sourceModel,
            sourceDb: createForm.sourceDb,
        }),
        [patient, timeline, records, createForm.sourceModel, createForm.sourceDb]
    );

    useEffect(() => {
        if (!createModalOpen || !resolvedPatientId) return undefined;
        let cancelled = false;

        const loadRecords = async () => {
            await Promise.resolve();
            if (cancelled) return;
            setLoadingRecords(true);
            setRecordsError('');
            setAvailableRecords(localProfileRecords);

            try {
                const res = await getPatientSourceRecords(resolvedPatientId, {
                    patientModel,
                    sourceModel: createForm.sourceModel,
                    sourceDb: createForm.sourceDb,
                });
                if (cancelled) return;
                const serverItems = Array.isArray(res?.records)
                    ? res.records
                    : Array.isArray(res?.data)
                        ? res.data
                        : [];
                const merged = [];
                const seen = new Set();
                for (const item of [...serverItems, ...localProfileRecords]) {
                    const idKey = String(item?.sourceRecordId || '').trim();
                    if (!idKey || seen.has(idKey)) continue;
                    seen.add(idKey);
                    merged.push(item);
                }
                setAvailableRecords(merged);
            } catch (err) {
                if (cancelled) return;
                setAvailableRecords(localProfileRecords);
                if (localProfileRecords.length === 0) {
                    setRecordsError(formatHipApiError(err, 'Unable to load patient records'));
                }
            } finally {
                if (!cancelled) setLoadingRecords(false);
            }
        };

        loadRecords();

        return () => {
            cancelled = true;
        };
    }, [
        createModalOpen,
        resolvedPatientId,
        patientModel,
        createForm.sourceModel,
        createForm.sourceDb,
        localProfileRecords,
        recordsReloadSeq,
    ]);

    const toggleSelect = (referenceNumber) => {
        setSelectedRefs((prev) =>
            prev.includes(referenceNumber)
                ? prev.filter((item) => item !== referenceNumber)
                : [...prev, referenceNumber]
        );
    };

    const toggleSelectAll = () => {
        if (selectedRefs.length === linkableCareContexts.length) {
            setSelectedRefs([]);
        } else {
            setSelectedRefs(linkableCareContexts.map((cc) => cc.referenceNumber));
        }
    };

    const handleGenerateToken = async (forceRefresh = false) => {
        if (!resolvedPatientId || linkTokenSubmitRef.current || generatingToken || tokenStatus?.status === 'PENDING' || tokenRetryCooldownActive) {
            return;
        }
        linkTokenSubmitRef.current = true;
        setGeneratingToken(true);
        try {
            const res = await generatePatientLinkToken(resolvedPatientId, {
                patientModel,
                forceRefresh,
            });
            if (res?.reused) {
                setTokenStatus((prev) => ({
                    ...(prev || {}),
                    status: 'READY',
                    isUsable: true,
                    mocked: false,
                    abhaAddress: res.abhaAddress || prev?.abhaAddress || null,
                    issuedAt: res.issuedAt || prev?.issuedAt || null,
                    expiresAt: res.expiresAt || prev?.expiresAt || null,
                    error: null,
                }));
                toast.success('Existing valid 6-month link token is ready');
            } else if (res?.mocked) {
                setTokenStatus((prev) => ({
                    ...(prev || {}),
                    status: 'MOCKED',
                    mocked: true,
                    isUsable: false,
                    abhaAddress: res?.abhaAddress || prev?.abhaAddress || null,
                    requestId: res?.requestId || null,
                    issuedAt: res?.issuedAt || new Date().toISOString(),
                    expiresAt: res?.expiresAt || prev?.expiresAt || null,
                    error: null,
                }));
                toast('Link token simulated locally (Local Mock Mode — not sent to ABDM Gateway)', { icon: '⚠️' });
            } else {
                setTokenStatus((prev) => ({
                    ...(prev || {}),
                    status: res?.status || res?.tokenStatus || 'PENDING',
                    mocked: false,
                    isUsable: false,
                    abhaAddress: res?.abhaAddress || prev?.abhaAddress || null,
                    requestId: res?.requestId || null,
                    issuedAt: null,
                    expiresAt: null,
                    error: null,
                }));
                toast.success('Link token request queued (HTTP 202) — awaiting ABDM callback');
            }
            await fetchAll({ silent: true });
        } catch (err) {
            const errData = err?.response?.data || {};
            const errCode = String(errData?.code || errData?.abdmCode || '').toUpperCase().trim();
            if (err?.response?.status === 409 && errCode === 'LINK_TOKEN_PENDING') {
                setTokenStatus((prev) => ({
                    ...(prev || {}),
                    status: 'PENDING',
                    isUsable: false,
                    requestId: errData.requestId || errData.existingRequestId || prev?.requestId || null,
                    ambiguousTimeout: Boolean(errData.ambiguousTimeout),
                }));
                toast(formatHipApiError(err, 'Link token request is already pending ABDM callback'), { icon: '⏳' });
            } else {
                toast.error(formatHipApiError(err, 'Failed to request link token'));
                if (errCode === 'ABDM-1092' || err?.response?.status === 409) {
                    const cooldownMs = Math.min(15, Math.max(5, Number(errData?.retryAfterSeconds) || 8)) * 1000;
                    setTokenRetryCooldownActive(true);
                    if (tokenCooldownTimerRef.current) {
                        clearTimeout(tokenCooldownTimerRef.current);
                    }
                    tokenCooldownTimerRef.current = setTimeout(() => {
                        setTokenRetryCooldownActive(false);
                        tokenCooldownTimerRef.current = null;
                    }, cooldownMs);
                }
            }
            await fetchAll({ silent: true });
        } finally {
            linkTokenSubmitRef.current = false;
            setGeneratingToken(false);
        }
    };

    const handleLinkSelected = async () => {
        if (!resolvedPatientId || selectedRefs.length === 0) return;
        setLinkingRefs(true);
        try {
            const res = await linkPatientCareContexts(resolvedPatientId, {
                patientModel,
                careContextRefs: selectedRefs,
            });
            setSelectedRefs([]);
            if (res?.mocked) {
                const count = res?.linked || res?.requested || 0;
                toast(`Care context link simulated for ${count} item(s) (Local Mock Mode — not sent to ABDM Gateway)`, { icon: '⚠️' });
            } else if (res?.requested > 0) {
                toast.success(`Link request queued for ${res.requested} care context(s) — awaiting ABDM callback`);
            } else {
                toast.success('Selected care contexts processed');
            }
            await fetchAll({ silent: true });
        } catch (err) {
            toast.error(formatHipApiError(err, 'Failed to link care contexts'));
            await fetchAll({ silent: true });
        } finally {
            setLinkingRefs(false);
        }
    };

    const handleNotifyUpdate = async (referenceNumber) => {
        setNotifyingRef(referenceNumber);
        try {
            await notifyCareContextUpdated(referenceNumber);
            toast.success('Context update notification queued — awaiting ABDM callback');
            await fetchAll({ silent: true });
        } catch (err) {
            toast.error(formatHipApiError(err, 'Failed to notify context update'));
            await fetchAll({ silent: true });
        } finally {
            setNotifyingRef(null);
        }
    };

    const handleOpenFhirPreview = async (referenceNumber) => {
        if (!resolvedPatientId) return;
        setFhirModalOpen(true);
        setFhirLoading(true);
        setFhirPreview(null);
        setFhirError('');
        try {
            const res = await previewCareContextFhir(resolvedPatientId, referenceNumber, { patientModel });
            setFhirPreview(res);
        } catch (err) {
            setFhirError(formatHipApiError(err, 'Failed to build FHIR R4 bundle preview'));
        } finally {
            setFhirLoading(false);
        }
    };

    const handleCopyFhirJson = async () => {
        if (!fhirPreview?.bundle) return;
        try {
            await navigator.clipboard.writeText(JSON.stringify(fhirPreview.bundle, null, 2));
            toast.success('FHIR R4 JSON copied');
        } catch {
            toast.error('Clipboard copy unavailable');
        }
    };

    const handleSourceModelChange = (nextModel) => {
        const meta = SOURCE_MODEL_OPTIONS.find((opt) => opt.value === nextModel);
        setCreateError('');
        setManualRecordMode(false);
        setLastAutoDisplay('');
        setCreateForm((prev) => ({
            ...prev,
            sourceModel: nextModel,
            sourceDb: meta?.defaultDb || prev.sourceDb,
            hiType: meta?.defaultHiType || prev.hiType,
            sourceRecordId: '',
            display: '',
        }));
    };

    const handleSelectExistingRecord = (selectedId) => {
        setCreateError('');
        if (!selectedId) {
            setCreateForm((prev) => ({ ...prev, sourceRecordId: '' }));
            return;
        }
        const chosen = availableRecords.find((item) => item.sourceRecordId === selectedId);
        if (!chosen) {
            setCreateForm((prev) => ({ ...prev, sourceRecordId: selectedId }));
            return;
        }
        const suggestedDisplay = chosen.display || '';
        setLastAutoDisplay(suggestedDisplay);
        setCreateForm((prev) => ({
            ...prev,
            sourceRecordId: chosen.sourceRecordId,
            sourceDb: chosen.sourceDb || prev.sourceDb,
            hiType: chosen.suggestedHiType || prev.hiType,
            recordDate: chosen.recordDate || prev.recordDate,
            display: !prev.display || prev.display === lastAutoDisplay ? suggestedDisplay : prev.display,
        }));
    };

    const handleAddClinicalRecord = async (e) => {
        e.preventDefault();
        if (!resolvedPatientId) return;
        setClinicalSaving(true);
        try {
            const res = await addPatientClinicalRecord(resolvedPatientId, {
                patientModel,
                recordType: clinicalRecordType,
                ...clinicalForm,
            });
            if (res?.success) {
                await createCareContext({
                    patientId: resolvedPatientId,
                    patientModel,
                    hiType: res.recordType,
                    sourceDb: 'master',
                    sourceModel: res.sourceModel,
                    sourceRecordId: res.sourceRecordId,
                    recordDate: res.recordDate,
                    display: res.display,
                });
                toast.success(`${res.recordType} saved and registered as Care Context`);
                setClinicalModalOpen(false);
                setClinicalForm({
                    vaccineName: '',
                    doseNumber: '',
                    administeredAt: todayIsoDate(),
                    lotNumber: '',
                    bloodPressure: '',
                    pulse: '',
                    temperature: '',
                    spo2: '',
                    weight: '',
                    bloodGlucose: '',
                    notes: '',
                });
                await fetchAll({ silent: true });
            }
        } catch (err) {
            toast.error(formatHipApiError(err, 'Failed to record clinical entry'));
        } finally {
            setClinicalSaving(false);
        }
    };

    const handleCreateSubmit = async (e) => {
        e.preventDefault();
        if (!resolvedPatientId) return;
        if (!createForm.sourceRecordId.trim()) {
            setCreateError(
                manualRecordMode
                    ? 'Please enter the Record ID to link this health record.'
                    : availableRecords.length > 0
                        ? 'Please select a patient record from the dropdown (or switch to manual ID entry).'
                        : 'No matching records are available yet for this patient. Switch Record Category or enter a Record ID manually.'
            );
            return;
        }
        setCreatingContext(true);
        setCreateError('');
        try {
            await createCareContext({
                patientId: resolvedPatientId,
                patientModel,
                hiType: createForm.hiType,
                sourceDb: createForm.sourceDb,
                sourceModel: createForm.sourceModel.trim(),
                sourceRecordId: createForm.sourceRecordId.trim(),
                recordDate: createForm.recordDate || todayIsoDate(),
                display: createForm.display.trim() || `${createForm.hiType} - ${createForm.recordDate || todayIsoDate()}`,
            });
            toast.success('Health record added as ABDM care context');
            setCreateModalOpen(false);
            setManualRecordMode(false);
            setLastAutoDisplay('');
            setCreateForm((prev) => ({ ...prev, sourceRecordId: '', display: '' }));
            await fetchAll({ silent: true });
        } catch (err) {
            const msg = formatHipApiError(err, 'Unable to register care context right now');
            setCreateError(msg);
            toast.error(msg);
        } finally {
            setCreatingContext(false);
        }
    };

    if (!resolvedPatientId) {
        return null;
    }

    const isTokenPending = tokenStatus?.status === 'PENDING';
    const isTokenExpired = tokenStatus?.status === 'EXPIRED' || (tokenStatus?.status === 'READY' && !tokenStatus?.isUsable);
    const tokenIsUsable = Boolean(tokenStatus?.status === 'READY' && tokenStatus?.isUsable);
    const tokenBannerModifier = tokenIsUsable
        ? 'abdm-hip-banner--ready'
        : (isTokenPending || tokenStatus?.status === 'MOCKED')
            ? 'abdm-hip-banner--pending'
            : (isTokenExpired || tokenStatus?.status === 'FAILED' || tokenStatus?.status === 'REVOKED')
                ? 'abdm-hip-banner--expired'
                : '';

    const abhaAddressDisplay = tokenStatus?.abhaAddress || patient?.abdm?.abhaAddress || patient?.abhaAddress || '';
    const defaultSmsSummary = careContexts[0]?.display || 'Clinical Health Records Available';

    return (
        <div className={`abdm-hip-card abdm-hip-stack ${className}`}>
            {/* Header */}
            <div className="abdm-hip-header">
                <div className="abdm-hip-title-group">
                    <h3 className="abdm-hip-title">
                        <FiLink size={16} />
                        ABDM HIP Care Contexts & Linking (HIE-CM v3)
                    </h3>
                    <p className="abdm-hip-subtitle">
                        Manage patient Care Contexts, 6-month HIP Link Tokens, FHIR R4 previews, and PHR SMS deep-links.
                    </p>
                </div>

                <div className="abdm-hip-actions">
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                        onClick={() => fetchAll()}
                        disabled={loading}
                    >
                        <FiRefreshCw size={13} />
                        Refresh
                    </button>
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                        onClick={() => setSmsModalOpen(true)}
                    >
                        <FiMessageSquare size={13} />
                        Send SMS Deep-Link
                    </button>
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                        onClick={() => setClinicalModalOpen(true)}
                    >
                        <FiPlus size={13} />
                        Record Vitals / Immunization
                    </button>
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                        onClick={() => {
                            setCreateError('');
                            setManualRecordMode(false);
                            setLastAutoDisplay('');
                            setCreateModalOpen(true);
                        }}
                    >
                        <FiPlus size={13} />
                        Create Care Context
                    </button>
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--primary abdm-hip-btn--sm"
                        disabled={selectedRefs.length === 0 || !tokenIsUsable || linkingRefs}
                        title={
                            !tokenIsUsable
                                ? 'Generate and confirm a valid 6-month Link Token first'
                                : 'Queue HIP-initiated linking for selected Care Contexts'
                        }
                        onClick={handleLinkSelected}
                    >
                        <FiLink size={13} />
                        {linkingRefs ? 'Queuing Link...' : `Link Selected (${selectedRefs.length})`}
                    </button>
                </div>
            </div>

            {/* 6-Month Link Token Banner */}
            <div className={`abdm-hip-banner ${tokenBannerModifier}`}>
                <div className="abdm-hip-banner-info">
                    <strong style={{ fontSize: 12.5 }}>6-Month HIP Link Token:</strong>
                    {renderTokenStatusPill(tokenStatus)}
                    {abhaAddressDisplay && (
                        <span className="abdm-hip-mono">ABHA: {abhaAddressDisplay}</span>
                    )}
                </div>

                <div className="abdm-hip-banner-meta">
                    {!isTokenPending && tokenStatus?.expiresAt && (
                        <span>Expires: <strong>{formatDateTime(tokenStatus.expiresAt)}</strong></span>
                    )}
                    {isTokenPending && tokenStatus?.requestId && (
                        <span className="abdm-hip-mono">
                            Req: {tokenStatus.requestId.slice(0, 8)}…
                            {tokenStatus?.ambiguousTimeout ? ' (Gateway timeout — checking callback)' : ' (Awaiting callback)'}
                        </span>
                    )}
                    {tokenStatus?.error?.message && (
                        <span style={{ color: '#b91c1c' }}>
                            {tokenStatus.error.code ? `[${tokenStatus.error.code}] ` : ''}
                            {tokenStatus.error.message}
                        </span>
                    )}
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                        disabled={generatingToken || isTokenPending || tokenRetryCooldownActive}
                        title={
                            isTokenPending
                                ? 'Link token request is currently pending ABDM Gateway callback'
                                : tokenRetryCooldownActive
                                    ? 'Please wait briefly before retrying to avoid duplicate ABDM-1092 requests'
                                    : undefined
                        }
                        onClick={() => handleGenerateToken(Boolean(tokenIsUsable || tokenStatus?.mocked))}
                    >
                        {generatingToken
                            ? 'Requesting...'
                            : isTokenPending
                                ? 'Request Pending Callback...'
                                : tokenRetryCooldownActive
                                    ? 'Please Wait Before Retry...'
                                    : tokenIsUsable
                                        ? 'Force Refresh Token'
                                        : tokenStatus?.status === 'MOCKED'
                                            ? 'Generate Live 6-Month Token'
                                            : tokenStatus?.status === 'FAILED'
                                                ? 'Retry Link Token Generation'
                                                : isTokenExpired
                                                    ? 'Renew Expired Link Token'
                                                    : 'Generate 6-Month Link Token'}
                    </button>
                </div>
            </div>

            {loadError && <div className="abdm-hip-error-box">{loadError}</div>}

            {/* Care Contexts Table */}
            {loading && careContexts.length === 0 ? (
                <div className="abdm-hip-empty">Loading ABDM care contexts...</div>
            ) : careContexts.length === 0 ? (
                <div className="abdm-hip-empty">
                    No HIP care contexts recorded for this patient yet. Records auto-register when OPD visits, lab diagnostics, or IPD discharges complete, or you can add one manually.
                </div>
            ) : (
                <div className="abdm-hip-table-wrap">
                    <table className="abdm-hip-table">
                        <thead>
                            <tr>
                                <th style={{ width: 36 }}>
                                    <input
                                        type="checkbox"
                                        aria-label="Select all linkable care contexts"
                                        checked={
                                            linkableCareContexts.length > 0 &&
                                            selectedRefs.length === linkableCareContexts.length
                                        }
                                        disabled={linkableCareContexts.length === 0}
                                        onChange={toggleSelectAll}
                                    />
                                </th>
                                <th>Reference Number</th>
                                <th>Care Context Display</th>
                                <th>HI Type</th>
                                <th>Record Date</th>
                                <th>Link Status</th>
                                <th style={{ textAlign: 'right' }}>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {careContexts.map((cc) => {
                                const isMockLinked = cc.linkStatus === 'LINKED' && (Boolean(cc.metadata?.mockLinked) || Boolean(cc.isUnverifiedLegacyLink));
                                const isStaleRetryable = cc.linkStatus === 'LINK_REQUESTED' && Boolean(cc.retryAvailable);
                                const linkable = cc.linkStatus === 'CREATED' || (cc.linkStatus === 'FAILED' && !cc.maxRetriesReached) || isMockLinked || isStaleRetryable;
                                const lastNotify = cc.metadata?.lastContextNotify || null;
                                const isNotifyPending = Boolean(lastNotify?.status === 'PENDING' && !cc.notifyStalePending);
                                const checked = selectedRefs.includes(cc.referenceNumber);
                                return (
                                    <tr key={cc._id || cc.referenceNumber}>
                                        <td>
                                            <input
                                                type="checkbox"
                                                aria-label={`Select ${cc.referenceNumber}`}
                                                checked={checked}
                                                disabled={!linkable}
                                                onChange={() => toggleSelect(cc.referenceNumber)}
                                            />
                                        </td>
                                        <td>
                                            <span className="abdm-hip-mono">{cc.referenceNumber}</span>
                                        </td>
                                        <td>
                                            <div style={{ fontWeight: 600, color: '#0f172a' }}>{cc.display}</div>
                                            <div className="abdm-hip-muted">
                                                {cc.sourceDb} · {cc.sourceModel} ({cc.sourceRecordId})
                                            </div>
                                        </td>
                                        <td>
                                            <span className="abdm-hip-pill abdm-hip-pill--blue">{cc.hiType}</span>
                                        </td>
                                        <td>{formatDateOnly(cc.recordDate)}</td>
                                        <td>
                                            <div className="abdm-hip-stack" style={{ gap: 4 }}>
                                                <div>
                                                    {isMockLinked ? (
                                                        <span className="abdm-hip-pill abdm-hip-pill--amber">
                                                            <FiAlertCircle size={12} />
                                                            Simulated (Mock)
                                                        </span>
                                                    ) : (
                                                        renderLinkStatusPill(cc.linkStatus, cc)
                                                    )}
                                                </div>
                                                {isMockLinked && (
                                                    <span className="abdm-hip-muted" style={{ color: '#92400e' }}>
                                                        Local mock only — select &amp; link for live ABDM Gateway
                                                    </span>
                                                )}
                                                {isStaleRetryable && (
                                                    <span className="abdm-hip-muted" style={{ color: '#92400e' }}>
                                                        Callback window elapsed — select &amp; retry linking
                                                    </span>
                                                )}
                                                {cc.linkStatus === 'LINKED' && !isMockLinked && cc.linkedAt && (
                                                    <span className="abdm-hip-muted">
                                                        {cc.linkMethod === 'USER_INITIATED' ? 'User Linked' : 'HIP Linked'} · {formatDateOnly(cc.linkedAt)}
                                                    </span>
                                                )}
                                                {lastNotify?.status && (
                                                    <span
                                                        className={`abdm-hip-pill ${
                                                            lastNotify.status === 'ACKNOWLEDGED'
                                                                ? 'abdm-hip-pill--green'
                                                                : lastNotify.status === 'FAILED'
                                                                    ? 'abdm-hip-pill--red'
                                                                    : 'abdm-hip-pill--amber'
                                                        }`}
                                                        style={{ fontSize: 10.5 }}
                                                    >
                                                        Notify: {lastNotify.status === 'PENDING' && cc.notifyStalePending ? 'PENDING (Retry Available)' : lastNotify.status}
                                                    </span>
                                                )}
                                                {lastNotify?.status === 'FAILED' && lastNotify?.error?.message && (
                                                    <span style={{ fontSize: 11.5, color: '#b91c1c' }}>
                                                        Notify {lastNotify.error.code ? `[${lastNotify.error.code}] ` : ''}{lastNotify.error.message}
                                                    </span>
                                                )}
                                                {cc.linkStatus === 'FAILED' && cc.error?.message && (
                                                    <span style={{ fontSize: 11.5, color: '#b91c1c' }}>
                                                        {cc.error.code ? `${cc.error.code}: ` : ''}{cc.error.message}
                                                    </span>
                                                )}
                                                {cc.linkStatus === 'FAILED' && (
                                                    <span className="abdm-hip-muted" style={{ fontSize: 11 }}>
                                                        {cc.maxRetriesReached
                                                            ? `Max retries reached (${cc.retryCount || 0}/${cc.maxRetries || 5})`
                                                            : cc.retryAvailable
                                                                ? 'Retry available'
                                                                : cc.nextRetryAt
                                                                    ? `Retry cooldown until ${formatDateTime(cc.nextRetryAt)}`
                                                                    : null}
                                                    </span>
                                                )}
                                            </div>
                                        </td>
                                        <td>
                                            <div className="abdm-hip-actions" style={{ justifyContent: 'flex-end' }}>
                                                <button
                                                    type="button"
                                                    className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                                                    onClick={() => handleOpenFhirPreview(cc.referenceNumber)}
                                                >
                                                    <FiCode size={12} />
                                                    Preview FHIR
                                                </button>
                                                {cc.linkStatus === 'LINKED' && !isMockLinked && (
                                                    <button
                                                        type="button"
                                                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                                                        disabled={notifyingRef === cc.referenceNumber || isNotifyPending}
                                                        title={isNotifyPending ? 'Context update notification is awaiting ABDM callback acknowledgement' : undefined}
                                                        onClick={() => handleNotifyUpdate(cc.referenceNumber)}
                                                    >
                                                        <FiBell size={12} />
                                                        {notifyingRef === cc.referenceNumber
                                                            ? 'Queuing...'
                                                            : isNotifyPending
                                                                ? 'Notify Pending...'
                                                                : 'Notify Update'}
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {/* SMS Deep-Link Notification History */}
            {smsNotifications.length > 0 && (
                <div style={{ marginTop: 12, border: '1px solid #e2e8f0', borderRadius: 10, padding: '12px 14px', background: '#f8fafc' }}>
                    <div style={{ fontWeight: 700, fontSize: 13, color: '#0f172a', marginBottom: 8 }}>
                        PHR SMS Deep-Link Delivery History ({smsNotifications.length})
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {smsNotifications.slice(0, 8).map((s) => (
                            <div key={s._id || s.requestId} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 10px', fontSize: 12 }}>
                                <div>
                                    <strong>{s.phoneNoMasked || 'Masked Mobile'}</strong> · {s.careContextInfo || 'Medical Records'}
                                    <div className="abdm-hip-muted">
                                        Sent: {formatDateTime(s.createdAt)} {s.notifiedAt ? `· Callback: ${formatDateTime(s.notifiedAt)}` : ''}
                                        {s.error?.message ? ` · Error: ${s.error.code || ''} ${s.error.message}` : ''}
                                    </div>
                                </div>
                                <span
                                    className={`abdm-hip-pill ${
                                        s.status === 'ACKNOWLEDGED'
                                            ? 'abdm-hip-pill--green'
                                            : s.status === 'FAILED'
                                                ? 'abdm-hip-pill--red'
                                                : 'abdm-hip-pill--amber'
                                    }`}
                                >
                                    {s.status}
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* SMS Deep-Link Modal */}
            <HipSmsDeepLinkModal
                isOpen={smsModalOpen}
                onClose={() => setSmsModalOpen(false)}
                patientId={resolvedPatientId}
                patientModel={patientModel}
                patient={patient}
                defaultCareContextInfo={defaultSmsSummary}
                onSent={() => fetchAll({ silent: true })}
            />

            {/* Record Immunization / Wellness Entry Modal */}
            {clinicalModalOpen && (
                <div className="abdm-hip-modal-backdrop" role="dialog" aria-modal="true">
                    <div className="abdm-hip-modal">
                        <div className="abdm-hip-modal-header">
                            <h4 className="abdm-hip-modal-title">Record Clinical Immunization / Wellness Vitals</h4>
                            <button type="button" className="abdm-hip-btn abdm-hip-btn--ghost abdm-hip-btn--sm" onClick={() => setClinicalModalOpen(false)}>
                                <FiX size={16} />
                            </button>
                        </div>
                        <form onSubmit={handleAddClinicalRecord}>
                            <div className="abdm-hip-modal-body">
                                <div className="abdm-hip-field">
                                    <label className="abdm-hip-label">Record Type</label>
                                    <select className="abdm-hip-select" value={clinicalRecordType} onChange={(e) => setClinicalRecordType(e.target.value)}>
                                        <option value="ImmunizationRecord">Immunization Record (Vaccine)</option>
                                        <option value="WellnessRecord">Wellness &amp; Vitals Record</option>
                                    </select>
                                </div>
                                {clinicalRecordType === 'ImmunizationRecord' ? (
                                    <div className="abdm-hip-grid-2">
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Vaccine Name *</label>
                                            <input type="text" className="abdm-hip-input" required placeholder="e.g. Td / Influenza / COVID-19" value={clinicalForm.vaccineName} onChange={(e) => setClinicalForm((p) => ({ ...p, vaccineName: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Dose Number</label>
                                            <input type="text" className="abdm-hip-input" placeholder="e.g. Dose 1" value={clinicalForm.doseNumber} onChange={(e) => setClinicalForm((p) => ({ ...p, doseNumber: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Date Administered</label>
                                            <input type="date" className="abdm-hip-input" value={clinicalForm.administeredAt} onChange={(e) => setClinicalForm((p) => ({ ...p, administeredAt: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Batch / Lot Number</label>
                                            <input type="text" className="abdm-hip-input" value={clinicalForm.lotNumber} onChange={(e) => setClinicalForm((p) => ({ ...p, lotNumber: e.target.value }))} />
                                        </div>
                                    </div>
                                ) : (
                                    <div className="abdm-hip-grid-2">
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Blood Pressure (mmHg)</label>
                                            <input type="text" className="abdm-hip-input" placeholder="120/80" value={clinicalForm.bloodPressure} onChange={(e) => setClinicalForm((p) => ({ ...p, bloodPressure: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Pulse (/min)</label>
                                            <input type="number" className="abdm-hip-input" placeholder="72" value={clinicalForm.pulse} onChange={(e) => setClinicalForm((p) => ({ ...p, pulse: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Temperature (degF)</label>
                                            <input type="number" step="0.1" className="abdm-hip-input" placeholder="98.6" value={clinicalForm.temperature} onChange={(e) => setClinicalForm((p) => ({ ...p, temperature: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">SpO2 (%)</label>
                                            <input type="number" className="abdm-hip-input" placeholder="98" value={clinicalForm.spo2} onChange={(e) => setClinicalForm((p) => ({ ...p, spo2: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Weight (kg)</label>
                                            <input type="number" step="0.1" className="abdm-hip-input" value={clinicalForm.weight} onChange={(e) => setClinicalForm((p) => ({ ...p, weight: e.target.value }))} />
                                        </div>
                                        <div className="abdm-hip-field">
                                            <label className="abdm-hip-label">Blood Glucose (mg/dL)</label>
                                            <input type="number" className="abdm-hip-input" value={clinicalForm.bloodGlucose} onChange={(e) => setClinicalForm((p) => ({ ...p, bloodGlucose: e.target.value }))} />
                                        </div>
                                    </div>
                                )}
                                <div className="abdm-hip-field">
                                    <label className="abdm-hip-label">Clinical Notes</label>
                                    <input type="text" className="abdm-hip-input" value={clinicalForm.notes} onChange={(e) => setClinicalForm((p) => ({ ...p, notes: e.target.value }))} />
                                </div>
                            </div>
                            <div className="abdm-hip-modal-footer">
                                <button type="button" className="abdm-hip-btn abdm-hip-btn--secondary" onClick={() => setClinicalModalOpen(false)}>Cancel</button>
                                <button type="submit" className="abdm-hip-btn abdm-hip-btn--primary" disabled={clinicalSaving}>
                                    {clinicalSaving ? 'Saving...' : 'Save & Register Care Context'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Manual Create Care Context Modal */}
            {createModalOpen && (
                <div className="abdm-hip-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="abdm-hip-create-title">
                    <div className="abdm-hip-modal">
                        <div className="abdm-hip-modal-header">
                            <h4 id="abdm-hip-create-title" className="abdm-hip-modal-title">
                                Register HIP Care Context
                            </h4>
                            <button
                                type="button"
                                className="abdm-hip-btn abdm-hip-btn--ghost abdm-hip-btn--sm"
                                onClick={() => setCreateModalOpen(false)}
                                aria-label="Close modal"
                            >
                                <FiX size={16} />
                            </button>
                        </div>
                        <form onSubmit={handleCreateSubmit}>
                            <div className="abdm-hip-modal-body">
                                <div className="abdm-hip-grid-2">
                                    <div className="abdm-hip-field">
                                        <label htmlFor="abdm-cc-sourceModel" className="abdm-hip-label">Record Category (Source Model)</label>
                                        <select
                                            id="abdm-cc-sourceModel"
                                            className="abdm-hip-select"
                                            value={createForm.sourceModel}
                                            onChange={(e) => handleSourceModelChange(e.target.value)}
                                        >
                                            {SOURCE_MODEL_OPTIONS.map((m) => (
                                                <option key={m.value} value={m.value}>{m.label}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="abdm-hip-field">
                                        <label htmlFor="abdm-cc-hiType" className="abdm-hip-label">Health Record Type</label>
                                        <select
                                            id="abdm-cc-hiType"
                                            className="abdm-hip-select"
                                            value={createForm.hiType}
                                            onChange={(e) => setCreateForm((p) => ({ ...p, hiType: e.target.value }))}
                                        >
                                            {HI_TYPE_OPTIONS.map((t) => (
                                                <option key={t.value} value={t.value}>{t.label}</option>
                                            ))}
                                        </select>
                                    </div>
                                </div>

                                <div className="abdm-hip-field">
                                    <div className="abdm-hip-field-header">
                                        <label
                                            htmlFor={manualRecordMode ? 'abdm-cc-sourceRecordId' : 'abdm-cc-recordPicker'}
                                            className="abdm-hip-label"
                                        >
                                            {manualRecordMode ? 'Record Reference ID (Manual Entry)' : 'Select Patient Record'}
                                        </label>
                                        <button
                                            type="button"
                                            className="abdm-hip-link-btn"
                                            onClick={() => {
                                                setCreateError('');
                                                setManualRecordMode((prev) => !prev);
                                            }}
                                        >
                                            {manualRecordMode ? 'Choose from patient records' : 'Enter ID manually'}
                                        </button>
                                    </div>

                                    {manualRecordMode ? (
                                        <input
                                            id="abdm-cc-sourceRecordId"
                                            type="text"
                                            className="abdm-hip-input"
                                            placeholder="Enter record ID (e.g., Mongo ObjectId or uploaded document ID)"
                                            value={createForm.sourceRecordId}
                                            onChange={(e) => setCreateForm((p) => ({ ...p, sourceRecordId: e.target.value }))}
                                        />
                                    ) : (
                                        <>
                                            <select
                                                id="abdm-cc-recordPicker"
                                                className="abdm-hip-select"
                                                disabled={loadingRecords}
                                                value={createForm.sourceRecordId}
                                                onChange={(e) => handleSelectExistingRecord(e.target.value)}
                                            >
                                                <option value="">
                                                    {loadingRecords
                                                        ? 'Loading records for this patient...'
                                                        : availableRecords.length > 0
                                                            ? `-- Select a ${SOURCE_MODEL_OPTIONS.find((o) => o.value === createForm.sourceModel)?.label || createForm.sourceModel} (${availableRecords.length} found) --`
                                                            : `-- No ${SOURCE_MODEL_OPTIONS.find((o) => o.value === createForm.sourceModel)?.label || createForm.sourceModel} records found --`}
                                                </option>
                                                {availableRecords.map((rec) => {
                                                    const alreadyAdded = registeredRecordIds.has(rec.sourceRecordId);
                                                    return (
                                                        <option key={rec.sourceRecordId} value={rec.sourceRecordId}>
                                                            {rec.label}{alreadyAdded ? ' — Already added' : ''}
                                                        </option>
                                                    );
                                                })}
                                            </select>

                                            {!loadingRecords && recordsError && (
                                                <div className="abdm-hip-error-box" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                                    <span>
                                                        Unable to load this patient&apos;s records automatically ({recordsError}). You can retry or switch to manual ID entry.
                                                    </span>
                                                    <button
                                                        type="button"
                                                        className="abdm-hip-link-btn"
                                                        onClick={() => setRecordsReloadSeq((n) => n + 1)}
                                                    >
                                                        Retry
                                                    </button>
                                                </div>
                                            )}

                                            {!loadingRecords && !recordsError && availableRecords.length === 0 && (
                                                <div className="abdm-hip-info-box">
                                                    No {SOURCE_MODEL_OPTIONS.find((o) => o.value === createForm.sourceModel)?.label || createForm.sourceModel} records exist for this patient yet. Complete a visit/report first, pick another Record Category, or click <strong>Enter ID manually</strong>.
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>

                                <div className="abdm-hip-grid-2">
                                    <div className="abdm-hip-field">
                                        <label htmlFor="abdm-cc-recordDate" className="abdm-hip-label">Record Date</label>
                                        <input
                                            id="abdm-cc-recordDate"
                                            type="date"
                                            className="abdm-hip-input"
                                            value={createForm.recordDate}
                                            onChange={(e) => setCreateForm((p) => ({ ...p, recordDate: e.target.value }))}
                                        />
                                    </div>
                                    <div className="abdm-hip-field">
                                        <label htmlFor="abdm-cc-sourceDb" className="abdm-hip-label">Record Storage Location</label>
                                        <select
                                            id="abdm-cc-sourceDb"
                                            className="abdm-hip-select"
                                            value={createForm.sourceDb}
                                            onChange={(e) => setCreateForm((p) => ({ ...p, sourceDb: e.target.value }))}
                                        >
                                            <option value="master">Standard Patient Records (OPD / Lab / Reports)</option>
                                            <option value="tenant">Inpatient Department Records (IPD Admissions)</option>
                                        </select>
                                    </div>
                                </div>

                                <div className="abdm-hip-field">
                                    <label htmlFor="abdm-cc-display" className="abdm-hip-label">Display Name Shown to Patient (max 100 chars)</label>
                                    <input
                                        id="abdm-cc-display"
                                        type="text"
                                        className="abdm-hip-input"
                                        maxLength={100}
                                        placeholder="e.g., OPD Consultation - 08 Dec 2026"
                                        value={createForm.display}
                                        onChange={(e) => setCreateForm((p) => ({ ...p, display: e.target.value }))}
                                    />
                                </div>

                                {createError && <div className="abdm-hip-error-box">{createError}</div>}
                            </div>

                            <div className="abdm-hip-modal-footer">
                                <button
                                    type="button"
                                    className="abdm-hip-btn abdm-hip-btn--secondary"
                                    onClick={() => setCreateModalOpen(false)}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    className="abdm-hip-btn abdm-hip-btn--primary"
                                    disabled={creatingContext}
                                >
                                    <FiPlus size={14} />
                                    {creatingContext ? 'Creating...' : 'Create Care Context'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* FHIR R4 Preview Modal */}
            {fhirModalOpen && (
                <div className="abdm-hip-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="abdm-hip-fhir-title">
                    <div className="abdm-hip-modal abdm-hip-modal--wide">
                        <div className="abdm-hip-modal-header">
                            <h4 id="abdm-hip-fhir-title" className="abdm-hip-modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <FiCode size={16} />
                                NRCeS FHIR R4 Bundle Preview
                                {fhirPreview?.hiType && (
                                    <span className="abdm-hip-pill abdm-hip-pill--blue">{fhirPreview.hiType}</span>
                                )}
                            </h4>
                            <button
                                type="button"
                                className="abdm-hip-btn abdm-hip-btn--ghost abdm-hip-btn--sm"
                                onClick={() => setFhirModalOpen(false)}
                                aria-label="Close modal"
                            >
                                <FiX size={16} />
                            </button>
                        </div>

                        <div className="abdm-hip-modal-body">
                            {fhirLoading ? (
                                <div className="abdm-hip-empty">Generating FHIR R4 bundle from clinical record...</div>
                            ) : fhirError ? (
                                <div className="abdm-hip-error-box">{fhirError}</div>
                            ) : fhirPreview ? (
                                <>
                                    <div className={`abdm-hip-banner ${fhirPreview.valid ? 'abdm-hip-banner--ready' : 'abdm-hip-banner--expired'}`}>
                                        <div className="abdm-hip-banner-info">
                                            <span className={`abdm-hip-pill ${fhirPreview.valid ? 'abdm-hip-pill--green' : 'abdm-hip-pill--red'}`}>
                                                {fhirPreview.valid ? 'Valid NRCeS FHIR R4 Bundle' : 'Validation Errors Detected'}
                                            </span>
                                            <span className="abdm-hip-mono">{fhirPreview.referenceNumber}</span>
                                        </div>
                                        <button
                                            type="button"
                                            className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                                            onClick={handleCopyFhirJson}
                                        >
                                            <FiCopy size={12} />
                                            Copy JSON
                                        </button>
                                    </div>

                                    {!fhirPreview.valid && Array.isArray(fhirPreview.validationErrors) && fhirPreview.validationErrors.length > 0 && (
                                        <div className="abdm-hip-error-box">
                                            {fhirPreview.validationErrors.join(' | ')}
                                        </div>
                                    )}

                                    <pre className="abdm-hip-pre">
                                        {JSON.stringify(fhirPreview.bundle, null, 2)}
                                    </pre>
                                </>
                            ) : null}
                        </div>

                        <div className="abdm-hip-modal-footer">
                            <button
                                type="button"
                                className="abdm-hip-btn abdm-hip-btn--secondary"
                                onClick={() => setFhirModalOpen(false)}
                            >
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default HipCareContextPanel;
