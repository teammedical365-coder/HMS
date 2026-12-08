import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { abdmPhase3API } from '../../utils/abdmApi';
import toast from 'react-hot-toast';
import {
    FiShield,
    FiRefreshCw,
    FiCheckCircle,
    FiXCircle,
    FiAlertTriangle,
    FiDownload,
    FiUserPlus,
    FiExternalLink,
    FiSearch,
} from 'react-icons/fi';
import './AbdmSection.css';

const QUEUE_FILTERS = [
    { key: 'ALL', label: 'All' },
    { key: 'MANUAL_REVIEW', label: 'Manual Review' },
    { key: 'PENDING', label: 'Pending' },
    { key: 'PROCESSED', label: 'Processed' },
    { key: 'EXPIRED', label: 'Expired' },
    { key: 'FAILED', label: 'Failed' },
];

const IDENTITY_BADGE_STYLES = {
    MATCHED: { bg: '#ecfdf5', color: '#059669', border: '#a7f3d0' },
    MISMATCH: { bg: '#fef2f2', color: '#dc2626', border: '#fecaca' },
    MANUAL_REVIEW: { bg: '#fffbeb', color: '#d97706', border: '#fde68a' },
    PENDING_VERIFICATION: { bg: '#f1f5f9', color: '#475569', border: '#cbd5e1' },
};

