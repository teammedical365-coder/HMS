import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { labAPI } from '../../utils/api';
import { downloadPdfBlob, extractBlobErrorMessage, printPdfBlob } from '../../utils/labPdfActions';
import { useBranding } from '../../context/BrandingContext';
import LabLayout from '../../components/lab/LabLayout';
import LabResultModal from './LabResultModal';
import {
    FiCheckCircle, FiAlertOctagon, FiRefreshCw, FiAlertTriangle,
    FiArrowRight, FiEye, FiDownload, FiPrinter, FiFileText,
    FiActivity, FiSearch, FiShield, FiX
} from 'react-icons/fi';
import toast from 'react-hot-toast';
import './LabResultEntry.css';

const getWorkflowBadge = (status) => {
    const s = String(status || '').toUpperCase();
    if (s === 'APPROVED') return { label: 'Approved', cls: 'pth-wf-approved' };
    if (s === 'RELEASED') return { label: 'Released', cls: 'pth-wf-released' };
    if (s === 'REJECTED') return { label: 'Rejected', cls: 'pth-wf-rejected' };
    return { label: 'Ready For Review', cls: 'pth-wf-review' };
};

const getClinicalStateBadge = (row) => {
    if (row.hasCriticalParameters || row.clinicalResultState === 'CRITICAL PANIC') {
        return { label: 'CRITICAL PANIC', cls: 'pth-state-critical' };
    }
    if (row.hasAbnormalParameters || row.clinicalResultState === 'OUT OF RANGE') {
        return { label: 'OUT OF RANGE', cls: 'pth-state-abnormal' };
    }
    return { label: 'NORMAL LIMITS', cls: 'pth-state-normal' };
};

