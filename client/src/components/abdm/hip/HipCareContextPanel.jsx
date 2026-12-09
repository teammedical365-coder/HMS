import React, { useState, useEffect, useCallback, useMemo } from 'react';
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
    previewCareContextFhir,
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
    { value: 'Invoice', label: 'Billing / Invoice', defaultHiType: 'Invoice', defaultDb: 'master' },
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

const renderLinkStatusPill = (status) => {
    switch (status) {
        case 'LINKED':
            return (
                <span className="abdm-hip-pill abdm-hip-pill--green">
                    <FiCheckCircle size={12} />
                    Linked
                </span>
            );
        case 'LINK_REQUESTED':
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
    const [tokenStatus, setTokenStatus] = useState(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState('');

    const [selectedRefs, setSelectedRefs] = useState([]);
    const [generatingToken, setGeneratingToken] = useState(false);
    const [linkingRefs, setLinkingRefs] = useState(false);
    const [notifyingRef, setNotifyingRef] = useState(null);

    // Modals
    const [smsModalOpen, setSmsModalOpen] = useState(false);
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
            const [ccRes, tokRes] = await Promise.all([
                getPatientCareContexts(resolvedPatientId, { patientModel }),
                getPatientLinkTokenStatus(resolvedPatientId, { patientModel }),
            ]);
            setCareContexts(Array.isArray(ccRes?.data) ? ccRes.data : []);
            setTokenStatus(tokRes?.data || { status: 'NOT_REQUESTED', isUsable: false, expiresAt: null });
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Unable to load HIP care contexts';
            setLoadError(msg);
        } finally {
            if (!silent) setLoading(false);
        }
    }, [resolvedPatientId, patientModel]);

    useEffect(() => {
        fetchAll();
    }, [fetchAll]);

    const hasPendingAsyncWork = useMemo(() => {
        if (tokenStatus?.status === 'PENDING') return true;
        return careContexts.some((cc) => cc.linkStatus === 'LINK_REQUESTED');
    }, [tokenStatus, careContexts]);

    useEffect(() => {
        if (!hasPendingAsyncWork || !resolvedPatientId) return undefined;
        const intervalId = setInterval(() => {
            fetchAll({ silent: true });
        }, 6000);
        return () => clearInterval(intervalId);
    }, [hasPendingAsyncWork, resolvedPatientId, fetchAll]);

    const linkableCareContexts = useMemo(
        () => careContexts.filter((cc) => cc.linkStatus === 'CREATED' || cc.linkStatus === 'FAILED'),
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
        setLoadingRecords(true);
        setRecordsError('');
        setAvailableRecords(localProfileRecords);

        getPatientSourceRecords(resolvedPatientId, {
            patientModel,
            sourceModel: createForm.sourceModel,
            sourceDb: createForm.sourceDb,
        })
            .then((res) => {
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
            })
            .catch((err) => {
                if (cancelled) return;
                setAvailableRecords(localProfileRecords);
                if (localProfileRecords.length === 0) {
                    setRecordsError(err?.response?.data?.message || err?.message || 'Unable to load patient records');
                }
            })
            .finally(() => {
                if (!cancelled) setLoadingRecords(false);
            });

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
        if (!resolvedPatientId) return;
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
                    abhaAddress: res.abhaAddress || prev?.abhaAddress || null,
                    issuedAt: res.issuedAt || prev?.issuedAt || null,
                    expiresAt: res.expiresAt || prev?.expiresAt || null,
                    error: null,
                }));
                toast.success('Existing valid 6-month link token is ready');
            } else if (res?.mocked) {
                setTokenStatus((prev) => ({
                    ...(prev || {}),
                    status: 'READY',
                    isUsable: true,
                    abhaAddress: res?.abhaAddress || prev?.abhaAddress || null,
                    requestId: res?.requestId || null,
                    issuedAt: res?.issuedAt || new Date().toISOString(),
                    expiresAt: res?.expiresAt || prev?.expiresAt || null,
                    error: null,
                }));
                toast.success('6-month link token ready (Local Mock Mode)');
            } else {
                setTokenStatus((prev) => ({
                    ...(prev || {}),
                    status: res?.status || res?.tokenStatus || 'PENDING',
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
            const msg = err?.response?.data?.message || err?.message || 'Failed to request link token';
            toast.error(msg);
        } finally {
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
                toast.success(`Linked ${count} care context(s) (Local Mock Mode)`);
            } else if (res?.requested > 0) {
                toast.success(`Link request queued for ${res.requested} care context(s) — awaiting ABDM callback`);
            } else {
                toast.success('Selected care contexts processed');
            }
            await fetchAll({ silent: true });
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Failed to link care contexts';
            toast.error(msg);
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
            const msg = err?.response?.data?.message || err?.message || 'Failed to notify context update';
            toast.error(msg);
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
            const msg = err?.response?.data?.message || err?.message || 'Failed to build FHIR R4 bundle preview';
            setFhirError(msg);
        } finally {
            setFhirLoading(false);
        }
    };

    const handleCopyFhirJson = async () => {
        if (!fhirPreview?.bundle) return;
        try {
            await navigator.clipboard.writeText(JSON.stringify(fhirPreview.bundle, null, 2));
            toast.success('FHIR R4 JSON copied');
        } catch (_) {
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
            const msg = err?.response?.data?.message || err?.message || 'Unable to register care context right now';
            setCreateError(msg);
            toast.error(msg);
        } finally {
            setCreatingContext(false);
        }
    };

    if (!resolvedPatientId) {
        return null;
    }

    const tokenIsUsable = Boolean(tokenStatus?.status === 'READY' && tokenStatus?.isUsable);
    const tokenBannerModifier = tokenIsUsable
        ? 'abdm-hip-banner--ready'
        : tokenStatus?.status === 'PENDING'
            ? 'abdm-hip-banner--pending'
            : (tokenStatus?.status === 'EXPIRED' || tokenStatus?.status === 'FAILED' || tokenStatus?.status === 'REVOKED')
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
                    {tokenStatus?.status !== 'PENDING' && tokenStatus?.expiresAt && (
                        <span>Expires: <strong>{formatDateTime(tokenStatus.expiresAt)}</strong></span>
                    )}
                    {tokenStatus?.status === 'PENDING' && tokenStatus?.requestId && (
                        <span className="abdm-hip-mono">Req: {tokenStatus.requestId.slice(0, 8)}…</span>
                    )}
                    {tokenStatus?.error?.message && (
                        <span style={{ color: '#b91c1c' }}>{tokenStatus.error.message}</span>
                    )}
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                        disabled={generatingToken}
                        onClick={() => handleGenerateToken(Boolean(tokenIsUsable))}
                    >
                        {generatingToken
                            ? 'Requesting...'
                            : tokenIsUsable
                                ? 'Force Refresh Token'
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
                                const linkable = cc.linkStatus === 'CREATED' || cc.linkStatus === 'FAILED';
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
                                                <div>{renderLinkStatusPill(cc.linkStatus)}</div>
                                                {cc.linkStatus === 'LINKED' && cc.linkedAt && (
                                                    <span className="abdm-hip-muted">
                                                        {cc.linkMethod === 'USER_INITIATED' ? 'User Linked' : 'HIP Linked'} · {formatDateOnly(cc.linkedAt)}
                                                    </span>
                                                )}
                                                {cc.linkStatus === 'FAILED' && cc.error?.message && (
                                                    <span style={{ fontSize: 11.5, color: '#b91c1c' }}>
                                                        {cc.error.code ? `${cc.error.code}: ` : ''}{cc.error.message}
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
                                                {cc.linkStatus === 'LINKED' && (
                                                    <button
                                                        type="button"
                                                        className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                                                        disabled={notifyingRef === cc.referenceNumber}
                                                        onClick={() => handleNotifyUpdate(cc.referenceNumber)}
                                                    >
                                                        <FiBell size={12} />
                                                        {notifyingRef === cc.referenceNumber ? 'Queuing...' : 'Notify Update'}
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

            {/* SMS Deep-Link Modal */}
            <HipSmsDeepLinkModal
                isOpen={smsModalOpen}
                onClose={() => setSmsModalOpen(false)}
                patientId={resolvedPatientId}
                patientModel={patientModel}
                patient={patient}
                defaultCareContextInfo={defaultSmsSummary}
            />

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