const ScanShareDashboard = ({ onBack = null, title = 'ABDM Scan & Share Counter & Identity Review' }) => {
    const navigate = useNavigate();
    const [activeSection, setActiveSection] = useState('queue'); // 'queue' | 'reviews' | 'audit'
    const [counterId, setCounterId] = useState('OPD-COUNTER-1');
    const [statusData, setStatusData] = useState(null);
    const [queueItems, setQueueItems] = useState([]);
    const [queueFilter, setQueueFilter] = useState('ALL');
    const [reviews, setReviews] = useState([]);
    const [auditData, setAuditData] = useState(null);
    const [loading, setLoading] = useState(false);
    const [autoRefresh, setAutoRefresh] = useState(true);
    const [reviewNotes, setReviewNotes] = useState({});

    const loadQueueAndStatus = async (cId = counterId, filter = queueFilter) => {
        setLoading(true);
        try {
            const [sRes, qRes] = await Promise.all([
                abdmPhase3API.getScanShareStatus(cId),
                abdmPhase3API.getScanShareQueue(filter),
            ]);
            if (sRes?.success) setStatusData(sRes);
            if (qRes?.success) setQueueItems(qRes.queue || []);
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to load Scan & Share counter');
        } finally {
            setLoading(false);
        }
    };

    const loadReviews = async () => {
        setLoading(true);
        try {
            const res = await abdmPhase3API.listReviews('ALL');
            if (res?.success) setReviews(res.reviews || []);
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to load identity reviews');
        } finally {
            setLoading(false);
        }
    };

    const runMappingAudit = async () => {
        setLoading(true);
        try {
            const res = await abdmPhase3API.auditMappings();
            if (res?.success) {
                setAuditData(res);
                toast.success(`Audit complete — ${res.summary?.totalScanned || 0} mapped records scanned (read-only)`);
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to audit existing ABHA mappings');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        let active = true;
        Promise.all([
            abdmPhase3API.getScanShareStatus(counterId),
            abdmPhase3API.getScanShareQueue(queueFilter),
        ])
            .then(([sRes, qRes]) => {
                if (!active) return;
                if (sRes?.success) setStatusData(sRes);
                if (qRes?.success) setQueueItems(qRes.queue || []);
            })
            .catch(() => {});
        return () => { active = false; };
    }, [counterId, queueFilter]);

    useEffect(() => {
        if (!autoRefresh || activeSection !== 'queue') return undefined;
        const id = setInterval(() => {
            Promise.all([
                abdmPhase3API.getScanShareStatus(counterId),
                abdmPhase3API.getScanShareQueue(queueFilter),
            ])
                .then(([sRes, qRes]) => {
                    if (sRes?.success) setStatusData(sRes);
                    if (qRes?.success) setQueueItems(qRes.queue || []);
                })
                .catch(() => {});
        }, 15000);
        return () => clearInterval(id);
    }, [autoRefresh, activeSection, counterId, queueFilter]);

    const handleAcceptQueueItem = async (itemId, actionMode) => {
        const reason = String(reviewNotes[itemId] || '').trim();
        try {
            const res = await abdmPhase3API.acceptScanShareItem(itemId, { actionMode, reason });
            if (res?.success) {
                toast.success(res.message || 'Processed successfully');
                loadQueueAndStatus();
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Action failed');
        }
    };

    const handleRejectQueueItem = async (itemId) => {
        const reason = String(reviewNotes[itemId] || '').trim() || 'Rejected by counter staff';
        try {
            const res = await abdmPhase3API.rejectScanShareItem(itemId, { reason });
            if (res?.success) {
                toast.success('Request rejected');
                loadQueueAndStatus();
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Reject failed');
        }
    };

    const handleRetryQueueItem = async (itemId) => {
        try {
            const res = await abdmPhase3API.retryScanShareItem(itemId);
            if (res?.success) {
                toast.success(res.message || 'Retried');
                loadQueueAndStatus();
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Retry failed');
        }
    };

    const handleResolveReview = async (reviewId, decision) => {
        const reason = String(reviewNotes[reviewId] || '').trim();
        if (reason.length < 5) {
            toast.error('Please enter a documented review reason (min 5 characters)');
            return;
        }
        try {
            const res = await abdmPhase3API.resolveReview(reviewId, { decision, reason });
            if (res?.success) {
                toast.success(res.message || `Review ${decision.toLowerCase()}`);
                loadReviews();
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to resolve review');
        }
    };

    const renderIdentityBadge = (status) => {
        const st = IDENTITY_BADGE_STYLES[status] || IDENTITY_BADGE_STYLES.PENDING_VERIFICATION;
        return (
            <span
                style={{
                    display: 'inline-block',
                    padding: '2px 8px',
                    borderRadius: '12px',
                    fontSize: '11px',
                    fontWeight: 700,
                    background: st.bg,
                    color: st.color,
                    border: `1px solid ${st.border}`,
                }}
            >
                {status || 'PENDING_VERIFICATION'}
            </span>
        );
    };

    return (
        <div className="abdm-section-card" style={{ maxWidth: '1240px', margin: '0 auto 24px auto' }}>
            <div className="abdm-section-header" style={{ flexWrap: 'wrap', gap: '12px' }}>
                <div className="abdm-title-wrapper">
                    <span className="abdm-gov-logo"><FiShield /></span>
                    <div>
                        <h3 className="abdm-heading" style={{ fontSize: '17px' }}>{title}</h3>
                        <p className="abdm-subheading">
                            HIP ID: <strong>{statusData?.hipId || 'Not Registered'}</strong> · Facility: {statusData?.facilityName || '—'} ({statusData?.clinicType || 'hospital'})
                        </p>
                    </div>
                </div>

                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {onBack && (
                        <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={onBack}>
                            ← Back
                        </button>
                    )}
                    <button
                        type="button"
                        className={`abdm-mode-tab ${activeSection === 'queue' ? 'active' : ''}`}
                        onClick={() => setActiveSection('queue')}
                    >
                        Scan & Share Queue ({(statusData?.counts?.pending || 0) + (statusData?.counts?.manualReview || 0)})
                    </button>
                    <button
                        type="button"
                        className={`abdm-mode-tab ${activeSection === 'reviews' ? 'active' : ''}`}
                        onClick={() => { setActiveSection('reviews'); loadReviews(); }}
                    >
                        Manual Identity Reviews
                    </button>
                    <button
                        type="button"
                        className={`abdm-mode-tab ${activeSection === 'audit' ? 'active' : ''}`}
                        onClick={() => { setActiveSection('audit'); if (!auditData) runMappingAudit(); }}
                    >
                        Mapping Safety Audit
                    </button>
                </div>
            </div>

            {/* ── SECTION 1: SCAN & SHARE COUNTER QUEUE ── */}
            {activeSection === 'queue' && (
                <div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '16px', marginBottom: '18px' }}>
                        {/* Counter QR & Controls */}
                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '14px', display: 'flex', gap: '14px', alignItems: 'center' }}>
                            {statusData?.qrDataUrl ? (
                                <img src={statusData.qrDataUrl} alt="Counter QR" style={{ width: '96px', height: '96px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#fff' }} />
                            ) : (
                                <div style={{ width: '96px', height: '96px', borderRadius: '8px', border: '1px dashed #cbd5e1', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', color: '#64748b', textAlign: 'center', padding: '6px' }}>
                                    HIP Not Registered
                                </div>
                            )}
                            <div style={{ flex: 1 }}>
                                <label className="abdm-input-label">Counter Context ID</label>
                                <input
                                    type="text"
                                    className="abdm-input"
                                    style={{ padding: '6px 10px', fontSize: '12.5px', marginBottom: '8px' }}
                                    value={counterId}
                                    onChange={(e) => setCounterId(e.target.value)}
                                />
                                {statusData?.qrDataUrl && (
                                    <a
                                        href={statusData.qrDataUrl}
                                        download={`scan-share-qr-${counterId}.png`}
                                        className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                        style={{ textDecoration: 'none' }}
                                    >
                                        <FiDownload /> Download Counter QR
                                    </a>
                                )}
                            </div>
                        </div>

                        {/* Status Metrics */}
                        <div className="abdm-verified-grid" style={{ margin: 0 }}>
                            <div className="abdm-field-box">
                                <span className="abdm-field-label">Manual Review / Pending</span>
                                <span className="abdm-field-val" style={{ color: '#d97706' }}>
                                    {(statusData?.counts?.manualReview || 0) + (statusData?.counts?.pending || 0)}
                                </span>
                            </div>
                            <div className="abdm-field-box">
                                <span className="abdm-field-label">Processed Tokens</span>
                                <span className="abdm-field-val" style={{ color: '#059669' }}>{statusData?.counts?.processed || 0}</span>
                            </div>
                            <div className="abdm-field-box">
                                <span className="abdm-field-label">Expired / Failed</span>
                                <span className="abdm-field-val" style={{ color: '#dc2626' }}>
                                    {(statusData?.counts?.expired || 0) + (statusData?.counts?.failed || 0)}
                                </span>
                            </div>
                        </div>
                    </div>

                    {/* Queue Filter & Refresh Toolbar */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            {QUEUE_FILTERS.map((f) => (
                                <button
                                    key={f.key}
                                    type="button"
                                    className={`abdm-mode-tab ${queueFilter === f.key ? 'active' : ''}`}
                                    onClick={() => setQueueFilter(f.key)}
                                >
                                    {f.label}
                                </button>
                            ))}
                        </div>
                        <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                            <label style={{ fontSize: '12px', color: '#475569', display: 'flex', alignItems: 'center', gap: '5px' }}>
                                <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
                                Auto-refresh (15s)
                            </label>
                            <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => loadQueueAndStatus()} disabled={loading}>
                                <FiRefreshCw /> Refresh
                            </button>
                        </div>
                    </div>

                    {queueItems.length === 0 ? (
                        <div className="abdm-alert-box abdm-alert-info">
                            No Scan & Share requests found in this view. Patients scanning the facility counter QR in ABHA PHR App appear here automatically.
                        </div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            {queueItems.map((item) => (
                                <div key={item._id} style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '14px', background: '#fff' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                                        <div>
                                            <div style={{ fontWeight: 700, fontSize: '15px', color: '#0f172a' }}>
                                                {item.sharedProfile?.name || 'ABHA Holder'}{' '}
                                                {item.tokenNumber && (
                                                    <span style={{ background: '#dbeafe', color: '#1d4ed8', padding: '2px 8px', borderRadius: '6px', fontSize: '12px', marginLeft: '6px' }}>
                                                        Token #{item.tokenNumber}
                                                    </span>
                                                )}
                                            </div>
                                            <div style={{ fontSize: '12.5px', color: '#475569', marginTop: '4px' }}>
                                                ABHA: {item.sharedProfile?.maskedAbhaNumber || '—'} · {item.sharedProfile?.maskedAbhaAddress || '—'} ·{' '}
                                                {item.sharedProfile?.gender || '—'} · YOB: {item.sharedProfile?.yearOfBirth || '—'} · Phone: {item.sharedProfile?.maskedPhone || '—'}
                                            </div>
                                            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '3px' }}>
                                                Counter: <strong>{item.context}</strong> · MRN: <strong>{item.patientMrn || 'Pending'}</strong> ·{' '}
                                                Expires: {item.expiresAt ? new Date(item.expiresAt).toLocaleTimeString('en-IN') : '—'}
                                            </div>
                                        </div>
                                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px' }}>
                                            {renderIdentityBadge(item.identityStatus)}
                                            <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#334155' }}>Queue: {item.status}</span>
                                        </div>
                                    </div>

                                    {item.identityReasons?.length > 0 && (
                                        <div className="abdm-alert-box abdm-alert-warning" style={{ marginTop: '10px', marginBottom: '8px', padding: '8px 12px', fontSize: '12px' }}>
                                            <FiAlertTriangle style={{ marginRight: '6px' }} />
                                            {item.identityReasons.join(' | ')}
                                            {item.candidatePatientId && (
                                                <div style={{ marginTop: '4px', color: '#0f172a' }}>
                                                    Candidate Local Record: <strong>{item.candidatePatientId.name}</strong> (MRN: {item.candidatePatientId.patientUid || item.candidatePatientId.patientId || item.candidatePatientId.mrn})
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px', alignItems: 'center' }}>
                                        {['PENDING', 'MANUAL_REVIEW'].includes(item.status) && (
                                            <>
                                                <input
                                                    type="text"
                                                    className="abdm-input"
                                                    style={{ maxWidth: '280px', padding: '6px 10px', fontSize: '12px' }}
                                                    placeholder="Verification note / reason..."
                                                    value={reviewNotes[item._id] || ''}
                                                    onChange={(e) => setReviewNotes((prev) => ({ ...prev, [item._id]: e.target.value }))}
                                                />
                                                {item.candidatePatientId && (
                                                    <button
                                                        type="button"
                                                        className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                        onClick={() => handleAcceptQueueItem(item._id, 'LINK_CANDIDATE')}
                                                    >
                                                        <FiCheckCircle /> Link Candidate & Issue Token
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-secondary abdm-btn-sm"
                                                    onClick={() => handleAcceptQueueItem(item._id, 'REGISTER_NEW')}
                                                >
                                                    <FiUserPlus /> Register New Patient & Token
                                                </button>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-danger-outline abdm-btn-sm"
                                                    onClick={() => handleRejectQueueItem(item._id)}
                                                >
                                                    <FiXCircle /> Reject
                                                </button>
                                            </>
                                        )}

                                        {item.status === 'FAILED' && (
                                            <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleRetryQueueItem(item._id)}>
                                                <FiRefreshCw /> Retry
                                            </button>
                                        )}

                                        {item.patientId && (
                                            <button
                                                type="button"
                                                className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                onClick={() => navigate(`/patient/${item.patientId}`, { state: { isClinicPatient: item.clinicType === 'clinic' } })}
                                            >
                                                <FiExternalLink /> Open Patient Profile
                                            </button>
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* ── SECTION 2: MANUAL IDENTITY REVIEWS ── */}
            {activeSection === 'reviews' && (
                <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                        <p className="abdm-subheading" style={{ margin: 0 }}>
                            Authorized review workflow for identity mismatches and pending demographic verifications.
                        </p>
                        <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={loadReviews} disabled={loading}>
                            <FiRefreshCw /> Refresh Reviews
                        </button>
                    </div>
                    {reviews.length === 0 ? (
                        <div className="abdm-alert-box abdm-alert-info">No manual identity reviews recorded yet.</div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            {reviews.map((rev) => (
                                <div key={rev._id} style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '14px', background: '#fff' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                                        <div>
                                            <strong>Decision: {rev.decision}</strong> · Flow: {rev.flow} · Masked ABHA: {rev.maskedAbhaNumber || rev.maskedAbhaAddress || '—'}
                                        </div>
                                        <span className="abdm-badge abdm-badge-unlinked">{rev.reviewStatus}</span>
                                    </div>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px', marginTop: '8px', background: '#f8fafc', padding: '10px', borderRadius: '8px', fontSize: '12.5px' }}>
                                        <div>
                                            <strong>Medical365 Patient:</strong><br />
                                            Name: {rev.patientSnapshot?.name || '—'}<br />
                                            Gender: {rev.patientSnapshot?.gender || '—'} · DOB/YOB: {rev.patientSnapshot?.dob || rev.patientSnapshot?.yearOfBirth || '—'}
                                        </div>
                                        <div>
                                            <strong>ABDM Verified Profile:</strong><br />
                                            Name: {rev.abdmSnapshot?.name || '—'}<br />
                                            Gender: {rev.abdmSnapshot?.gender || '—'} · DOB/YOB: {rev.abdmSnapshot?.dob || rev.abdmSnapshot?.yearOfBirth || '—'}
                                        </div>
                                    </div>
                                    {rev.reasons?.length > 0 && (
                                        <div style={{ fontSize: '12px', color: '#b45309', marginTop: '6px' }}>{rev.reasons.join('; ')}</div>
                                    )}

                                    {rev.reviewStatus === 'PENDING_REVIEW' ? (
                                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
                                            <input
                                                type="text"
                                                className="abdm-input"
                                                style={{ maxWidth: '300px', padding: '6px 10px', fontSize: '12px' }}
                                                placeholder="Enter documented audit reason (min 5 chars)..."
                                                value={reviewNotes[rev._id] || ''}
                                                onChange={(e) => setReviewNotes((prev) => ({ ...prev, [rev._id]: e.target.value }))}
                                            />
                                            <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={() => handleResolveReview(rev._id, 'APPROVED')}>
                                                Approve Link
                                            </button>
                                            <button type="button" className="abdm-btn abdm-btn-danger-outline abdm-btn-sm" onClick={() => handleResolveReview(rev._id, 'REJECTED')}>
                                                Reject Link
                                            </button>
                                        </div>
                                    ) : (
                                        <div style={{ fontSize: '12px', color: '#475569', marginTop: '6px' }}>
                                            Reviewed on {rev.reviewedAt ? new Date(rev.reviewedAt).toLocaleString('en-IN') : '—'} · Reason: {rev.reviewReason || '—'}
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* ── SECTION 3: READ-ONLY MAPPING AUDIT ── */}
            {activeSection === 'audit' && (
                <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                        <p className="abdm-subheading" style={{ margin: 0 }}>
                            Safe read-only scan of existing patient ABHA mappings in this facility (never auto-unlinks or deletes data).
                        </p>
                        <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={runMappingAudit} disabled={loading}>
                            <FiSearch /> {loading ? 'Auditing...' : 'Run Mapping Audit'}
                        </button>
                    </div>
                    {auditData?.summary && (
                        <>
                            <div className="abdm-verified-grid" style={{ marginBottom: '14px' }}>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">Total Scanned</span>
                                    <span className="abdm-field-val">{auditData.summary.totalScanned}</span>
                                </div>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">Matched / Safe</span>
                                    <span className="abdm-field-val" style={{ color: '#059669' }}>{auditData.summary.matched}</span>
                                </div>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">Mismatched / Review</span>
                                    <span className="abdm-field-val" style={{ color: '#dc2626' }}>
                                        {(auditData.summary.mismatched || 0) + (auditData.summary.manualReview || 0) + (auditData.summary.pendingVerification || 0)}
                                    </span>
                                </div>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">Duplicate / Cross-Tenant</span>
                                    <span className="abdm-field-val" style={{ color: '#d97706' }}>
                                        {(auditData.summary.duplicateInTenant || 0) + (auditData.summary.crossTenantCollisions || 0)}
                                    </span>
                                </div>
                            </div>

                            {auditData.findings?.length === 0 ? (
                                <div className="abdm-alert-box abdm-alert-info">All scanned patient ABHA mappings passed identity & uniqueness checks.</div>
                            ) : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                    {auditData.findings.map((f, idx) => (
                                        <div key={`${f.patientId}-${idx}`} style={{ border: '1px solid #fde68a', background: '#fffbeb', borderRadius: '8px', padding: '12px' }}>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                                                <div>
                                                    <strong>{f.patientName}</strong> ({f.mrn} · {f.patientModel}) — Linked ABHA Holder: <strong>{f.abdmHolderName || 'Missing'}</strong>
                                                </div>
                                                {renderIdentityBadge(f.identityStatus)}
                                            </div>
                                            <div style={{ fontSize: '12px', color: '#475569', marginTop: '4px' }}>
                                                ABHA: {f.maskedAbhaNumber || '—'} · {f.maskedAbhaAddress || '—'}
                                                {f.flags?.length > 0 && ` · Flags: ${f.flags.join(', ')}`}
                                            </div>
                                            {f.reasons?.length > 0 && (
                                                <div style={{ fontSize: '12px', color: '#b45309', marginTop: '4px' }}>{f.reasons.join('; ')}</div>
                                            )}
                                            <div style={{ marginTop: '8px' }}>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                    onClick={() => navigate(`/patient/${f.patientId}`, { state: { isClinicPatient: f.patientModel === 'ClinicPatient' } })}
                                                >
                                                    <FiExternalLink /> Review Patient Profile
                                                </button>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}
        </div>
    );
};

export default ScanShareDashboard;