const LabVerificationDashboard = () => {
    const navigate = useNavigate();
    const { hospitalName: brandingHospitalName } = useBranding();

    const [kpis, setKpis] = useState({
        pendingReview: 0,
        awaitingRelease: 0,
        rejected: 0,
        released: 0,
        actionable: 0,
        total: 0,
        avgReviewTatDisplay: 'N/A'
    });
    const [allReports, setAllReports] = useState([]);
    const [criticalAlerts, setCriticalAlerts] = useState([]);

    const [activeTab, setActiveTab] = useState('actionable'); // 'actionable' | 'pending' | 'approved' | 'rejected' | 'released' | 'all'
    const [searchTerm, setSearchTerm] = useState('');
    const [releasingId, setReleasingId] = useState(null);
    const [downloadingId, setDownloadingId] = useState(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState(null);
    const [reviewTarget, setReviewTarget] = useState(null);

    const loadWorkstationData = useCallback(async (isManual = false) => {
        if (isManual) setRefreshing(true);
        else setLoading(true);
        setError(null);

        try {
            const [wsRes, alertsRes] = await Promise.all([
                labAPI.results.getWorkstationQueue({ tab: 'all' }),
                labAPI.results.getCriticalAlerts({ alertStatus: 'PENDING' }).catch(() => ({ alerts: [] }))
            ]);

            if (wsRes?.success) {
                setKpis(wsRes.kpis || {
                    pendingReview: 0,
                    awaitingRelease: 0,
                    rejected: 0,
                    released: 0,
                    actionable: 0,
                    total: 0,
                    avgReviewTatDisplay: 'N/A'
                });
                setAllReports(wsRes.reports || []);
            }
            if (alertsRes?.success) {
                setCriticalAlerts(alertsRes.alerts || []);
            }
        } catch (err) {
            console.error('Failed to load Pathologist Workstation:', err);
            setError(err?.response?.data?.message || err?.message || 'Unable to load Consultant Pathologist Workstation.');
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, []);

    useEffect(() => {
        loadWorkstationData(false);
    }, [loadWorkstationData]);

    const displayedReports = useMemo(() => {
        let rows = allReports;
        if (activeTab === 'actionable') {
            rows = rows.filter((r) => ['GENERATED', 'UNDER_REVIEW', 'APPROVED'].includes(r.reportStatus));
        } else if (activeTab === 'pending') {
            rows = rows.filter((r) => ['GENERATED', 'UNDER_REVIEW'].includes(r.reportStatus));
        } else if (activeTab === 'approved') {
            rows = rows.filter((r) => r.reportStatus === 'APPROVED');
        } else if (activeTab === 'rejected') {
            rows = rows.filter((r) => r.reportStatus === 'REJECTED');
        } else if (activeTab === 'released') {
            rows = rows.filter((r) => r.reportStatus === 'RELEASED');
        }

        const q = searchTerm.trim().toLowerCase();
        if (q) {
            rows = rows.filter((r) => (
                String(r.orderNumber || '').toLowerCase().includes(q)
                || String(r.reportNumber || '').toLowerCase().includes(q)
                || String(r.patientSnapshot?.name || '').toLowerCase().includes(q)
                || String(r.patientSnapshot?.mrn || '').toLowerCase().includes(q)
                || String(r.diagnosticPanel || '').toLowerCase().includes(q)
            ));
        }
        return rows;
    }, [allReports, activeTab, searchTerm]);

    const handleReleaseReport = async (row) => {
        if (!row?.reportId) {
            toast.error('Please review and approve this result before releasing.');
            return;
        }
        setReleasingId(row.reportId);
        try {
            const res = await labAPI.reports.releaseReport(row.reportId);
            if (res?.success) {
                toast.success(`Diagnostic report ${row.reportNumber || ''} officially released!`);
                await loadWorkstationData(true);
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || err?.message || 'Failed to release report');
        } finally {
            setReleasingId(null);
        }
    };

    const handleDownloadPdf = async (row) => {
        const key = row.reportId || row.primaryResultId;
        if (!key) return;
        setDownloadingId(key);
        try {
            const blob = row.reportId
                ? await labAPI.reports.getReportPdfBlob(row.reportId, 'attachment')
                : await labAPI.results.getResultPdfBlob(row.primaryResultId, 'attachment');
            downloadPdfBlob(blob, `${row.reportNumber || row.orderNumber || 'Diagnostic_Report'}.pdf`);
            toast.success('Final diagnostic PDF downloaded');
        } catch (err) {
            toast.error(await extractBlobErrorMessage(err, 'Failed to download PDF'));
        } finally {
            setDownloadingId(null);
        }
    };

    const handlePrintPdf = async (row) => {
        const key = row.reportId || row.primaryResultId;
        if (!key) return;
        setDownloadingId(key);
        try {
            const blob = row.reportId
                ? await labAPI.reports.getReportPdfBlob(row.reportId, 'inline')
                : await labAPI.results.getResultPdfBlob(row.primaryResultId, 'inline');
            printPdfBlob(blob);
        } catch (err) {
            toast.error(await extractBlobErrorMessage(err, 'Failed to open printable PDF'));
        } finally {
            setDownloadingId(null);
        }
    };

    const hospitalLabel = brandingHospitalName || 'Laboratory';

    const heroTiles = [
        { key: 'pending', label: 'Pending Review', val: loading ? '—' : kpis.pendingReview },
        { key: 'approved', label: 'Awaiting Release', val: loading ? '—' : kpis.awaitingRelease },
        { key: 'rejected', label: 'Rejected', val: loading ? '—' : kpis.rejected },
        { key: 'released', label: 'Released', val: loading ? '—' : kpis.released },
        { key: 'all', label: 'Avg Review TAT', val: loading ? '—' : (kpis.avgReviewTatDisplay || 'N/A') }
    ];

    const tabLabel = activeTab === 'actionable'
        ? 'actionable reports'
        : activeTab === 'pending'
            ? 'pending sign-off reports'
            : activeTab === 'approved'
                ? 'awaiting release reports'
                : activeTab === 'rejected'
                    ? 'rejected reports'
                    : activeTab === 'released'
                        ? 'released reports'
                        : 'total reports';

    return (
        <LabLayout>
            <div className="lre-page">
                {/* Crimson Hero Card: Consultant Pathologist Diagnostic Workstation (Screenshots 5 & 6) */}
                <section className="pth-hero-crimson" aria-label="Consultant Pathologist Diagnostic Workstation">
                    <div className="pth-hero-top">
                        <div>
                            <h1 className="pth-hero-title">
                                <FiActivity size={21} />
                                <span>Consultant Pathologist Diagnostic Workstation</span>
                            </h1>
                            <p className="pth-hero-sub">
                                Physician verification queue for specimen findings, abnormal panic values, and diagnostic report sign-off ({hospitalLabel}).
                            </p>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <button
                                type="button"
                                className="lre-btn lre-btn-sm"
                                onClick={() => loadWorkstationData(true)}
                                disabled={loading || refreshing}
                                style={{
                                    background: 'rgba(255,255,255,0.16)',
                                    border: '1px solid rgba(255,255,255,0.28)',
                                    color: '#ffffff'
                                }}
                            >
                                <FiRefreshCw size={13} className={(loading || refreshing) ? 'lre-spin' : ''} />
                                <span>{refreshing ? 'Refreshing...' : 'Refresh Queue'}</span>
                            </button>
                        </div>
                    </div>

                    <div className="pth-hero-kpis">
                        {heroTiles.map((tile) => (
                            <div
                                key={tile.label}
                                className="pth-hero-kpi-tile"
                                onClick={() => setActiveTab(tile.key)}
                                role="button"
                                tabIndex={0}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') setActiveTab(tile.key);
                                }}
                                title={`Filter queue by ${tile.label}`}
                            >
                                <span className="pth-hero-kpi-val">{tile.val}</span>
                                <span className="pth-hero-kpi-lbl">{tile.label}</span>
                            </div>
                        ))}
                    </div>
                </section>

                {error && (
                    <div className="lrm-alert-strip lrm-alert-critical" role="alert">
                        <FiAlertTriangle size={17} />
                        <span>{error}</span>
                    </div>
                )}

                {/* Pending Critical Alerts Strip (when panic values await acknowledgement) */}
                {criticalAlerts.length > 0 && (
                    <section className="lre-critical-banner" role="region" aria-label="Unacknowledged Critical Alerts">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <FiAlertOctagon size={22} style={{ color: '#e11d48', flexShrink: 0 }} />
                            <div>
                                <div style={{ fontWeight: 800, color: '#881337', fontSize: '14px' }}>
                                    {criticalAlerts.length} Unacknowledged Critical Value Alert{criticalAlerts.length > 1 ? 's' : ''}
                                </div>
                                <div style={{ fontSize: '12.5px', color: '#9f1239', marginTop: '2px' }}>
                                    {criticalAlerts[0].patientName} ({criticalAlerts[0].orderNumber}) &mdash;{' '}
                                    {criticalAlerts[0].parameterName}: <strong>{criticalAlerts[0].criticalValue} {criticalAlerts[0].criticalThreshold?.unit || ''}</strong>
                                </div>
                            </div>
                        </div>
                        <button
                            type="button"
                            className="lre-btn lre-btn-danger lre-btn-sm"
                            onClick={() => navigate('/lab/results/critical-alerts')}
                        >
                            <span>Open Critical Alerts</span>
                            <FiArrowRight size={13} />
                        </button>
                    </section>
                )}

                {/* Diagnostic Reports Verification Queue (Screenshots 5, 6, 10) */}
                <section className="lre-table-card">
                    <div className="lre-card-head" style={{ borderBottom: 'none', paddingBottom: '6px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                            <FiFileText size={17} style={{ color: '#b91c1c' }} />
                            <h2 className="lre-card-title" style={{ margin: 0 }}>
                                Diagnostic Reports Verification Queue
                            </h2>
                            <span style={{ fontSize: '12.5px', color: '#64748b', fontWeight: 600 }}>
                                ({kpis.actionable} actionable &bull; {kpis.total} total)
                            </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <div style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                border: '1px solid #cbd5e1',
                                borderRadius: '8px',
                                padding: '5px 10px',
                                background: '#ffffff',
                                minWidth: '210px'
                            }}>
                                <FiSearch size={13} style={{ color: '#94a3b8' }} />
                                <input
                                    type="text"
                                    value={searchTerm}
                                    onChange={(e) => setSearchTerm(e.target.value)}
                                    placeholder="Search order #, patient, MRN..."
                                    style={{ border: 'none', outline: 'none', fontSize: '12.5px', width: '100%', background: 'transparent' }}
                                />
                                {searchTerm && (
                                    <button
                                        type="button"
                                        onClick={() => setSearchTerm('')}
                                        style={{ border: 'none', background: 'transparent', color: '#94a3b8', cursor: 'pointer', display: 'inline-flex', padding: 0 }}
                                        aria-label="Clear search"
                                    >
                                        <FiX size={13} />
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* Filter Tabs Bar matching Screenshot 5 & 6 */}
                    <div className="pth-tabs-bar">
                        <button
                            type="button"
                            className={`pth-tab-pill ${activeTab === 'actionable' ? 'active' : ''}`}
                            onClick={() => setActiveTab('actionable')}
                        >
                            Actionable ({kpis.actionable})
                        </button>
                        <button
                            type="button"
                            className={`pth-tab-pill ${activeTab === 'pending' ? 'active' : ''}`}
                            onClick={() => setActiveTab('pending')}
                        >
                            Pending Sign-Off ({kpis.pendingReview})
                        </button>
                        <button
                            type="button"
                            className={`pth-tab-pill ${activeTab === 'approved' ? 'active' : ''}`}
                            onClick={() => setActiveTab('approved')}
                        >
                            Awaiting Release ({kpis.awaitingRelease})
                        </button>
                        {kpis.rejected > 0 && (
                            <button
                                type="button"
                                className={`pth-tab-pill ${activeTab === 'rejected' ? 'active' : ''}`}
                                onClick={() => setActiveTab('rejected')}
                            >
                                Rejected ({kpis.rejected})
                            </button>
                        )}
                        <button
                            type="button"
                            className={`pth-tab-pill ${activeTab === 'all' ? 'active' : ''}`}
                            onClick={() => setActiveTab('all')}
                        >
                            All ({kpis.total})
                        </button>

                        <button
                            type="button"
                            className="lre-btn lre-btn-secondary lre-btn-sm"
                            onClick={() => navigate('/lab/reports')}
                            style={{ marginLeft: 'auto' }}
                        >
                            <span>Open Diagnostic Reports Portal</span>
                            <FiArrowRight size={13} />
                        </button>
                    </div>

                    {loading ? (
                        <div className="lre-empty-box">
                            <FiRefreshCw className="lre-spin" size={26} style={{ color: '#b91c1c' }} />
                            <h4>Loading Verification Queue...</h4>
                            <p>Fetching technician-pushed panels, clinical findings, and approval states.</p>
                        </div>
                    ) : displayedReports.length === 0 ? (
                        <div className="lre-empty-box">
                            <FiCheckCircle size={36} style={{ color: '#16a34a' }} />
                            <h4>No Reports in Current View</h4>
                            <p>
                                {searchTerm
                                    ? 'No diagnostic reports matched your search filter.'
                                    : 'No laboratory requisitions currently match this workflow filter.'}
                            </p>
                        </div>
                    ) : (
                        <>
                            <div className="lre-table-scroll">
                                <table className="lre-table">
                                    <thead>
                                        <tr>
                                            <th>ORDER #</th>
                                            <th>PATIENT / MRN</th>
                                            <th>DIAGNOSTIC PANEL</th>
                                            <th style={{ minWidth: '210px' }}>CLINICAL RESULT STATE</th>
                                            <th>REPORT WORKFLOW STATUS</th>
                                            <th>PRIORITY</th>
                                            <th style={{ textAlign: 'right' }}>PHYSICIAN ACTION</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {displayedReports.map((row) => {
                                            const mrn = row.patientSnapshot?.mrn || row.patientSnapshot?.uhid || 'N/A';
                                            const stateBadge = getClinicalStateBadge(row);
                                            const wfBadge = getWorkflowBadge(row.reportStatus);
                                            const prioUpper = String(row.priority || 'Routine').toUpperCase();
                                            const isPendingReview = ['GENERATED', 'UNDER_REVIEW'].includes(row.reportStatus);
                                            const isApproved = row.reportStatus === 'APPROVED';
                                            const isReleased = row.reportStatus === 'RELEASED';
                                            const isReleasing = releasingId === row.reportId;
                                            const isPdfBusy = downloadingId === (row.reportId || row.primaryResultId);

                                            return (
                                                <tr
                                                    key={String(row._id)}
                                                    className={row.hasCriticalParameters ? 'lre-row-critical' : ''}
                                                >
                                                    <td>
                                                        <button
                                                            type="button"
                                                            onClick={() => setReviewTarget(row)}
                                                            style={{
                                                                border: 'none',
                                                                background: 'transparent',
                                                                padding: 0,
                                                                color: '#2563eb',
                                                                fontWeight: 700,
                                                                cursor: 'pointer',
                                                                textAlign: 'left'
                                                            }}
                                                        >
                                                            {row.orderNumber || 'N/A'}
                                                        </button>
                                                        {row.reportNumber && !String(row.reportNumber).startsWith('PENDING-') && (
                                                            <div className="lre-mono" style={{ fontSize: '10.8px', color: '#64748b', marginTop: '2px' }}>
                                                                {row.reportNumber}
                                                            </div>
                                                        )}
                                                    </td>

                                                    <td>
                                                        <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                                            {row.patientSnapshot?.name || 'Registered Patient'}
                                                        </div>
                                                        <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '2px' }}>
                                                            {mrn}
                                                        </div>
                                                    </td>

                                                    <td style={{ fontWeight: 700, color: '#1e293b' }}>
                                                        {row.diagnosticPanel}
                                                    </td>

                                                    <td>
                                                        <span className={`pth-state-pill ${stateBadge.cls}`}>
                                                            {stateBadge.label === 'NORMAL LIMITS' && <FiCheckCircle size={11} />}
                                                            {stateBadge.label === 'CRITICAL PANIC' && <FiAlertOctagon size={11} />}
                                                            {stateBadge.label}
                                                        </span>
                                                        <div style={{ fontSize: '12px', color: '#475569', marginTop: '4px', lineHeight: 1.35, maxWidth: '260px' }}>
                                                            {row.reportStatus === 'REJECTED' && row.rejectionReason
                                                                ? `Rejected: ${row.rejectionReason}`
                                                                : (row.benchSummary || row.clinicalFindings || 'Bench run completed')}
                                                        </div>
                                                    </td>

                                                    <td>
                                                        <span className={`pth-wf-pill ${wfBadge.cls}`}>
                                                            {wfBadge.label}
                                                        </span>
                                                    </td>

                                                    <td>
                                                        {prioUpper === 'STAT' ? (
                                                            <span className="lre-badge lre-badge-stat">STAT</span>
                                                        ) : prioUpper === 'URGENT' ? (
                                                            <span className="lre-badge lre-badge-urgent">URGENT</span>
                                                        ) : (
                                                            <span className="lre-badge lre-badge-routine">ROUTINE</span>
                                                        )}
                                                    </td>

                                                    <td style={{ textAlign: 'right' }}>
                                                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                                            {isPendingReview && (
                                                                <button
                                                                    type="button"
                                                                    className="lre-btn lre-btn-crimson lre-btn-sm"
                                                                    onClick={() => setReviewTarget(row)}
                                                                >
                                                                    <FiShield size={13} />
                                                                    <span>Review &amp; Sign-Off</span>
                                                                </button>
                                                            )}

                                                            {isApproved && (
                                                                <button
                                                                    type="button"
                                                                    className="lre-btn lre-btn-emerald lre-btn-sm"
                                                                    onClick={() => handleReleaseReport(row)}
                                                                    disabled={isReleasing}
                                                                >
                                                                    <FiCheckCircle size={13} />
                                                                    <span>{isReleasing ? 'Releasing...' : 'Release'}</span>
                                                                </button>
                                                            )}

                                                            {isReleased && (
                                                                <>
                                                                    <button
                                                                        type="button"
                                                                        className="lre-btn lre-btn-primary lre-btn-sm"
                                                                        onClick={() => handleDownloadPdf(row)}
                                                                        disabled={isPdfBusy}
                                                                    >
                                                                        <FiDownload size={13} />
                                                                        <span>{isPdfBusy ? '...' : 'Download PDF'}</span>
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        className="lre-btn lre-btn-secondary lre-btn-sm"
                                                                        onClick={() => handlePrintPdf(row)}
                                                                        disabled={isPdfBusy}
                                                                    >
                                                                        <FiPrinter size={13} />
                                                                        <span>Print</span>
                                                                    </button>
                                                                </>
                                                            )}

                                                            <button
                                                                type="button"
                                                                className="lre-btn lre-btn-secondary lre-btn-sm"
                                                                onClick={() => setReviewTarget(row)}
                                                            >
                                                                <FiEye size={13} />
                                                                <span>View</span>
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>

                            <div style={{ padding: '12px 20px', borderTop: '1px solid #e2e8f0', fontSize: '12.5px', color: '#64748b' }}>
                                Showing <strong>{displayedReports.length}</strong> of <strong>{allReports.length}</strong> {tabLabel}{' '}
                                <span style={{ color: '#94a3b8' }}>({kpis.total} total loaded)</span>
                            </div>
                        </>
                    )}
                </section>

                {/* Pathologist Clinical Review & 2-Step Approval Modal */}
                {reviewTarget && (
                    <LabResultModal
                        isOpen={true}
                        onClose={() => setReviewTarget(null)}
                        reportId={reviewTarget.reportId}
                        reportRow={reviewTarget}
                        resultId={reviewTarget.primaryResultId}
                        mode="verification"
                        onActionSuccess={() => loadWorkstationData(true)}
                    />
                )}
            </div>
        </LabLayout>
    );
};

export default LabVerificationDashboard;
