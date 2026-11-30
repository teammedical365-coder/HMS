import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { labAPI } from '../../utils/api';
import { downloadPdfBlob, extractBlobErrorMessage, printPdfBlob } from '../../utils/labPdfActions';
import { useAuth } from '../../store/hooks';
import {
    FiX, FiCheck, FiAlertTriangle, FiAlertOctagon, FiClock,
    FiSave, FiSend, FiRotateCcw, FiFileText, FiRefreshCw,
    FiEdit3, FiLayers, FiShield, FiDownload, FiPrinter, FiEye, FiLock, FiExternalLink
} from 'react-icons/fi';
import './LabResultEntry.css';

const getStatusBadgeClass = (status) => {
    switch (status) {
        case 'VERIFIED': return 'lre-badge lre-badge-verified';
        case 'SUBMITTED': return 'lre-badge lre-badge-submitted';
        case 'UNDER_REVIEW': return 'lre-badge lre-badge-review';
        case 'CORRECTION_REQUESTED': return 'lre-badge lre-badge-correction';
        case 'REJECTED': return 'lre-badge lre-badge-rejected';
        case 'DRAFT': return 'lre-badge lre-badge-draft';
        default: return 'lre-badge lre-badge-pending';
    }
};

const formatDateTime = (val) => {
    if (!val) return '—';
    try {
        return new Date(val).toLocaleString([], {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch (_) {
        return '—';
    }
};

const resolveParamInputMode = (p = {}) => {
    const rt = String(p.resultType || '').toUpperCase();
    if (['NUMERIC', 'TEXT', 'QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(rt)) return rt;
    if (p.dataType === 'Choice') return 'DROPDOWN';
    if (p.dataType === 'Text') return 'TEXT';
    return 'NUMERIC';
};

const resolveChoicesForParam = (p = {}, modeType = 'NUMERIC') => {
    if (Array.isArray(p.choices) && p.choices.length > 0) return p.choices;
    if (modeType === 'QUALITATIVE') return ['Negative', 'Positive', 'Non-Reactive', 'Reactive'];
    if (modeType === 'BOOLEAN') return ['No', 'Yes'];
    return [];
};

const LabResultModal = ({
    isOpen,
    onClose,
    resultId,
    sampleId,
    testId,
    orderId,
    mode = 'entry',
    onActionSuccess
}) => {
    const { user } = useAuth();
    const navigate = useNavigate();
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [pdfBusy, setPdfBusy] = useState(false);
    const [previewBlobUrl, setPreviewBlobUrl] = useState(null);

    const [result, setResult] = useState(null);
    const [sampleMeta, setSampleMeta] = useState(null);
    const [orderMeta, setOrderMeta] = useState(null);
    const [linkedReport, setLinkedReport] = useState(null);
    const [parameters, setParameters] = useState([]);
    const [overallRemarks, setOverallRemarks] = useState('');
    const [clinicalNotes, setClinicalNotes] = useState('');
    const [activeTab, setActiveTab] = useState('parameters');
    const [history, setHistory] = useState([]);
    const [isEditingInReview, setIsEditingInReview] = useState(false);

    const [promptAction, setPromptAction] = useState(null);
    const [promptReason, setPromptReason] = useState('');
    const [promptNotes, setPromptNotes] = useState('');
    const [errorMsg, setErrorMsg] = useState('');

    const initKeyRef = useRef('');

    useEffect(() => {
        return () => {
            if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
        };
    }, [previewBlobUrl]);

    useEffect(() => {
        if (!isOpen) {
            setResult(null);
            setSampleMeta(null);
            setOrderMeta(null);
            setLinkedReport(null);
            setParameters([]);
            setHistory([]);
            setPromptAction(null);
            setPromptReason('');
            setPromptNotes('');
            setErrorMsg('');
            setActiveTab('parameters');
            setIsEditingInReview(false);
            if (previewBlobUrl) {
                URL.revokeObjectURL(previewBlobUrl);
                setPreviewBlobUrl(null);
            }
            initKeyRef.current = '';
            return;
        }

        let cancelled = false;
        const reqKey = `${resultId || ''}_${sampleId || ''}_${testId || ''}_${orderId || ''}_${mode}`;

        const fetchOrInit = async () => {
            setLoading(true);
            setErrorMsg('');
            try {
                let resDoc = null;
                let resHistory = [];
                let resSample = null;
                let resOrder = null;
                let resReport = null;

                if (resultId) {
                    const res = await labAPI.results.getResultById(resultId);
                    if (res?.success) {
                        resDoc = res.result;
                        resHistory = res.history || [];
                        resSample = res.sample || null;
                        resOrder = res.order || null;
                        resReport = res.linkedReport || null;
                    }
                } else if (testId && (sampleId || orderId)) {
                    const initRes = await labAPI.results.initializeResult({ sampleId, testId, orderId });
                    if (initRes?.success) {
                        resDoc = initRes.result;
                        resHistory = initRes.history || [];
                        resSample = initRes.sample || null;
                        resOrder = initRes.order || null;
                        resReport = initRes.linkedReport || null;
                    }
                }

                if (
                    !cancelled &&
                    resDoc &&
                    mode === 'verification' &&
                    resDoc.resultStatus === 'SUBMITTED' &&
                    initKeyRef.current !== reqKey
                ) {
                    initKeyRef.current = reqKey;
                    try {
                        const revRes = await labAPI.results.startReview(resDoc._id);
                        if (revRes?.success && revRes.result) {
                            resDoc = {
                                ...resDoc,
                                resultStatus: revRes.result.resultStatus,
                                reviewedBy: revRes.result.reviewedBy,
                                reviewedByName: revRes.result.reviewedByName,
                                reviewedAt: revRes.result.reviewedAt
                            };
                        }
                    } catch (_) {}
                }

                if (!cancelled && resDoc) {
                    setResult(resDoc);
                    setSampleMeta(resSample);
                    setOrderMeta(resOrder);
                    setLinkedReport(resReport);
                    setParameters(resDoc.resultParameters || []);
                    setOverallRemarks(resDoc.overallRemarks || '');
                    setClinicalNotes(resDoc.clinicalNotes || '');
                    setHistory(resHistory);
                }
            } catch (err) {
                if (!cancelled) {
                    console.error('Failed to load or initialize result:', err);
                    setErrorMsg(err.response?.data?.message || err.message || 'Failed to load test parameters');
                }
            } finally {
                if (!cancelled) {
                    setLoading(false);
                }
            }
        };

        fetchOrInit();
        return () => {
            cancelled = true;
        };
    }, [isOpen, resultId, sampleId, testId, orderId, mode]);

    if (!isOpen) return null;

    const evaluateClientParam = (param, rawValue) => {
        const p = { ...param, enteredValue: rawValue };
        const strVal = rawValue != null ? String(rawValue).trim() : '';
        const inputMode = resolveParamInputMode(p);

        if (strVal === '') {
            p.numericValue = null;
            p.abnormalFlag = 'NORMAL';
            p.criticalFlag = false;
            return p;
        }

        if (inputMode === 'NUMERIC') {
            const num = Number(strVal);
            if (!Number.isNaN(num)) {
                p.numericValue = num;
                const snap = p.referenceRangeSnapshot || {};
                const hasInterval = snap.normalMin != null || snap.normalMax != null || snap.criticalLow != null || snap.criticalHigh != null;
                if (!hasInterval && (!p.referenceRangeText || p.referenceRangeText === 'Not Configured')) {
                    p.abnormalFlag = 'RANGE_NOT_CONFIGURED';
                    p.criticalFlag = false;
                } else if (snap.criticalLow != null && num < snap.criticalLow) {
                    p.criticalFlag = true;
                    p.abnormalFlag = 'CRITICAL LOW';
                } else if (snap.criticalHigh != null && num > snap.criticalHigh) {
                    p.criticalFlag = true;
                    p.abnormalFlag = 'CRITICAL HIGH';
                } else if (snap.normalMin != null && num < snap.normalMin) {
                    p.abnormalFlag = 'LOW';
                    p.criticalFlag = false;
                } else if (snap.normalMax != null && num > snap.normalMax) {
                    p.abnormalFlag = 'HIGH';
                    p.criticalFlag = false;
                } else {
                    p.abnormalFlag = 'NORMAL';
                    p.criticalFlag = false;
                }
            }
        } else if (['QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(inputMode)) {
            const lower = strVal.toLowerCase();
            if (['positive', 'reactive', 'present', 'detected', 'yes'].includes(lower)) {
                p.abnormalFlag = 'ABNORMAL';
            } else if (['negative', 'non-reactive', 'absent', 'not detected', 'no'].includes(lower)) {
                p.abnormalFlag = 'NORMAL';
            }
        }

        return p;
    };

    const handleParamChange = (index, value) => {
        setParameters((prev) => {
            const next = [...prev];
            next[index] = evaluateClientParam(next[index], value);
            return next;
        });
    };

    const validateParametersBeforeSubmit = () => {
        for (const p of parameters) {
            const valStr = p.enteredValue != null ? String(p.enteredValue).trim() : '';
            if (p.isRequired !== false && valStr === '') {
                return `Required parameter "${p.parameterName}" cannot be left blank.`;
            }
            if (resolveParamInputMode(p) === 'NUMERIC' && valStr !== '' && Number.isNaN(Number(valStr))) {
                return `Parameter "${p.parameterName}" requires a valid numeric value.`;
            }
        }
        return null;
    };

    const handleSaveDraft = async () => {
        if (!result?._id) return;
        setSaving(true);
        setErrorMsg('');
        try {
            const res = await labAPI.results.saveDraft(result._id, {
                parameters,
                overallRemarks,
                clinicalNotes
            });
            if (res?.success) {
                setResult(res.result);
                setParameters(res.result.resultParameters || []);
                setIsEditingInReview(false);
                toast.success('Draft saved successfully.');
                if (onActionSuccess) onActionSuccess(res.result);
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Failed to save draft';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    const handleSubmitForReview = async () => {
        if (!result?._id) return;
        const validationErr = validateParametersBeforeSubmit();
        if (validationErr) {
            setErrorMsg(validationErr);
            toast.error(validationErr);
            return;
        }

        setSaving(true);
        setErrorMsg('');
        try {
            const res = await labAPI.results.submitResult(result._id, {
                parameters,
                overallRemarks,
                clinicalNotes
            });
            if (res?.success) {
                toast.success('Result submitted for Pathologist verification.');
                if (onActionSuccess) onActionSuccess(res.result);
                onClose();
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Failed to submit result';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    const handleVerifyResult = async () => {
        if (!result?._id) return;
        const validationErr = validateParametersBeforeSubmit();
        if (validationErr) {
            setErrorMsg(validationErr);
            toast.error(validationErr);
            return;
        }

        setSaving(true);
        setErrorMsg('');
        try {
            const res = await labAPI.results.verifyResult(result._id, {
                parameters,
                overallRemarks,
                clinicalNotes
            });
            if (res?.success) {
                setResult(res.result);
                setParameters(res.result?.resultParameters || parameters);
                setIsEditingInReview(false);
                if (res.linkedReport) setLinkedReport(res.linkedReport);
                toast.success(`Report finalized (${res.linkedReport?.reportNumber || 'VERIFIED'}). Ready to Download or Print.`);
                if (onActionSuccess) onActionSuccess(res.result);
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Failed to finalize report';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    const handleViewPdf = async () => {
        if (!result?._id) return;
        setPdfBusy(true);
        try {
            const blob = await labAPI.results.getResultPdfBlob(result._id, 'inline');
            if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
            const url = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
            setPreviewBlobUrl(url);
            setActiveTab('pdf');
        } catch (err) {
            const msg = await extractBlobErrorMessage(err, 'Failed to generate report preview');
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setPdfBusy(false);
        }
    };

    const handleDownloadPdf = async () => {
        if (!result?._id) return;
        setPdfBusy(true);
        try {
            const blob = await labAPI.results.getResultPdfBlob(result._id, 'attachment');
            const fname = linkedReport?.reportNumber
                ? `${linkedReport.reportNumber}.pdf`
                : `${result.orderNumber || 'Diagnostic_Report'}.pdf`;
            downloadPdfBlob(blob, fname);
            toast.success('Diagnostic PDF downloaded');
        } catch (err) {
            const msg = await extractBlobErrorMessage(err, 'Failed to download report PDF');
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setPdfBusy(false);
        }
    };

    const handlePrintPdf = async () => {
        if (!result?._id) return;
        setPdfBusy(true);
        try {
            const blob = await labAPI.results.getResultPdfBlob(result._id, 'inline');
            printPdfBlob(blob);
        } catch (err) {
            const msg = await extractBlobErrorMessage(err, 'Failed to open printable PDF');
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setPdfBusy(false);
        }
    };

    const handlePromptSubmit = async () => {
        if (!result?._id) return;
        if (!promptReason.trim()) {
            setErrorMsg('A clinical reason is mandatory for this action.');
            toast.error('Please enter a mandatory clinical reason.');
            return;
        }

        setSaving(true);
        setErrorMsg('');
        try {
            let res = null;
            if (promptAction === 'reject') {
                res = await labAPI.results.rejectResult(result._id, {
                    rejectionReason: promptReason.trim(),
                    notes: promptNotes.trim()
                });
            } else if (promptAction === 'correction') {
                res = await labAPI.results.requestCorrection(result._id, {
                    correctionReason: promptReason.trim(),
                    notes: promptNotes.trim()
                });
            } else if (promptAction === 'amendment') {
                res = await labAPI.results.createAmendment(result._id, {
                    reason: promptReason.trim(),
                    parameters
                });
            }

            if (res?.success) {
                if (promptAction === 'amendment') {
                    setResult(res.result);
                    setParameters(res.result?.resultParameters || parameters);
                    setPromptAction(null);
                    setPromptReason('');
                    setIsEditingInReview(true);
                    toast.success(`Audited Revision #${res.result?.revisionNumber || ''} opened for editing & re-finalization.`);
                    if (onActionSuccess) onActionSuccess(res.result);
                    return;
                }
                const labelMap = {
                    reject: 'Result rejected with clinical reason.',
                    correction: 'Correction request sent to Lab Technician.'
                };
                toast.success(labelMap[promptAction] || 'Action completed.');
                if (onActionSuccess) onActionSuccess(res.result);
                onClose();
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Action failed';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    const roleRaw = String(user?.roleName || user?._roleData?.name || user?.role || '').toLowerCase();
    const userPerms = user?.permissions || user?._roleData?.permissions || [];
    const isAdminUser = roleRaw.includes('admin') || roleRaw === 'superadmin' || userPerms.includes('*');
    const canVerifyPermission = isAdminUser || roleRaw.includes('pathologist') || userPerms.includes('results:verify');
    const currentUserId = String(user?._id || user?.id || '');
    const isSelfEntered = Boolean(
        currentUserId &&
        !isAdminUser &&
        !(roleRaw.includes('pathologist') && (result?.revisionNumber || 1) > 1) &&
        (
            (result?.enteredBy && String(result.enteredBy) === currentUserId) ||
            (result?.submittedBy && String(result.submittedBy) === currentUserId)
        )
    );

    const isVerified = result?.resultStatus === 'VERIFIED';
    const isEligibleForVerify = ['SUBMITTED', 'UNDER_REVIEW'].includes(result?.resultStatus);
    const isCorrectionRequested = result?.resultStatus === 'CORRECTION_REQUESTED';
    const isRejected = result?.resultStatus === 'REJECTED';
    const isReadOnly = isVerified || (mode === 'verification' && !isEditingInReview);

    const hasAnyCritical = parameters.some((p) => p.criticalFlag);
    const hasAnyAbnormal = parameters.some((p) => ['LOW', 'HIGH', 'ABNORMAL', 'CRITICAL LOW', 'CRITICAL HIGH'].includes(String(p.abnormalFlag).toUpperCase()));
    const hasMissingRangeWarning = parameters.some(
        (p) => resolveParamInputMode(p) === 'NUMERIC' && (p.rangeWarning || p.abnormalFlag === 'RANGE_NOT_CONFIGURED' || !p.referenceRangeText || p.referenceRangeText === 'Not Configured')
    );
    const revisions = result?.correctionHistory || [];
    const mrn = result?.patientSnapshot?.mrn || result?.patientSnapshot?.uhid || 'N/A';
    const collectedTime = sampleMeta?.collectedAt || sampleMeta?.createdAt || null;
    const receivedTime = sampleMeta?.receivedAt || sampleMeta?.acceptedAt || sampleMeta?.updatedAt || null;
    const referringDoc = orderMeta?.referringDoctorName || 'Self / Direct';

    return (
        <div className="lrm-overlay" role="dialog" aria-modal="true" aria-label="Laboratory Test Result Workstation">
            <div className="lrm-card" onClick={(e) => e.stopPropagation()}>
                {/* Header */}
                <div className="lrm-header">
                    <div>
                        <div className="lrm-title-row">
                            <h3 className="lrm-title">
                                {result?.testName || 'Diagnostic Test Findings'}
                            </h3>
                            {result?.testCode && (
                                <span className="lre-badge lre-badge-routine" style={{ fontFamily: 'monospace' }}>
                                    {result.testCode}
                                </span>
                            )}
                            <span className={getStatusBadgeClass(result?.resultStatus)}>
                                {isVerified ? 'FINALIZED / VERIFIED' : String(result?.resultStatus || 'DRAFT').replace(/_/g, ' ')}
                            </span>
                            {linkedReport?.reportNumber && (
                                <span className="lre-badge lre-badge-verified" style={{ fontFamily: 'monospace' }}>
                                    {linkedReport.reportNumber}
                                </span>
                            )}
                            {result?.revisionNumber > 1 && (
                                <span className="lre-badge lre-badge-draft">
                                    Revision #{result.revisionNumber}
                                </span>
                            )}
                        </div>
                        <div style={{ fontSize: '12.5px', color: '#64748b', marginTop: '4px' }}>
                            {mode === 'verification'
                                ? 'Pathologist Final Review, Analyte Inspection, Digital Sign-Off & Direct Report Download'
                                : 'Technician Result Entry — Configured Test Catalogue Parameters & Reference Evaluation'}
                        </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        {result && (
                            <button
                                type="button"
                                className="lre-btn lre-btn-secondary lre-btn-sm"
                                onClick={handleViewPdf}
                                disabled={pdfBusy}
                                title={isVerified ? 'View Finalized PDF Report' : 'Preview Draft PDF Report'}
                            >
                                <FiEye size={13} />
                                <span>{previewBlobUrl ? 'Refresh Preview' : (isVerified ? 'View Report' : 'Preview Draft')}</span>
                            </button>
                        )}
                        {mode === 'verification' && !isVerified && canVerifyPermission && (
                            <button
                                type="button"
                                className={`lre-btn lre-btn-sm ${isEditingInReview ? 'lre-btn-warning' : 'lre-btn-secondary'}`}
                                onClick={() => setIsEditingInReview(prev => !prev)}
                                disabled={saving}
                            >
                                {isEditingInReview ? <FiLock size={13} /> : <FiEdit3 size={13} />}
                                <span>{isEditingInReview ? 'Lock Editing' : 'Edit Results'}</span>
                            </button>
                        )}
                        <button
                            type="button"
                            className="lrm-close-btn"
                            onClick={onClose}
                            disabled={saving}
                            aria-label="Close modal"
                        >
                            <FiX />
                        </button>
                    </div>
                </div>

                {/* Complete Pathologist Clinical Context Grid (Patient, MRN, Order, Sample, Collected, Received, Referring Doctor, Dept) */}
                {result && (
                    <div className="lrm-context-grid" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
                        <div>
                            <span className="lrm-ctx-label">Patient &amp; MRN</span>
                            <span className="lrm-ctx-val">{result.patientSnapshot?.name || 'Registered Patient'}</span>
                            <span className="lrm-ctx-sub">
                                MRN: {mrn} &bull; {result.patientSnapshot?.age ?? '—'} {result.patientSnapshot?.ageUnit || 'Yrs'} / {result.patientSnapshot?.gender || '—'}
                            </span>
                        </div>
                        <div>
                            <span className="lrm-ctx-label">Order / Lab Number</span>
                            <span className="lrm-ctx-val">{result.orderNumber || '—'}</span>
                            <span className="lrm-ctx-sub">Barcode: <strong className="lre-mono">{result.barcode || 'N/A'}</strong></span>
                        </div>
                        <div>
                            <span className="lrm-ctx-label">Sample &amp; Timestamps</span>
                            <span className="lrm-ctx-val">
                                {sampleMeta?.specimenType || 'Whole Blood'}{sampleMeta?.containerType ? ` (${sampleMeta.containerType})` : ''}
                            </span>
                            <span className="lrm-ctx-sub">
                                Coll: {formatDateTime(collectedTime)} &bull; Recv: {formatDateTime(receivedTime)}
                            </span>
                        </div>
                        <div>
                            <span className="lrm-ctx-label">Referring Doctor &amp; Dept</span>
                            <span className="lrm-ctx-val">{referringDoc}</span>
                            <span className="lrm-ctx-sub">{result.department || 'General Pathology'} &bull; {result.priority || 'Routine'}</span>
                        </div>
                    </div>
                )}

                {/* Navigation Tabs */}
                <div className="lrm-tabs">
                    <button
                        type="button"
                        className={`lrm-tab-btn ${activeTab === 'parameters' ? 'active' : ''}`}
                        onClick={() => setActiveTab('parameters')}
                    >
                        <FiFileText size={14} />
                        <span>Analytes &amp; Findings ({parameters.length})</span>
                    </button>
                    {previewBlobUrl && (
                        <button
                            type="button"
                            className={`lrm-tab-btn ${activeTab === 'pdf' ? 'active' : ''}`}
                            onClick={() => setActiveTab('pdf')}
                        >
                            <FiEye size={14} />
                            <span>{isVerified ? 'Finalized PDF Report' : 'Draft PDF Preview'}</span>
                        </button>
                    )}
                    <button
                        type="button"
                        className={`lrm-tab-btn ${activeTab === 'history' ? 'active' : ''}`}
                        onClick={() => setActiveTab('history')}
                    >
                        <FiClock size={14} />
                        <span>Audit History ({history.length})</span>
                    </button>
                    <button
                        type="button"
                        className={`lrm-tab-btn ${activeTab === 'revisions' ? 'active' : ''}`}
                        onClick={() => setActiveTab('revisions')}
                    >
                        <FiLayers size={14} />
                        <span>Previous Revisions ({revisions.length})</span>
                    </button>
                </div>

                {/* Scrollable Body */}
                <div className="lrm-body" data-scrollable="true" data-lenis-prevent="true">
                    {errorMsg && (
                        <div className="lrm-alert-strip lrm-alert-critical" role="alert">
                            <FiAlertTriangle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>{errorMsg}</div>
                        </div>
                    )}

                    {previewBlobUrl && activeTab !== 'pdf' && (
                        <div className="lrm-alert-strip" style={{ background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span>PDF preview is ready ({isVerified ? 'Finalized Diagnostic Report' : 'Watermarked Draft'}).</span>
                            <button type="button" className="lre-btn lre-btn-primary lre-btn-sm" onClick={() => setActiveTab('pdf')}>
                                Open PDF View
                            </button>
                        </div>
                    )}

                    {isCorrectionRequested && result?.correctionReason && (
                        <div className="lrm-alert-strip lrm-alert-warning">
                            <FiRotateCcw size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>
                                <strong>Correction Requested by {result.correctionRequestedByName || 'Pathologist'}:</strong>{' '}
                                {result.correctionReason}
                            </div>
                        </div>
                    )}

                    {isRejected && result?.rejectionReason && (
                        <div className="lrm-alert-strip lrm-alert-critical">
                            <FiAlertOctagon size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>
                                <strong>Rejected by {result.rejectedByName || 'Pathologist'}:</strong>{' '}
                                {result.rejectionReason}
                            </div>
                        </div>
                    )}

                    {hasAnyCritical && (
                        <div className="lrm-alert-strip lrm-alert-critical">
                            <FiAlertOctagon size={18} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>
                                <strong>CRITICAL / PANIC VALUE ALERT:</strong> One or more analyte results breach configured panic limits. Immediate clinical correlation is required.
                            </div>
                        </div>
                    )}

                    {hasMissingRangeWarning && (
                        <div className="lrm-alert-strip lrm-alert-warning">
                            <FiAlertTriangle size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>
                                <strong>Reference Interval Notice:</strong> One or more parameters have no matching biological reference interval configured for this patient&apos;s age/gender. Adult intervals are never applied automatically to newborns or children.
                            </div>
                        </div>
                    )}

                    {hasAnyAbnormal && !hasAnyCritical && (
                        <div className="lrm-alert-strip lrm-alert-warning">
                            <FiAlertTriangle size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>
                                Abnormal analyte values detected outside configured biological reference intervals.
                            </div>
                        </div>
                    )}

                    {mode === 'verification' && isSelfEntered && !isVerified && (
                        <div className="lrm-alert-strip lrm-alert-warning">
                            <FiShield size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>
                                <strong>Self-Approval Blocked:</strong> You entered or submitted this bench result. Independent Pathologist verification is required.
                            </div>
                        </div>
                    )}

                    {loading ? (
                        <div className="lre-empty-box">
                            <FiRefreshCw className="lre-spin" size={28} style={{ color: '#2563eb' }} />
                            <h4>Loading Configured Test Analytes...</h4>
                            <p>Fetching test catalogue definitions, age/gender reference intervals, and audit records.</p>
                        </div>
                    ) : activeTab === 'pdf' && previewBlobUrl ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', padding: '8px 12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
                                <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
                                    {isVerified ? 'Official Digitally Verified Diagnostic Report' : 'Watermarked Draft Preview'}
                                </span>
                                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                    <button
                                        type="button"
                                        className="lre-btn lre-btn-secondary lre-btn-sm"
                                        onClick={() => window.open(previewBlobUrl, '_blank')}
                                    >
                                        <FiExternalLink size={13} />
                                        <span>Open in New Tab</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="lre-btn lre-btn-secondary lre-btn-sm"
                                        onClick={handlePrintPdf}
                                        disabled={pdfBusy}
                                    >
                                        <FiPrinter size={13} />
                                        <span>Print</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="lre-btn lre-btn-primary lre-btn-sm"
                                        onClick={handleDownloadPdf}
                                        disabled={pdfBusy}
                                    >
                                        <FiDownload size={13} />
                                        <span>Download PDF</span>
                                    </button>
                                </div>
                            </div>
                            <div style={{ height: '60vh', border: '1px solid #cbd5e1', borderRadius: '12px', overflow: 'hidden', background: '#f1f5f9' }}>
                                <iframe
                                    src={previewBlobUrl}
                                    title="Diagnostic Pathology Report PDF"
                                    style={{ width: '100%', height: '100%', border: 'none' }}
                                />
                            </div>
                        </div>
                    ) : activeTab === 'parameters' ? (
                        <>
                            {parameters.length === 0 ? (
                                <div className="lre-empty-box" style={{ border: '1px dashed #cbd5e1', borderRadius: '12px' }}>
                                    <h4>No Parameters Configured in Test Catalogue</h4>
                                    <p>
                                        Configure analytes for <strong>{result?.testName}</strong> in the Test Catalogue to enable structured panel reporting.
                                    </p>
                                </div>
                            ) : (
                                <div className="lrm-param-table-wrap">
                                    <table className="lrm-param-table">
                                        <thead>
                                            <tr>
                                                <th style={{ width: '27%' }}>Test / Analyte Name</th>
                                                <th style={{ width: '24%' }}>Result</th>
                                                <th style={{ width: '12%' }}>Unit</th>
                                                <th style={{ width: '22%' }}>Biological Ref. Interval</th>
                                                <th style={{ width: '15%' }}>Result Flag</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {parameters.map((p, idx) => {
                                                const hasVal = p.enteredValue != null && String(p.enteredValue).trim() !== '';
                                                const inputMode = resolveParamInputMode(p);
                                                const selectChoices = resolveChoicesForParam(p, inputMode);
                                                const isUnconfiguredRange = inputMode === 'NUMERIC' && (
                                                    !p.referenceRangeText ||
                                                    p.referenceRangeText === 'Not Configured' ||
                                                    p.abnormalFlag === 'RANGE_NOT_CONFIGURED'
                                                );
                                                const stepVal = p.decimalPlaces > 0
                                                    ? (1 / Math.pow(10, p.decimalPlaces)).toFixed(p.decimalPlaces)
                                                    : 'any';
                                                const flagUpper = String(p.abnormalFlag || 'NORMAL').toUpperCase();

                                                return (
                                                    <tr
                                                        key={p.parameterId || idx}
                                                        className={p.criticalFlag ? 'lre-row-critical' : ''}
                                                    >
                                                        <td>
                                                            <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                                                {p.parameterName}
                                                                {p.isRequired !== false && (
                                                                    <span style={{ color: '#dc2626', marginLeft: '4px' }}>*</span>
                                                                )}
                                                            </div>
                                                            <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                                                                {p.parameterCode ? `${p.parameterCode} • ` : ''}{inputMode}
                                                            </div>
                                                        </td>

                                                        <td>
                                                            {isReadOnly ? (
                                                                <span
                                                                    style={{
                                                                        fontWeight: 800,
                                                                        fontSize: '14px',
                                                                        color: p.criticalFlag
                                                                            ? '#dc2626'
                                                                            : ['LOW', 'HIGH', 'ABNORMAL', 'CRITICAL LOW', 'CRITICAL HIGH'].includes(flagUpper)
                                                                                ? '#b45309'
                                                                                : '#0f172a'
                                                                    }}
                                                                >
                                                                    {hasVal ? p.enteredValue : '—'}
                                                                </span>
                                                            ) : ['QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(inputMode) ? (
                                                                <select
                                                                    className="lrm-param-select"
                                                                    value={p.enteredValue || ''}
                                                                    onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                >
                                                                    <option value="">Select result...</option>
                                                                    {selectChoices.map((ch, cIdx) => (
                                                                        <option key={cIdx} value={ch}>{ch}</option>
                                                                    ))}
                                                                </select>
                                                            ) : inputMode === 'NUMERIC' ? (
                                                                <input
                                                                    type="number"
                                                                    step={stepVal}
                                                                    className={`lrm-param-input ${
                                                                        p.criticalFlag
                                                                            ? 'input-critical'
                                                                            : ['LOW', 'HIGH'].includes(flagUpper)
                                                                                ? 'input-abnormal'
                                                                                : ''
                                                                    }`}
                                                                    value={p.enteredValue ?? ''}
                                                                    onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                    placeholder={p.decimalPlaces > 0 ? `0.${'0'.repeat(p.decimalPlaces)}` : 'Enter numeric value'}
                                                                />
                                                            ) : (
                                                                <input
                                                                    type="text"
                                                                    className="lrm-param-input"
                                                                    value={p.enteredValue ?? ''}
                                                                    onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                    placeholder="Enter text result"
                                                                />
                                                            )}
                                                        </td>

                                                        <td style={{ color: '#475569', fontWeight: 600 }}>
                                                            {p.unit || '—'}
                                                        </td>

                                                        <td>
                                                            {inputMode !== 'NUMERIC' ? (
                                                                <span style={{ color: '#64748b', fontSize: '12px' }}>Qualitative / Descriptive</span>
                                                            ) : isUnconfiguredRange ? (
                                                                <div>
                                                                    <span className="lre-badge lre-badge-unconfigured">
                                                                        ⚠️ No Matching Age/Sex Interval
                                                                    </span>
                                                                    {p.rangeWarning && (
                                                                        <div style={{ fontSize: '10.5px', color: '#b45309', marginTop: '3px' }}>
                                                                            {p.rangeWarning}
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            ) : (
                                                                <div>
                                                                    <div style={{ fontWeight: 600, color: '#1e293b', fontSize: '12.5px' }}>
                                                                        {p.referenceRangeText}
                                                                    </div>
                                                                    {(p.referenceRangeSnapshot?.criticalLow != null || p.referenceRangeSnapshot?.criticalHigh != null) && (
                                                                        <div style={{ fontSize: '10.5px', color: '#dc2626', marginTop: '2px' }}>
                                                                            Panic: {p.referenceRangeSnapshot?.criticalLow ?? '—'} / {p.referenceRangeSnapshot?.criticalHigh ?? '—'}
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </td>

                                                        <td>
                                                            {!hasVal ? (
                                                                <span style={{ color: '#94a3b8', fontSize: '12px' }}>—</span>
                                                            ) : p.criticalFlag || flagUpper === 'CRITICAL LOW' || flagUpper === 'CRITICAL HIGH' ? (
                                                                <span className="lre-badge lre-badge-critical">
                                                                    <FiAlertOctagon size={11} /> {flagUpper.includes('CRITICAL') ? flagUpper : `CRITICAL ${flagUpper}`}
                                                                </span>
                                                            ) : flagUpper === 'LOW' ? (
                                                                <span className="lre-badge lre-badge-submitted">
                                                                    &darr; LOW
                                                                </span>
                                                            ) : flagUpper === 'HIGH' ? (
                                                                <span className="lre-badge lre-badge-correction">
                                                                    &uarr; HIGH
                                                                </span>
                                                            ) : flagUpper === 'ABNORMAL' ? (
                                                                <span className="lre-badge lre-badge-correction">
                                                                    ABNORMAL
                                                                </span>
                                                            ) : isUnconfiguredRange ? (
                                                                <span className="lre-badge lre-badge-unconfigured">
                                                                    UNFLAGGED
                                                                </span>
                                                            ) : (
                                                                <span className="lre-badge lre-badge-normal">
                                                                    NORMAL
                                                                </span>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* Technician Remarks & Pathologist Clinical Notes */}
                            <div className="lrm-notes-grid">
                                <div>
                                    <label className="lrm-field-label" htmlFor="lrm-tech-remarks">
                                        Technician / Bench Examination Remarks
                                    </label>
                                    <textarea
                                        id="lrm-tech-remarks"
                                        className="lrm-textarea"
                                        rows={2}
                                        value={overallRemarks}
                                        onChange={(e) => setOverallRemarks(e.target.value)}
                                        disabled={isVerified}
                                        placeholder="Sample quality, instrument dilution, microscopy notes..."
                                    />
                                </div>
                                <div>
                                    <label className="lrm-field-label" htmlFor="lrm-path-notes">
                                        Pathologist Clinical Notes / Final Sign-Off Remarks
                                    </label>
                                    <textarea
                                        id="lrm-path-notes"
                                        className="lrm-textarea"
                                        rows={2}
                                        value={clinicalNotes}
                                        onChange={(e) => setClinicalNotes(e.target.value)}
                                        disabled={isVerified || mode !== 'verification'}
                                        placeholder={mode === 'verification' ? 'Optional clinical correlation remarks...' : 'Reserved for Pathologist review'}
                                    />
                                </div>
                            </div>
                        </>
                    ) : activeTab === 'history' ? (
                        history.length === 0 ? (
                            <div className="lre-empty-box">
                                <FiClock size={28} style={{ color: '#94a3b8' }} />
                                <h4>No Audit Events Recorded Yet</h4>
                                <p>Every draft save, submission, review, correction request, and finalization is logged here.</p>
                            </div>
                        ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                                {history.map((h, hIdx) => (
                                    <div
                                        key={h._id || hIdx}
                                        style={{
                                            border: '1px solid #e2e8f0',
                                            borderLeft: '3px solid #2563eb',
                                            borderRadius: '10px',
                                            padding: '12px 16px',
                                            background: '#f8fafc',
                                            fontSize: '12.5px'
                                        }}
                                    >
                                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                                            <strong style={{ color: '#0f172a' }}>
                                                {String(h.action || '').replace(/_/g, ' ')} (Revision #{h.revisionNumber || 1})
                                            </strong>
                                            <span style={{ color: '#64748b' }}>{formatDateTime(h.timestamp)}</span>
                                        </div>
                                        <div style={{ color: '#475569', marginTop: '4px' }}>
                                            By <strong>{h.performedByName || 'Authorized Staff'}</strong> &bull; Status:{' '}
                                            <span>{h.previousStatus || 'INIT'}</span> &rarr; <strong>{h.newStatus}</strong>
                                        </div>
                                        {(h.details?.rejectionReason || h.details?.correctionReason || h.details?.reason) && (
                                            <div style={{ marginTop: '6px', padding: '6px 10px', background: '#ffffff', borderRadius: '6px', border: '1px solid #e2e8f0', color: '#334155' }}>
                                                <strong>Reason:</strong> {h.details.rejectionReason || h.details.correctionReason || h.details.reason}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )
                    ) : (
                        revisions.length === 0 ? (
                            <div className="lre-empty-box">
                                <FiLayers size={28} style={{ color: '#94a3b8' }} />
                                <h4>No Previous Revisions</h4>
                                <p>Result is currently on Revision #{result?.revisionNumber || 1}. Amended snapshots appear here automatically.</p>
                            </div>
                        ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                                {revisions.map((rev, rIdx) => (
                                    <div key={rIdx} style={{ border: '1px solid #e2e8f0', borderRadius: '10px', overflow: 'hidden' }}>
                                        <div style={{ padding: '10px 15px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', fontSize: '12.5px' }}>
                                            <strong>Revision #{rev.revisionNumber} — Changed by {rev.changedByName || 'Pathologist'}</strong>
                                            <span style={{ color: '#64748b' }}>{formatDateTime(rev.changedAt)}</span>
                                        </div>
                                        <div style={{ padding: '12px 15px', fontSize: '12.5px' }}>
                                            <div style={{ marginBottom: '10px', color: '#334155' }}>
                                                <strong>Revision Justification:</strong> {rev.reason || 'Clinical amendment'}
                                            </div>
                                            <table className="lrm-param-table" style={{ minWidth: '520px' }}>
                                                <thead>
                                                    <tr>
                                                        <th>Parameter</th>
                                                        <th>Previous Value</th>
                                                        <th>Unit</th>
                                                        <th>Flag</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {(rev.previousParameters || []).map((pp, pIdx) => (
                                                        <tr key={pIdx}>
                                                            <td>{pp.parameterName}</td>
                                                            <td><strong>{pp.enteredValue || '—'}</strong></td>
                                                            <td>{pp.unit || '—'}</td>
                                                            <td>{pp.criticalFlag ? 'CRITICAL' : (pp.abnormalFlag || 'NORMAL')}</td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )
                    )}

                    {/* Mandatory Reason Box */}
                    {promptAction && (
                        <div className="lrm-reason-panel">
                            <h4 className="lrm-reason-title">
                                {promptAction === 'reject' && 'Reject Result — Mandatory Clinical Reason'}
                                {promptAction === 'correction' && 'Request Technician Correction — Mandatory Instructions'}
                                {promptAction === 'amendment' && 'Amend Finalized Report — Mandatory Clinical Justification'}
                            </h4>
                            <textarea
                                className="lrm-textarea"
                                rows={2}
                                value={promptReason}
                                onChange={(e) => setPromptReason(e.target.value)}
                                placeholder={
                                    promptAction === 'correction'
                                        ? 'Specify which parameter(s) require repeat assay, dilution check, or correction...'
                                        : 'Enter mandatory clinical reason for the permanent audit log...'
                                }
                            />
                            {promptAction !== 'amendment' && (
                                <input
                                    type="text"
                                    className="lrm-param-input"
                                    value={promptNotes}
                                    onChange={(e) => setPromptNotes(e.target.value)}
                                    placeholder="Optional bench / clinical remarks..."
                                />
                            )}
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary lre-btn-sm"
                                    onClick={() => {
                                        setPromptAction(null);
                                        setPromptReason('');
                                        setPromptNotes('');
                                    }}
                                    disabled={saving}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    className={`lre-btn lre-btn-sm ${promptAction === 'reject' ? 'lre-btn-danger' : 'lre-btn-warning'}`}
                                    onClick={handlePromptSubmit}
                                    disabled={saving || !promptReason.trim()}
                                >
                                    {saving ? 'Submitting...' : (
                                        promptAction === 'reject'
                                            ? 'Confirm Reject Result'
                                            : promptAction === 'correction'
                                                ? 'Send Correction Request'
                                                : 'Open Audited Amendment'
                                    )}
                                </button>
                            </div>
                        </div>
                    )}
                </div>

                {/* Sticky Footer */}
                <div className="lrm-footer">
                    <div className="lrm-footer-meta">
                        {result?.enteredByName && (
                            <span>
                                Entered by: <strong style={{ color: '#334155' }}>{result.enteredByName}</strong>
                            </span>
                        )}
                        {result?.verifiedByName && (
                            <span style={{ color: '#15803d', fontWeight: 700 }}>
                                Finalized by: {result.verifiedByName} ({formatDateTime(result.verifiedAt)})
                            </span>
                        )}
                    </div>

                    <div className="lrm-footer-actions" style={{ flexWrap: 'wrap' }}>
                        <button
                            type="button"
                            className="lre-btn lre-btn-secondary"
                            onClick={onClose}
                            disabled={saving}
                        >
                            Close
                        </button>

                        {/* Technician Entry Actions */}
                        {mode === 'entry' && !isVerified && (
                            <>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary"
                                    onClick={handleSaveDraft}
                                    disabled={saving || loading || !result}
                                >
                                    <FiSave size={14} />
                                    <span>{saving ? 'Saving...' : 'Save Draft'}</span>
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-primary"
                                    onClick={handleSubmitForReview}
                                    disabled={saving || loading || !result || parameters.length === 0}
                                >
                                    <FiSend size={14} />
                                    <span>{saving ? 'Submitting...' : 'Submit for Pathologist Review'}</span>
                                </button>
                            </>
                        )}

                        {/* Pathologist Verification Actions (Before Finalization) */}
                        {mode === 'verification' && isEligibleForVerify && (
                            <>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary"
                                    onClick={handleSaveDraft}
                                    disabled={saving || !canVerifyPermission}
                                >
                                    <FiSave size={14} />
                                    <span>Save Draft</span>
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary"
                                    onClick={() => {
                                        setPromptAction('correction');
                                        setPromptReason('');
                                        setPromptNotes('');
                                    }}
                                    disabled={saving}
                                >
                                    <FiRotateCcw size={14} />
                                    <span>Request Correction</span>
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-danger"
                                    onClick={() => {
                                        setPromptAction('reject');
                                        setPromptReason('');
                                        setPromptNotes('');
                                    }}
                                    disabled={saving}
                                >
                                    <FiX size={14} />
                                    <span>Reject</span>
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-success"
                                    onClick={handleVerifyResult}
                                    disabled={saving || isSelfEntered || !canVerifyPermission}
                                    title={isSelfEntered ? 'Self-approval is blocked for clinical safety' : 'Approve & Finalize Diagnostic Pathology Report'}
                                >
                                    <FiCheck size={15} />
                                    <span>{saving ? 'Finalizing...' : 'Approve / Finalize Report'}</span>
                                </button>
                            </>
                        )}

                        {/* Finalized Report Actions: View, Download PDF, Print Report, Audited Amendment */}
                        {isVerified && (
                            <>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary"
                                    onClick={() => {
                                        handleViewPdf().then(() => setActiveTab('pdf'));
                                    }}
                                    disabled={pdfBusy}
                                >
                                    <FiEye size={14} />
                                    <span>View Report</span>
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary"
                                    onClick={handlePrintPdf}
                                    disabled={pdfBusy}
                                >
                                    <FiPrinter size={14} />
                                    <span>Print Report</span>
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-primary"
                                    onClick={handleDownloadPdf}
                                    disabled={pdfBusy}
                                >
                                    <FiDownload size={14} />
                                    <span>{pdfBusy ? 'Generating PDF...' : 'Download PDF'}</span>
                                </button>
                                {mode === 'verification' && canVerifyPermission && (
                                    <button
                                        type="button"
                                        className="lre-btn lre-btn-warning"
                                        onClick={() => {
                                            setPromptAction('amendment');
                                            setPromptReason('');
                                        }}
                                        disabled={saving}
                                    >
                                        <FiEdit3 size={14} />
                                        <span>Amend Report</span>
                                    </button>
                                )}
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default LabResultModal;
