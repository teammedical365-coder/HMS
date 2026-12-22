import React, { useState, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { labAPI } from '../../utils/api';
import { downloadPdfBlob, extractBlobErrorMessage, printPdfBlob } from '../../utils/labPdfActions';
import { useAuth } from '../../store/hooks';
import {
    FiX, FiCheck, FiCheckCircle, FiAlertTriangle, FiAlertOctagon, FiClock,
    FiSave, FiSend, FiRotateCcw, FiFileText, FiRefreshCw, FiZap, FiCpu,
    FiEdit3, FiLayers, FiShield, FiDownload, FiPrinter, FiEye, FiLock, FiExternalLink
} from 'react-icons/fi';
import './LabResultEntry.css';

const getStatusBadgeClass = (status) => {
    switch (status) {
        case 'VERIFIED':
        case 'APPROVED':
        case 'RELEASED':
            return 'lre-badge lre-badge-verified';
        case 'SUBMITTED':
            return 'lre-badge lre-badge-submitted';
        case 'UNDER_REVIEW':
        case 'GENERATED':
            return 'lre-badge lre-badge-review';
        case 'CORRECTION_REQUESTED':
            return 'lre-badge lre-badge-correction';
        case 'REJECTED':
            return 'lre-badge lre-badge-rejected';
        case 'DRAFT':
            return 'lre-badge lre-badge-draft';
        default:
            return 'lre-badge lre-badge-pending';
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

const formatReceiptStatusLabel = (sampleStatus) => {
    if (sampleStatus === 'PROCESSING') return 'In Analyzer Run';
    if (sampleStatus === 'PROCESSING_COMPLETED') return 'Analyzer Run Completed';
    if (sampleStatus === 'ACCEPTED' || sampleStatus === 'PROCESSING_PENDING') return 'Received In Lab (Bench Ready)';
    if (sampleStatus === 'RECEIVED_AT_PROCESSING_LAB') return 'Received In Lab';
    if (sampleStatus === 'ON_HOLD') return 'On Hold (Bench)';
    return sampleStatus ? String(sampleStatus).replace(/_/g, ' ') : 'Bench Ready';
};

const formatWorkflowStateLabel = (status) => {
    if (!status || status === 'UNDER_REVIEW' || status === 'GENERATED' || status === 'SUBMITTED') return 'Pending_review';
    if (status === 'APPROVED') return 'Approved (Awaiting Release)';
    if (status === 'RELEASED' || status === 'VERIFIED') return 'Released';
    if (status === 'REJECTED') return 'Rejected';
    return String(status).replace(/_/g, ' ');
};

const LabResultModal = ({
    isOpen,
    onClose,
    resultId,
    sampleId,
    testId,
    orderId,
    reportId = null,
    reportRow = null,
    sampleTests = null,
    onSwitchSampleTest = null,
    mode = 'entry', // 'entry' | 'verification'
    onActionSuccess
}) => {
    const { user } = useAuth();
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [pdfBusy, setPdfBusy] = useState(false);
    const [previewBlobUrl, setPreviewBlobUrl] = useState(null);

    const [result, setResult] = useState(null);
    const [sampleMeta, setSampleMeta] = useState(null);
    const [orderMeta, setOrderMeta] = useState(null);
    const [linkedReport, setLinkedReport] = useState(null);
    const [parameters, setParameters] = useState([]);

    // Entry fields (Screenshots 2-4)
    const [analyzerName, setAnalyzerName] = useState('');
    const [reagentLotNumber, setReagentLotNumber] = useState('');
    const [benchNotes, setBenchNotes] = useState('');
    const [autofillUsed, setAutofillUsed] = useState(false);

    // Pathologist clinical review fields (Screenshots 7-9)
    const [clinicalFindings, setClinicalFindings] = useState('');
    const [qualityNotes, setQualityNotes] = useState('');
    const [overallRemarks, setOverallRemarks] = useState('');
    const [clinicalNotes, setClinicalNotes] = useState('');
    const [confirmStep, setConfirmStep] = useState(false);
    const [authChecked, setAuthChecked] = useState(false);

    const [activeTab, setActiveTab] = useState('parameters');
    const [history, setHistory] = useState([]);
    const [isEditingInReview, setIsEditingInReview] = useState(false);

    const [promptAction, setPromptAction] = useState(null); // 'reject' | 'correction' | 'amendment'
    const [promptReason, setPromptReason] = useState('');
    const [promptNotes, setPromptNotes] = useState('');
    const [errorMsg, setErrorMsg] = useState('');

    const initKeyRef = useRef('');

    useEffect(() => {
        return () => {
            if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
        };
    }, [previewBlobUrl]);

    const effectiveReportId = reportId || reportRow?.reportId || linkedReport?._id || null;
    const effectivePrimaryResultId = resultId || reportRow?.primaryResultId || null;

    useEffect(() => {
        if (!isOpen) {
            setResult(null);
            setSampleMeta(null);
            setOrderMeta(null);
            setLinkedReport(null);
            setParameters([]);
            setHistory([]);
            setAnalyzerName('');
            setReagentLotNumber('');
            setBenchNotes('');
            setAutofillUsed(false);
            setClinicalFindings('');
            setQualityNotes('');
            setOverallRemarks('');
            setClinicalNotes('');
            setConfirmStep(false);
            setAuthChecked(false);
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
        const targetRepId = reportId || reportRow?.reportId || null;
        const targetResId = resultId || reportRow?.primaryResultId || null;
        const reqKey = `${targetRepId || ''}_${targetResId || ''}_${sampleId || ''}_${testId || ''}_${orderId || ''}_${mode}`;

        const fetchOrInit = async () => {
            setLoading(true);
            setErrorMsg('');
            setConfirmStep(false);
            setAuthChecked(false);

            try {
                let resDoc = null;
                let resHistory = [];
                let resSample = null;
                let resOrder = null;
                let resReport = reportRow ? { ...reportRow, _id: reportRow.reportId } : null;

                // Load LabReport first when opening from Pathologist Workstation with reportId
                if (mode === 'verification' && targetRepId) {
                    const repRes = await labAPI.reports.getReportById(targetRepId);
                    const loadedRep = repRes?.data || repRes?.report || null;
                    if (loadedRep) {
                        resReport = loadedRep;
                    }
                }

                const resolvedResId = targetResId || resReport?.tests?.[0]?.testResultId || null;

                if (resolvedResId) {
                    const res = await labAPI.results.getResultById(resolvedResId);
                    if (res?.success) {
                        resDoc = res.result;
                        resHistory = res.history || [];
                        resSample = res.sample || null;
                        resOrder = res.order || null;
                        if (!resReport && res.linkedReport) resReport = res.linkedReport;
                    }
                } else if (testId && (sampleId || orderId)) {
                    const initRes = await labAPI.results.initializeResult({ sampleId, testId, orderId });
                    if (initRes?.success) {
                        resDoc = initRes.result;
                        resHistory = initRes.history || [];
                        resSample = initRes.sample || null;
                        resOrder = initRes.order || null;
                        if (!resReport && initRes.linkedReport) resReport = initRes.linkedReport;
                    }
                }

                // Move SUBMITTED result to UNDER_REVIEW cleanly on first Pathologist open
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

                if (!cancelled && (resDoc || resReport)) {
                    setResult(resDoc);
                    setSampleMeta(resSample);
                    setOrderMeta(resOrder);
                    setLinkedReport(resReport);
                    setParameters(
                        resDoc?.resultParameters
                        || resReport?.tests?.[0]?.parameters
                        || []
                    );

                    const initAnalyzer = resDoc?.analyzerName
                        || resSample?.processing?.analyzerReference
                        || resReport?.tests?.[0]?.analyzerName
                        || '';
                    const initLot = resDoc?.reagentLotNumber
                        || resReport?.tests?.[0]?.reagentLotNumber
                        || '';
                    const initBenchNotes = resDoc?.benchNotes
                        || resDoc?.overallRemarks
                        || resReport?.tests?.[0]?.benchNotes
                        || resReport?.tests?.[0]?.overallRemarks
                        || '';

                    setAnalyzerName(initAnalyzer);
                    setReagentLotNumber(initLot);
                    setBenchNotes(initBenchNotes);
                    setOverallRemarks(resDoc?.overallRemarks || initBenchNotes);
                    setClinicalNotes(resDoc?.clinicalNotes || '');

                    const initFindings = resReport?.overallInterpretation
                        || resDoc?.clinicalFindings
                        || initBenchNotes
                        || '';
                    const initQuality = resReport?.qualityNotes
                        || resDoc?.qualityNotes
                        || resDoc?.clinicalNotes
                        || '';

                    setClinicalFindings(initFindings);
                    setQualityNotes(initQuality);

                    // Merge report audit history & result history if available
                    if (resHistory.length > 0) {
                        setHistory(resHistory);
                    } else if (Array.isArray(resReport?.auditHistory)) {
                        setHistory(resReport.auditHistory.slice().reverse());
                    }
                }
            } catch (err) {
                if (!cancelled) {
                    console.error('Failed to load or initialize result:', err);
                    setErrorMsg(err.response?.data?.message || err.message || 'Failed to load diagnostic workstation data');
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
    }, [isOpen, resultId, reportId, reportRow, sampleId, testId, orderId, mode]);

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
            if (['positive', 'reactive', 'present', 'detected', 'abnormal', 'yes'].includes(lower)) {
                p.abnormalFlag = 'ABNORMAL';
            } else {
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

    // Controlled Demo / Test Helper: Populates normal mid-range values ONLY from configured reference ranges
    const handleAutofillNormalValues = () => {
        let filledCount = 0;
        const nextParams = parameters.map((p) => {
            const inputMode = resolveParamInputMode(p);
            const snap = p.referenceRangeSnapshot || {};
            if (inputMode === 'NUMERIC') {
                if (snap.normalMin != null && snap.normalMax != null) {
                    const min = Number(snap.normalMin);
                    const max = Number(snap.normalMax);
                    if (!Number.isNaN(min) && !Number.isNaN(max)) {
                        const mid = (min + max) / 2;
                        const dp = p.decimalPlaces != null ? Number(p.decimalPlaces) : (max - min <= 10 ? 2 : max - min <= 50 ? 1 : 0);
                        const rounded = Number(mid.toFixed(Math.min(Math.max(dp, 0), 2)));
                        filledCount += 1;
                        return evaluateClientParam(p, String(rounded));
                    }
                }
                return p;
            }
            if (inputMode === 'QUALITATIVE') {
                filledCount += 1;
                return evaluateClientParam(p, 'Negative');
            }
            if (inputMode === 'BOOLEAN') {
                filledCount += 1;
                return evaluateClientParam(p, 'No');
            }
            if (inputMode === 'DROPDOWN') {
                const choices = resolveChoicesForParam(p, inputMode);
                if (choices.length > 0) {
                    const normalChoice = choices.find((c) => /normal|negative|absent/i.test(String(c))) || choices[0];
                    filledCount += 1;
                    return evaluateClientParam(p, String(normalChoice));
                }
            }
            return p;
        });

        setParameters(nextParams);
        if (!benchNotes.trim()) {
            setBenchNotes('Analyzer run completed without flags. Controls verified within ±2SD.');
        }
        setAutofillUsed(true);
        if (filledCount > 0) {
            toast.success(`Populated ${filledCount} configured parameter(s) with normal reference values for inspection.`);
        } else {
            toast('No configured normal reference intervals found to autofill.');
        }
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
                analyzerName: analyzerName.trim(),
                reagentLotNumber: reagentLotNumber.trim(),
                benchNotes: benchNotes.trim(),
                overallRemarks: benchNotes.trim() || overallRemarks,
                clinicalNotes,
                autofillUsed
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
                analyzerName: analyzerName.trim(),
                reagentLotNumber: reagentLotNumber.trim(),
                benchNotes: benchNotes.trim(),
                overallRemarks: benchNotes.trim() || overallRemarks,
                clinicalNotes,
                autofillUsed
            });
            if (res?.success) {
                toast.success('Results saved and pushed to Pathologist queue.');
                if (onActionSuccess) onActionSuccess(res.result);
                onClose();
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Failed to push results to Pathologist queue';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    // Multi-panel check in Clinical Review mode
    const reportTestsList = Array.isArray(linkedReport?.tests) && linkedReport.tests.length > 0
        ? linkedReport.tests
        : (result ? [{
            testResultId: result._id,
            testId: result.testId,
            testCode: result.testCode,
            testName: result.testName,
            department: result.department,
            parameters
        }] : []);

    const isMultiPanelReport = reportTestsList.length > 1;
    const allPanelParams = isMultiPanelReport
        ? reportTestsList.flatMap((t) => t.parameters || [])
        : parameters;

    const missingRequiredCount = allPanelParams.filter(
        (p) => p.isRequired !== false && (p.enteredValue == null || String(p.enteredValue).trim() === '')
    ).length;
    const allAnalytesComplete = allPanelParams.length > 0 && missingRequiredCount === 0;

    // Step 1 -> Step 2 transition for Pathologist Approval & Sign-Off
    const handleOpenConfirmApproval = () => {
        setErrorMsg('');
        if (!allAnalytesComplete) {
            const msg = `${missingRequiredCount} required analyte parameter(s) are incomplete and must be entered before sign-off.`;
            setErrorMsg(msg);
            toast.error(msg);
            return;
        }
        if (isEditingInReview) {
            const valErr = validateParametersBeforeSubmit();
            if (valErr) {
                setErrorMsg(valErr);
                toast.error(valErr);
                return;
            }
        }
        if (!clinicalFindings.trim()) {
            const msg = 'Pathologist Clinical Findings & Interpretation is required before approving & signing.';
            setErrorMsg(msg);
            toast.error(msg);
            return;
        }
        setAuthChecked(false);
        setConfirmStep(true);
    };

    // Step 2: Confirm Pathologist Approval & Sign-Off -> moves to APPROVED (Awaiting Release)
    const handleConfirmApproveAndSign = async () => {
        if (!authChecked) {
            toast.error('Please check Consultant Pathologist Authorization to continue.');
            return;
        }
        setSaving(true);
        setErrorMsg('');
        try {
            let res = null;
            const targetRepId = linkedReport?._id || reportId || reportRow?.reportId;

            if (targetRepId && !isEditingInReview) {
                res = await labAPI.reports.approveReport(targetRepId, {
                    clinicalFindings: clinicalFindings.trim(),
                    qualityNotes: qualityNotes.trim(),
                    authorizationConfirmed: true
                });
            } else if (result?._id) {
                res = await labAPI.results.verifyResult(result._id, {
                    parameters: isEditingInReview ? parameters : undefined,
                    clinicalFindings: clinicalFindings.trim(),
                    qualityNotes: qualityNotes.trim(),
                    overallRemarks: clinicalFindings.trim(),
                    clinicalNotes: qualityNotes.trim(),
                    authorizationConfirmed: true
                });
            }

            if (res?.success) {
                const updatedRep = res.data || res.linkedReport || linkedReport;
                toast.success(`Report ${updatedRep?.reportNumber || ''} approved & signed — now Awaiting Release.`);
                if (onActionSuccess) onActionSuccess(res.result || updatedRep);
                onClose();
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Failed to approve & sign report';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    const handleReleaseFromModal = async () => {
        const targetRepId = linkedReport?._id || reportId || reportRow?.reportId;
        if (!targetRepId) return;
        setSaving(true);
        setErrorMsg('');
        try {
            const res = await labAPI.reports.releaseReport(targetRepId);
            if (res?.success) {
                const updatedRep = res.data || res.report || { ...linkedReport, reportStatus: 'RELEASED' };
                setLinkedReport(updatedRep);
                toast.success(`Diagnostic report ${updatedRep.reportNumber || ''} released!`);
                if (onActionSuccess) onActionSuccess(updatedRep);
            }
        } catch (err) {
            const msg = err.response?.data?.message || err.message || 'Failed to release report';
            setErrorMsg(msg);
            toast.error(msg);
        } finally {
            setSaving(false);
        }
    };

    const handleViewPdf = async () => {
        const targetRepId = linkedReport?._id || reportId || reportRow?.reportId;
        if (!targetRepId && !result?._id) return;
        setPdfBusy(true);
        try {
            const blob = targetRepId
                ? await labAPI.reports.getReportPdfBlob(targetRepId, 'inline')
                : await labAPI.results.getResultPdfBlob(result._id, 'inline');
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
        const targetRepId = linkedReport?._id || reportId || reportRow?.reportId;
        if (!targetRepId && !result?._id) return;
        setPdfBusy(true);
        try {
            const blob = targetRepId
                ? await labAPI.reports.getReportPdfBlob(targetRepId, 'attachment')
                : await labAPI.results.getResultPdfBlob(result._id, 'attachment');
            const fname = linkedReport?.reportNumber
                ? `${linkedReport.reportNumber}.pdf`
                : `${result?.orderNumber || 'Diagnostic_Report'}.pdf`;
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
        const targetRepId = linkedReport?._id || reportId || reportRow?.reportId;
        if (!targetRepId && !result?._id) return;
        setPdfBusy(true);
        try {
            const blob = targetRepId
                ? await labAPI.reports.getReportPdfBlob(targetRepId, 'inline')
                : await labAPI.results.getResultPdfBlob(result._id, 'inline');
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
        const targetRepId = linkedReport?._id || reportId || reportRow?.reportId;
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
                if (targetRepId) {
                    res = await labAPI.reports.rejectReport(targetRepId, { reason: promptReason.trim() });
                } else if (result?._id) {
                    res = await labAPI.results.rejectResult(result._id, {
                        rejectionReason: promptReason.trim(),
                        notes: promptNotes.trim()
                    });
                }
            } else if (promptAction === 'correction' && result?._id) {
                res = await labAPI.results.requestCorrection(result._id, {
                    correctionReason: promptReason.trim(),
                    notes: promptNotes.trim()
                });
            } else if (promptAction === 'amendment' && result?._id) {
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
                    reject: 'Report rejected and returned for technician correction.',
                    correction: 'Correction request sent to Lab Technician.'
                };
                toast.success(labelMap[promptAction] || 'Action completed.');
                if (onActionSuccess) onActionSuccess(res.result || res.data);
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

    // Role & Workflow State Derivation
    const roleRaw = String(user?.roleName || user?._roleData?.name || user?.role || '').toLowerCase();
    const userPerms = user?.permissions || user?._roleData?.permissions || [];
    const isAdminUser = roleRaw.includes('admin') || roleRaw === 'superadmin' || userPerms.includes('*');
    const canVerifyPermission = isAdminUser || roleRaw.includes('pathologist') || userPerms.includes('results:verify') || userPerms.includes('reports:approve');
    const currentUserId = String(user?._id || user?.id || '');
    const isSelfEntered = Boolean(
        currentUserId &&
        !isAdminUser &&
        (
            (result?.enteredBy && String(result.enteredBy) === currentUserId) ||
            (result?.submittedBy && String(result.submittedBy) === currentUserId)
        )
    );

    const reportStatusUpper = String(linkedReport?.reportStatus || reportRow?.reportStatus || '').toUpperCase();
    const resultStatusUpper = String(result?.resultStatus || '').toUpperCase();

    const isReportReleased = reportStatusUpper === 'RELEASED';
    const isReportApproved = reportStatusUpper === 'APPROVED';
    const isReportRejected = reportStatusUpper === 'REJECTED' || resultStatusUpper === 'REJECTED';
    const isRejected = isReportRejected;
    const isVerified = resultStatusUpper === 'VERIFIED' || isReportApproved || isReportReleased;
    const isAlreadyPushedFromEntry = mode === 'entry' && ['SUBMITTED', 'UNDER_REVIEW', 'VERIFIED'].includes(resultStatusUpper);
    const isEligibleForSignOff = mode === 'verification'
        && !isReportApproved
        && !isReportReleased
        && !isReportRejected
        && (
            ['GENERATED', 'UNDER_REVIEW'].includes(reportStatusUpper)
            || ['SUBMITTED', 'UNDER_REVIEW'].includes(resultStatusUpper)
        );
    const isCorrectionRequested = resultStatusUpper === 'CORRECTION_REQUESTED';
    const isReadOnly = isVerified || isAlreadyPushedFromEntry || (mode === 'verification' && !isEditingInReview);

    const hasAnyCritical = allPanelParams.some((p) => p.criticalFlag);
    const hasAnyAbnormal = allPanelParams.some((p) =>
        ['LOW', 'HIGH', 'ABNORMAL', 'CRITICAL LOW', 'CRITICAL HIGH'].includes(String(p.abnormalFlag).toUpperCase())
    );
    const hasMissingRangeWarning = parameters.some(
        (p) => resolveParamInputMode(p) === 'NUMERIC' && (p.rangeWarning || p.abnormalFlag === 'RANGE_NOT_CONFIGURED' || !p.referenceRangeText || p.referenceRangeText === 'Not Configured')
    );

    const revisions = result?.correctionHistory || [];
    const patientSnap = result?.patientSnapshot || linkedReport?.patientSnapshot || reportRow?.patientSnapshot || {};
    const mrn = patientSnap.mrn || patientSnap.uhid || 'N/A';
    const effectiveOrderNum = result?.orderNumber || linkedReport?.orderNumber || reportRow?.orderNumber || 'N/A';
    const effectiveReportNum = linkedReport?.reportNumber || reportRow?.reportNumber || effectiveOrderNum || 'Diagnostic Report';
    const draftedBy = linkedReport?.generatedByName || reportRow?.draftedByName || result?.submittedByName || result?.enteredByName || 'Lab Technician';
    const panelNamesLabel = reportTestsList.map((t) => t.testCode || t.testName).filter(Boolean).join(', ') || result?.testName || 'Diagnostic Panel';
    const currentWorkflowState = reportStatusUpper || resultStatusUpper || 'UNDER_REVIEW';

    return (
        <div className="lrm-overlay" role="dialog" aria-modal="true" aria-label="Laboratory Clinical Workstation Modal">
            <div className="lrm-card" onClick={(e) => e.stopPropagation()}>
                {/* Header */}
                <div className="lrm-header">
                    <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="lrm-title-row">
                            <h3 className="lrm-title">
                                {mode === 'entry'
                                    ? 'Test Result Entry & Analyzer Feeding Workstation'
                                    : `Diagnostic Report Clinical Review: ${effectiveReportNum}`}
                            </h3>
                            {mode === 'entry' && result?.resultStatus && (
                                <span className={getStatusBadgeClass(result.resultStatus)}>
                                    {String(result.resultStatus).replace(/_/g, ' ')}
                                </span>
                            )}
                            {result?.revisionNumber > 1 && (
                                <span className="lre-badge lre-badge-draft">
                                    Revision #{result.revisionNumber}
                                </span>
                            )}
                        </div>

                        {/* Multi-test selector tabs when tube has multiple ordered tests */}
                        {mode === 'entry' && Array.isArray(sampleTests) && sampleTests.length > 1 && (
                            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                                {sampleTests.map((st, idx) => {
                                    const active = String(st.testId) === String(testId || result?.testId);
                                    const pushed = ['SUBMITTED', 'UNDER_REVIEW', 'VERIFIED'].includes(st.resultStatus);
                                    return (
                                        <button
                                            key={st.testId || idx}
                                            type="button"
                                            className={`lre-btn lre-btn-sm ${active ? 'lre-btn-primary' : 'lre-btn-secondary'}`}
                                            onClick={() => onSwitchSampleTest && onSwitchSampleTest(st)}
                                        >
                                            <span>{st.testCode || st.testName}</span>
                                            {pushed && <FiCheck size={11} />}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                        {mode === 'verification' && (result || linkedReport) && (
                            <button
                                type="button"
                                className="lre-btn lre-btn-secondary lre-btn-sm"
                                onClick={handleViewPdf}
                                disabled={pdfBusy}
                                title={isReportReleased || isReportApproved ? 'View Official PDF Report' : 'Preview Draft PDF Report'}
                            >
                                <FiEye size={13} />
                                <span>{previewBlobUrl ? 'Refresh Preview' : (isReportReleased || isReportApproved ? 'View PDF' : 'Preview Draft')}</span>
                            </button>
                        )}
                        {mode === 'verification' && isEligibleForSignOff && !isMultiPanelReport && !confirmStep && canVerifyPermission && (
                            <button
                                type="button"
                                className={`lre-btn lre-btn-sm ${isEditingInReview ? 'lre-btn-warning' : 'lre-btn-secondary'}`}
                                onClick={() => setIsEditingInReview((prev) => !prev)}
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

                {/* Pathologist Tabs */}
                {mode === 'verification' && !confirmStep && (
                    <div className="lrm-tabs">
                        <button
                            type="button"
                            className={`lrm-tab-btn ${activeTab === 'parameters' ? 'active' : ''}`}
                            onClick={() => setActiveTab('parameters')}
                        >
                            <FiFileText size={14} />
                            <span>Clinical Review ({allPanelParams.length})</span>
                        </button>
                        {previewBlobUrl && (
                            <button
                                type="button"
                                className={`lrm-tab-btn ${activeTab === 'pdf' ? 'active' : ''}`}
                                onClick={() => setActiveTab('pdf')}
                            >
                                <FiEye size={14} />
                                <span>{isReportReleased || isReportApproved ? 'Diagnostic Report PDF' : 'Draft Preview'}</span>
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
                        {revisions.length > 0 && (
                            <button
                                type="button"
                                className={`lrm-tab-btn ${activeTab === 'revisions' ? 'active' : ''}`}
                                onClick={() => setActiveTab('revisions')}
                            >
                                <FiLayers size={14} />
                                <span>Revisions ({revisions.length})</span>
                            </button>
                        )}
                    </div>
                )}

                {/* Scrollable Body */}
                <div className="lrm-body" data-scrollable="true" data-lenis-prevent="true">
                    {errorMsg && (
                        <div className="lrm-alert-strip lrm-alert-critical" role="alert">
                            <FiAlertTriangle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                            <div>{errorMsg}</div>
                        </div>
                    )}

                    {loading ? (
                        <div className="lre-empty-box">
                            <FiRefreshCw className="lre-spin" size={28} style={{ color: '#2563eb' }} />
                            <h4>Loading Laboratory Panel &amp; Parameters...</h4>
                            <p>Fetching test catalogue definitions, age/gender reference intervals, and specimen state.</p>
                        </div>
                    ) : mode === 'entry' ? (
                        /* =====================================================================
                           ENTRY MODE: TEST RESULT ENTRY & ANALYZER FEEDING WORKSTATION (Screenshots 2-4)
                           ===================================================================== */
                        <>
                            {result && (
                                <div className="lrm-entry-summary-card">
                                    <div>
                                        <span className="lrm-ctx-label">SPECIMEN BARCODE</span>
                                        <span className="lrm-ctx-val lre-mono" style={{ color: '#2563eb', fontSize: '14px' }}>
                                            {result.barcode || sampleMeta?.barcode || 'N/A'}
                                        </span>
                                        <span className="lrm-ctx-sub">
                                            {[sampleMeta?.containerType, sampleMeta?.specimenType].filter(Boolean).join(' • ') || 'Clinical Specimen'}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="lrm-ctx-label">PATIENT DETAILS</span>
                                        <span className="lrm-ctx-val">{patientSnap.name || 'Registered Patient'}</span>
                                        <span className="lrm-ctx-sub">
                                            MRN: {mrn} &bull; {effectiveOrderNum}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="lrm-ctx-label">TESTS ORDERED</span>
                                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                                            <span className="lre-badge lre-badge-submitted">
                                                {result.testCode || result.testName}
                                            </span>
                                            {result.testCode && result.testName && result.testCode !== result.testName && (
                                                <span style={{ fontSize: '11.5px', color: '#475569', fontWeight: 600 }}>
                                                    {result.testName}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                    <div>
                                        <span className="lrm-ctx-label">RECEIPT STATUS</span>
                                        <div style={{ marginTop: '4px' }}>
                                            <span className="lre-badge lre-badge-submitted">
                                                {formatReceiptStatusLabel(sampleMeta?.status)}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {isAlreadyPushedFromEntry && (
                                <div className="lrm-alert-strip" style={{ background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af' }}>
                                    <FiCheckCircle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                                    <div>
                                        <strong>Already Pushed to Pathologist Queue:</strong> Current status is{' '}
                                        <strong>{result?.resultStatus?.replace(/_/g, ' ')}</strong>. Duplicate submission is locked unless returned for correction.
                                    </div>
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
                                        <strong>CRITICAL / PANIC VALUE ALERT:</strong> One or more entered results breach configured critical thresholds.
                                    </div>
                                </div>
                            )}

                            {hasMissingRangeWarning && (
                                <div className="lrm-alert-strip lrm-alert-warning">
                                    <FiAlertTriangle size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
                                    <div>
                                        <strong>Reference Interval Notice:</strong> Some parameters do not have a configured interval for this patient&apos;s age/gender.
                                    </div>
                                </div>
                            )}

                            {/* Analyte Feeding Grid Header & Controlled Autofill Button */}
                            <div className="lrm-grid-toolbar">
                                <div className="lrm-grid-title-group">
                                    <h4 className="lrm-grid-title">
                                        Analyte Feeding Grid ({parameters.length} Parameters)
                                    </h4>
                                    <span className={`lrm-profile-pill ${
                                        hasAnyCritical
                                            ? 'lrm-profile-critical'
                                            : hasAnyAbnormal
                                                ? 'lrm-profile-abnormal'
                                                : 'lrm-profile-normal'
                                    }`}>
                                        {hasAnyCritical ? (
                                            <><FiAlertOctagon size={12} /> Critical Alert</>
                                        ) : hasAnyAbnormal ? (
                                            <><FiAlertTriangle size={12} /> Out of Range</>
                                        ) : (
                                            <><FiCheck size={12} /> Normal Profile</>
                                        )}
                                    </span>
                                </div>

                                {!isReadOnly && parameters.length > 0 && (
                                    <button
                                        type="button"
                                        className="lrm-autofill-btn"
                                        onClick={handleAutofillNormalValues}
                                        disabled={saving}
                                        title="Populate configured reference midpoints for quick testing/verification"
                                    >
                                        <FiZap size={13} style={{ color: '#2563eb' }} />
                                        <span>Autofill Normal Values</span>
                                    </button>
                                )}
                            </div>

                            {parameters.length === 0 ? (
                                <div className="lre-empty-box" style={{ border: '1px dashed #cbd5e1', borderRadius: '12px' }}>
                                    <h4>No Parameters Configured in Test Catalogue</h4>
                                    <p>Configure analytes for <strong>{result?.testName}</strong> in Test Catalogue to feed analyzer results.</p>
                                </div>
                            ) : (
                                <div className="lrm-param-table-wrap">
                                    <table className="lrm-param-table">
                                        <thead>
                                            <tr>
                                                <th style={{ width: '28%' }}>ANALYTE / PARAMETER</th>
                                                <th style={{ width: '24%' }}>OBSERVED RESULT *</th>
                                                <th style={{ width: '11%' }}>UNIT</th>
                                                <th style={{ width: '22%' }}>REFERENCE RANGE</th>
                                                <th style={{ width: '15%' }}>FLAG</th>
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
                                                    <tr key={p.parameterId || idx} className={p.criticalFlag ? 'lre-row-critical' : ''}>
                                                        <td>
                                                            <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                                                {p.parameterName}
                                                            </div>
                                                            <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                                                                {p.parameterCode || inputMode}
                                                            </div>
                                                        </td>
                                                        <td>
                                                            {isReadOnly ? (
                                                                <strong style={{
                                                                    color: p.criticalFlag
                                                                        ? '#dc2626'
                                                                        : ['LOW', 'HIGH', 'ABNORMAL', 'CRITICAL LOW', 'CRITICAL HIGH'].includes(flagUpper)
                                                                            ? '#b45309'
                                                                            : '#0f172a'
                                                                }}>
                                                                    {hasVal ? p.enteredValue : '—'}
                                                                </strong>
                                                            ) : ['QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(inputMode) ? (
                                                                <select
                                                                    className="lrm-param-select"
                                                                    value={p.enteredValue || ''}
                                                                    onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                >
                                                                    <option value="">Select value...</option>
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
                                                                    placeholder="Enter value..."
                                                                />
                                                            ) : (
                                                                <input
                                                                    type="text"
                                                                    className="lrm-param-input"
                                                                    value={p.enteredValue ?? ''}
                                                                    onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                    placeholder="Enter value..."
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
                                                                <span className="lre-badge lre-badge-unconfigured">No Matching Interval</span>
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
                                                            ) : p.criticalFlag || flagUpper.includes('CRITICAL') ? (
                                                                <span className="lre-badge lre-badge-critical">
                                                                    <FiAlertOctagon size={11} /> CRITICAL
                                                                </span>
                                                            ) : flagUpper === 'LOW' ? (
                                                                <span className="lre-badge lre-badge-submitted">&darr; LOW</span>
                                                            ) : flagUpper === 'HIGH' ? (
                                                                <span className="lre-badge lre-badge-correction">&uarr; HIGH</span>
                                                            ) : flagUpper === 'ABNORMAL' ? (
                                                                <span className="lre-badge lre-badge-correction">ABNORMAL</span>
                                                            ) : isUnconfiguredRange ? (
                                                                <span className="lre-badge lre-badge-unconfigured">UNFLAGGED</span>
                                                            ) : (
                                                                <span className="lre-badge lre-badge-normal">NORMAL</span>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            {/* Analyzer Instrument, Lot # & Bench Notes (Screenshot 4) */}
                            <div className="lrm-analyzer-fields-grid">
                                <div>
                                    <label className="lrm-field-label" htmlFor="lrm-analyzer-name">
                                        <FiCpu size={13} style={{ color: '#2563eb', marginRight: '5px', verticalAlign: '-2px' }} />
                                        Testing Analyzer / Instrument
                                    </label>
                                    <input
                                        id="lrm-analyzer-name"
                                        type="text"
                                        className="lrm-param-input"
                                        value={analyzerName}
                                        onChange={(e) => setAnalyzerName(e.target.value)}
                                        disabled={isReadOnly}
                                        placeholder="e.g. Beckman Coulter DxH 900"
                                    />
                                </div>
                                <div>
                                    <label className="lrm-field-label" htmlFor="lrm-reagent-lot">
                                        Reagent Calibration Batch / Lot #
                                    </label>
                                    <input
                                        id="lrm-reagent-lot"
                                        type="text"
                                        className="lrm-param-input"
                                        value={reagentLotNumber}
                                        onChange={(e) => setReagentLotNumber(e.target.value)}
                                        disabled={isReadOnly}
                                        placeholder="e.g. LOT-2026-X89"
                                    />
                                </div>
                            </div>

                            <div>
                                <label className="lrm-field-label" htmlFor="lrm-bench-notes">
                                    <FiFileText size={13} style={{ color: '#2563eb', marginRight: '5px', verticalAlign: '-2px' }} />
                                    Bench Notes &amp; Preliminary Observations
                                </label>
                                <textarea
                                    id="lrm-bench-notes"
                                    className="lrm-textarea"
                                    rows={2}
                                    value={benchNotes}
                                    onChange={(e) => setBenchNotes(e.target.value)}
                                    disabled={isReadOnly}
                                    placeholder="Analyzer run completed without flags. Controls verified within ±2SD."
                                />
                            </div>
                        </>
                    ) : activeTab === 'pdf' && previewBlobUrl ? (
                        /* =====================================================================
                           PDF PREVIEW TAB
                           ===================================================================== */
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', padding: '8px 12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
                                <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
                                    {isReportReleased ? 'Official Released Diagnostic Pathology Report' : isReportApproved ? 'Pathologist Approved Diagnostic Report (Awaiting Release)' : 'Watermarked Draft Preview'}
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
                                    {(isReportApproved || isReportReleased || resultStatusUpper === 'VERIFIED') && (
                                        <button
                                            type="button"
                                            className="lre-btn lre-btn-primary lre-btn-sm"
                                            onClick={handleDownloadPdf}
                                            disabled={pdfBusy}
                                        >
                                            <FiDownload size={13} />
                                            <span>Download PDF</span>
                                        </button>
                                    )}
                                </div>
                            </div>
                            <div style={{ height: '58vh', border: '1px solid #cbd5e1', borderRadius: '12px', overflow: 'hidden', background: '#f1f5f9' }}>
                                <iframe
                                    src={previewBlobUrl}
                                    title="Diagnostic Pathology Report PDF"
                                    style={{ width: '100%', height: '100%', border: 'none' }}
                                />
                            </div>
                        </div>
                    ) : activeTab === 'parameters' ? (
                        /* =====================================================================
                           VERIFICATION MODE: PATHOLOGIST CLINICAL REVIEW (Screenshots 7-9)
                           ===================================================================== */
                        <>
                            {/* 3-Column Clinical Review Summary Header */}
                            <div className="lrm-review-summary">
                                <div>
                                    <span className="lrm-ctx-label">PATIENT NAME</span>
                                    <span className="lrm-ctx-val" style={{ fontSize: '14.5px' }}>
                                        {patientSnap.name || 'Registered Patient'}
                                    </span>
                                    <span className="lrm-ctx-sub">MRN: {mrn}</span>
                                </div>
                                <div>
                                    <span className="lrm-ctx-label">DIAGNOSTIC PANEL</span>
                                    <span className="lrm-ctx-val" style={{ color: '#2563eb', fontSize: '14px' }}>
                                        {panelNamesLabel}
                                    </span>
                                    <span className="lrm-ctx-sub">Order: {effectiveOrderNum}</span>
                                </div>
                                <div>
                                    <span className="lrm-ctx-label">DRAFTED BY</span>
                                    <span className="lrm-ctx-val">{draftedBy}</span>
                                    <span className="lrm-ctx-sub">
                                        Workflow State: <strong style={{ color: '#0f172a' }}>{formatWorkflowStateLabel(currentWorkflowState)}</strong>
                                    </span>
                                </div>
                            </div>

                            {/* Completeness Status Banner */}
                            {allAnalytesComplete ? (
                                <div className="lrm-complete-banner">
                                    <FiCheckCircle size={17} style={{ flexShrink: 0 }} />
                                    <div>
                                        <strong>All Analytes Complete:</strong>{' '}
                                        {hasAnyCritical
                                            ? 'All required parameters recorded — CRITICAL PANIC values flagged for immediate clinical correlation.'
                                            : hasAnyAbnormal
                                                ? 'All required parameters recorded — out-of-range parameters highlighted for Pathologist review.'
                                                : 'All required parameters recorded and verified within laboratory reference limits.'}
                                    </div>
                                </div>
                            ) : (
                                <div className="lrm-alert-strip lrm-alert-warning">
                                    <FiAlertTriangle size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                                    <div>
                                        <strong>Incomplete Analytes:</strong> {missingRequiredCount} required parameter(s) are missing. Reports cannot be approved or released until all analytes are entered.
                                    </div>
                                </div>
                            )}

                            {isReportRejected && (linkedReport?.rejectionReason || result?.rejectionReason) && (
                                <div className="lrm-alert-strip lrm-alert-critical">
                                    <FiAlertOctagon size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                                    <div>
                                        <strong>Rejected by {linkedReport?.rejectedByName || result?.rejectedByName || 'Pathologist'}:</strong>{' '}
                                        {linkedReport?.rejectionReason || result?.rejectionReason}
                                    </div>
                                </div>
                            )}

                            {mode === 'verification' && isSelfEntered && isEligibleForSignOff && (
                                <div className="lrm-alert-strip lrm-alert-warning">
                                    <FiShield size={17} style={{ flexShrink: 0, marginTop: '1px' }} />
                                    <div>
                                        <strong>Self-Approval Blocked:</strong> The user who entered or submitted these results cannot sign off on their own bench submission. Independent Consultant Pathologist authorization is required.
                                    </div>
                                </div>
                            )}

                            {confirmStep ? (
                                /* STEP 2: Confirm Pathologist Approval & Sign-Off (Screenshot 9) */
                                <>
                                    <div className="lrm-confirm-box">
                                        <h4 className="lrm-confirm-title">
                                            <FiShield size={17} />
                                            <span>Confirm Pathologist Approval &amp; Sign-Off</span>
                                        </h4>
                                        <p style={{ margin: 0, fontSize: '13.2px', lineHeight: 1.5 }}>
                                            You are about to authorize and digitally sign report <strong>{effectiveReportNum}</strong> for patient{' '}
                                            <strong>{patientSnap.name || 'Registered Patient'}</strong>. This decision moves the requisition into{' '}
                                            <strong>Approved</strong> status, locking verified analyte parameters under ISO 15189 accreditation standards.
                                        </p>
                                    </div>

                                    <label className="lrm-auth-check-card">
                                        <input
                                            type="checkbox"
                                            checked={authChecked}
                                            onChange={(e) => setAuthChecked(e.target.checked)}
                                            style={{ marginTop: '3px', width: '16px', height: '16px', accentColor: '#991b1b', cursor: 'pointer' }}
                                        />
                                        <span>
                                            <strong>Consultant Pathologist Authorization:</strong> I certify that I have thoroughly inspected all analyte values, reviewed pathological out-of-range alerts, verified clinical correlation, and hereby authorize report issuance.
                                        </span>
                                    </label>
                                </>
                            ) : (
                                /* STEP 1: Analyte Parameters & Interpretation (Screenshots 7-8) */
                                <>
                                    <div>
                                        <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', marginBottom: '10px' }}>
                                            Verified Diagnostic Test Results &amp; Analyte Parameters ({reportTestsList.length} {reportTestsList.length === 1 ? 'Test' : 'Tests'}):
                                        </div>

                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                                            {reportTestsList.map((panel, pIdx) => {
                                                const panelRows = (!isMultiPanelReport ? parameters : (panel.parameters || []));
                                                return (
                                                    <div key={panel.testResultId || panel.testId || pIdx} className="lrm-panel-group-box">
                                                        <div className="lrm-panel-group-head">
                                                            {panel.testName || panel.testCode || `Diagnostic Panel #${pIdx + 1}`}
                                                        </div>
                                                        <div style={{ overflowX: 'auto' }}>
                                                            <table className="lrm-param-table">
                                                                <thead>
                                                                    <tr>
                                                                        <th style={{ width: '28%' }}>PARAMETER / ANALYTE</th>
                                                                        <th style={{ width: '20%' }}>OBSERVED RESULT</th>
                                                                        <th style={{ width: '12%' }}>UNIT</th>
                                                                        <th style={{ width: '23%' }}>REFERENCE RANGE</th>
                                                                        <th style={{ width: '17%' }}>CLINICAL FLAG</th>
                                                                    </tr>
                                                                </thead>
                                                                <tbody>
                                                                    {panelRows.map((p, idx) => {
                                                                        const hasVal = p.enteredValue != null && String(p.enteredValue).trim() !== '';
                                                                        const inputMode = resolveParamInputMode(p);
                                                                        const selectChoices = resolveChoicesForParam(p, inputMode);
                                                                        const flagUpper = String(p.abnormalFlag || 'NORMAL').toUpperCase();
                                                                        const editableHere = isEditingInReview && !isMultiPanelReport && !isReportApproved && !isReportReleased;

                                                                        return (
                                                                            <tr key={p.parameterId || idx} className={p.criticalFlag ? 'lre-row-critical' : ''}>
                                                                                <td>
                                                                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{p.parameterName}</div>
                                                                                </td>
                                                                                <td>
                                                                                    {editableHere ? (
                                                                                        ['QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(inputMode) ? (
                                                                                            <select
                                                                                                className="lrm-param-select"
                                                                                                value={p.enteredValue || ''}
                                                                                                onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                                            >
                                                                                                <option value="">Select...</option>
                                                                                                {selectChoices.map((ch, cIdx) => (
                                                                                                    <option key={cIdx} value={ch}>{ch}</option>
                                                                                                ))}
                                                                                            </select>
                                                                                        ) : (
                                                                                            <input
                                                                                                type={inputMode === 'NUMERIC' ? 'number' : 'text'}
                                                                                                step="any"
                                                                                                className="lrm-param-input"
                                                                                                value={p.enteredValue ?? ''}
                                                                                                onChange={(e) => handleParamChange(idx, e.target.value)}
                                                                                            />
                                                                                        )
                                                                                    ) : (
                                                                                        <strong style={{
                                                                                            fontSize: '13.5px',
                                                                                            color: p.criticalFlag
                                                                                                ? '#dc2626'
                                                                                                : ['LOW', 'HIGH', 'ABNORMAL', 'CRITICAL LOW', 'CRITICAL HIGH'].includes(flagUpper)
                                                                                                    ? '#b45309'
                                                                                                    : '#0f172a'
                                                                                        }}>
                                                                                            {hasVal ? p.enteredValue : '—'}
                                                                                        </strong>
                                                                                    )}
                                                                                </td>
                                                                                <td style={{ color: '#475569' }}>{p.unit || '—'}</td>
                                                                                <td style={{ color: '#334155', fontWeight: 500 }}>
                                                                                    {p.referenceRangeText || '—'}
                                                                                </td>
                                                                                <td>
                                                                                    {!hasVal ? (
                                                                                        <span style={{ color: '#94a3b8' }}>—</span>
                                                                                    ) : p.criticalFlag || flagUpper.includes('CRITICAL') ? (
                                                                                        <span className="lre-badge lre-badge-critical">CRITICAL</span>
                                                                                    ) : ['LOW', 'HIGH', 'ABNORMAL'].includes(flagUpper) ? (
                                                                                        <span className="lre-badge lre-badge-correction">{flagUpper}</span>
                                                                                    ) : (
                                                                                        <span className="lre-badge lre-badge-normal">NORMAL</span>
                                                                                    )}
                                                                                </td>
                                                                            </tr>
                                                                        );
                                                                    })}
                                                                </tbody>
                                                            </table>
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>

                                    <div>
                                        <label className="lrm-field-label" htmlFor="lrm-path-findings">
                                            Pathologist Clinical Findings &amp; Interpretation *
                                        </label>
                                        <textarea
                                            id="lrm-path-findings"
                                            className="lrm-textarea"
                                            rows={3}
                                            value={clinicalFindings}
                                            onChange={(e) => setClinicalFindings(e.target.value)}
                                            disabled={!isEligibleForSignOff || !canVerifyPermission}
                                            placeholder="Enter required clinical findings, correlation, and diagnostic interpretation..."
                                        />
                                    </div>

                                    <div>
                                        <label className="lrm-field-label" htmlFor="lrm-path-quality">
                                            Pathologist Quality Notes &amp; Accreditation Certification (Optional)
                                        </label>
                                        <input
                                            id="lrm-path-quality"
                                            type="text"
                                            className="lrm-param-input"
                                            value={qualityNotes}
                                            onChange={(e) => setQualityNotes(e.target.value)}
                                            disabled={!isEligibleForSignOff || !canVerifyPermission}
                                            placeholder="Diagnostic findings correlate clinically. Verified under laboratory quality protocol."
                                        />
                                    </div>
                                </>
                            )}
                        </>
                    ) : activeTab === 'history' ? (
                        history.length === 0 ? (
                            <div className="lre-empty-box">
                                <FiClock size={28} style={{ color: '#94a3b8' }} />
                                <h4>No Audit Events Recorded Yet</h4>
                                <p>Every bench submission, pathologist review, approval, rejection, and release is audited here.</p>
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
                                                {String(h.action || '').replace(/_/g, ' ')} {h.revisionNumber ? `(Revision #${h.revisionNumber})` : ''}
                                            </strong>
                                            <span style={{ color: '#64748b' }}>{formatDateTime(h.timestamp)}</span>
                                        </div>
                                        <div style={{ color: '#475569', marginTop: '4px' }}>
                                            By <strong>{h.performedByName || 'Authorized Staff'}</strong>
                                            {h.newStatus ? ` • ${h.previousStatus || 'INIT'} → ${h.newStatus}` : ''}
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
                                <p>Result is on Revision #{result?.revisionNumber || 1}.</p>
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
                                                <strong>Justification:</strong> {rev.reason || 'Clinical amendment'}
                                            </div>
                                            <table className="lrm-param-table">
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

                    {/* Mandatory Reason Box (Reject / Correction / Amendment) */}
                    {promptAction && !confirmStep && (
                        <div className="lrm-reason-panel">
                            <h4 className="lrm-reason-title">
                                {promptAction === 'reject' && 'Reject Report — Mandatory Clinical Reason'}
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
                                        ? 'Specify which parameter(s) require repeat assay or correction...'
                                        : 'Enter mandatory clinical reason for audit log (results will be preserved)...'
                                }
                            />
                            {promptAction === 'correction' && (
                                <input
                                    type="text"
                                    className="lrm-param-input"
                                    value={promptNotes}
                                    onChange={(e) => setPromptNotes(e.target.value)}
                                    placeholder="Optional bench remarks..."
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
                                            ? 'Confirm Reject Report'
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
                        {(linkedReport?.approvedByName || result?.verifiedByName) && (
                            <span style={{ color: '#15803d', fontWeight: 700 }}>
                                Signed by: {linkedReport?.approvedByName || result?.verifiedByName}
                                {(linkedReport?.approvedAt || result?.verifiedAt) ? ` (${formatDateTime(linkedReport?.approvedAt || result?.verifiedAt)})` : ''}
                            </span>
                        )}
                    </div>

                    <div className="lrm-footer-actions" style={{ flexWrap: 'wrap' }}>
                        {confirmStep ? (
                            /* Step 2 Confirmation Footer (Screenshot 9) */
                            <>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-secondary"
                                    onClick={() => setConfirmStep(false)}
                                    disabled={saving}
                                >
                                    Back to Review
                                </button>
                                <button
                                    type="button"
                                    className="lre-btn lre-btn-crimson"
                                    onClick={handleConfirmApproveAndSign}
                                    disabled={!authChecked || saving || isSelfEntered || !canVerifyPermission}
                                >
                                    <FiShield size={14} />
                                    <span>{saving ? 'Signing...' : 'Confirm & Sign Report'}</span>
                                </button>
                            </>
                        ) : (
                            <>
                                {mode === 'entry' ? (
                                    <>
                                        {!isAlreadyPushedFromEntry && (
                                            <button
                                                type="button"
                                                className="lre-btn lre-btn-secondary"
                                                onClick={handleSaveDraft}
                                                disabled={saving || loading || !result}
                                            >
                                                <FiSave size={14} />
                                                <span>{saving ? 'Saving...' : 'Save Draft'}</span>
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            className="lre-btn lre-btn-secondary"
                                            onClick={onClose}
                                            disabled={saving}
                                        >
                                            Cancel
                                        </button>
                                        {!isAlreadyPushedFromEntry && (
                                            <button
                                                type="button"
                                                className="lre-btn lre-btn-primary"
                                                onClick={handleSubmitForReview}
                                                disabled={saving || loading || !result || parameters.length === 0}
                                            >
                                                <FiSend size={14} />
                                                <span>{saving ? 'Pushing...' : 'Save & Push to Pathologist Queue'}</span>
                                            </button>
                                        )}
                                    </>
                                ) : (
                                    /* Pathologist Clinical Review Footer (Screenshots 7-8) */
                                    <>
                                        <button
                                            type="button"
                                            className="lre-btn lre-btn-secondary"
                                            onClick={onClose}
                                            disabled={saving}
                                        >
                                            Cancel
                                        </button>
                                        <button
                                            type="button"
                                            className="lre-btn lre-btn-secondary"
                                            onClick={onClose}
                                            disabled={saving}
                                        >
                                            Close
                                        </button>

                                        {isEligibleForSignOff && (
                                            <>
                                                {isEditingInReview && result?._id && (
                                                    <button
                                                        type="button"
                                                        className="lre-btn lre-btn-secondary"
                                                        onClick={handleSaveDraft}
                                                        disabled={saving || !canVerifyPermission}
                                                    >
                                                        <FiSave size={14} />
                                                        <span>Save Edits</span>
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    className="lre-btn lre-btn-danger"
                                                    onClick={() => {
                                                        setPromptAction('reject');
                                                        setPromptReason('');
                                                        setPromptNotes('');
                                                    }}
                                                    disabled={saving || !canVerifyPermission}
                                                >
                                                    <FiAlertTriangle size={14} />
                                                    <span>Reject Report</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className="lre-btn lre-btn-crimson"
                                                    onClick={handleOpenConfirmApproval}
                                                    disabled={saving || isSelfEntered || !canVerifyPermission || !allAnalytesComplete}
                                                    title={
                                                        isSelfEntered
                                                            ? 'Self-approval blocked: submitting technician cannot sign off'
                                                            : 'Review findings & proceed to 2-step Pathologist Sign-Off'
                                                    }
                                                >
                                                    <FiShield size={14} />
                                                    <span>Approve &amp; Sign Report</span>
                                                </button>
                                            </>
                                        )}

                                        {isReportApproved && effectiveReportId && (
                                            <button
                                                type="button"
                                                className="lre-btn lre-btn-emerald"
                                                onClick={handleReleaseFromModal}
                                                disabled={saving || !canVerifyPermission}
                                            >
                                                <FiCheckCircle size={14} />
                                                <span>{saving ? 'Releasing...' : 'Release Final Report'}</span>
                                            </button>
                                        )}

                                        {(isReportApproved || isReportReleased || isVerified) && (
                                            <>
                                                <button
                                                    type="button"
                                                    className="lre-btn lre-btn-secondary"
                                                    onClick={handlePrintPdf}
                                                    disabled={pdfBusy}
                                                >
                                                    <FiPrinter size={14} />
                                                    <span>Print</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className="lre-btn lre-btn-primary"
                                                    onClick={handleDownloadPdf}
                                                    disabled={pdfBusy}
                                                >
                                                    <FiDownload size={14} />
                                                    <span>Download PDF</span>
                                                </button>
                                            </>
                                        )}

                                        {isVerified && result?._id && !isEditingInReview && canVerifyPermission && (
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
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default LabResultModal;
