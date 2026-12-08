import React, { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import {
    FiSend,
    FiRefreshCw,
    FiRotateCw,
    FiChevronDown,
    FiChevronUp,
    FiSearch,
    FiClock,
} from 'react-icons/fi';
import {
    listHipDataTransfers,
    retryHipDataTransfer,
} from '../../../utils/abdmHipApi';
import './AbdmHip.css';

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

const renderTransferStatusPill = (status) => {
    switch (status) {
        case 'TRANSFERRED':
            return <span className="abdm-hip-pill abdm-hip-pill--green">Transferred</span>;
        case 'RECEIVED':
        case 'ACKNOWLEDGED':
        case 'PROCESSING':
            return (
                <span className="abdm-hip-pill abdm-hip-pill--amber">
                    <FiClock size={12} />
                    {status === 'PROCESSING' ? 'Processing' : status === 'ACKNOWLEDGED' ? 'Acknowledged' : 'Queued'}
                </span>
            );
        case 'PARTIAL':
            return <span className="abdm-hip-pill abdm-hip-pill--amber">Partial Transfer</span>;
        case 'FAILED':
            return <span className="abdm-hip-pill abdm-hip-pill--red">Failed</span>;
        case 'REJECTED':
            return <span className="abdm-hip-pill abdm-hip-pill--red">Rejected</span>;
        default:
            return <span className="abdm-hip-pill abdm-hip-pill--slate">{status || 'Unknown'}</span>;
    }
};

const formatSlaState = (job) => {
    if (job.status === 'TRANSFERRED') {
        return { text: 'Completed', pillClass: 'abdm-hip-pill--green', expired: false };
    }
    if (job.status === 'REJECTED') {
        return { text: 'Rejected', pillClass: 'abdm-hip-pill--red', expired: true };
    }
    if (!job.slaDeadlineAt) {
        return { text: '—', pillClass: 'abdm-hip-pill--slate', expired: false };
    }
    const remainingMs = new Date(job.slaDeadlineAt).getTime() - Date.now();
    if (remainingMs <= 0) {
        return { text: 'SLA Expired', pillClass: 'abdm-hip-pill--red', expired: true };
    }
    const mins = Math.ceil(remainingMs / 60000);
    return { text: `${mins}m left`, pillClass: 'abdm-hip-pill--amber', expired: false };
};

const HipDataTransferPanel = ({ className = '' }) => {
    const [jobs, setJobs] = useState([]);
    const [pagination, setPagination] = useState({ page: 1, limit: 15, total: 0 });
    const [statusFilter, setStatusFilter] = useState('');
    const [consentQuery, setConsentQuery] = useState('');
    const [appliedConsentId, setAppliedConsentId] = useState('');
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [retryingTxId, setRetryingTxId] = useState(null);
    const [expandedTxId, setExpandedTxId] = useState(null);

    const fetchTransfers = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const params = { page, limit: 15 };
            if (statusFilter) params.status = statusFilter;
            if (appliedConsentId) params.consentId = appliedConsentId;
            const res = await listHipDataTransfers(params);
            setJobs(Array.isArray(res?.data) ? res.data : []);
            setPagination(res?.pagination || { page, limit: 15, total: 0 });
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Unable to load HIP data transfers';
            setError(msg);
        } finally {
            setLoading(false);
        }
    }, [page, statusFilter, appliedConsentId]);

    useEffect(() => {
        fetchTransfers();
    }, [fetchTransfers]);

    const handleSearchSubmit = (e) => {
        e.preventDefault();
        setPage(1);
        setAppliedConsentId(consentQuery.trim());
    };

    const handleRetry = async (transactionId) => {
        setRetryingTxId(transactionId);
        try {
            const res = await retryHipDataTransfer(transactionId);
            if (res?.status === 'TRANSFERRED') {
                toast.success('Health information transfer completed cleanly');
            } else {
                toast.success(`Transfer retry finished with status: ${res?.status || 'UPDATED'}`);
            }
            await fetchTransfers();
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Failed to retry data transfer';
            toast.error(msg);
        } finally {
            setRetryingTxId(null);
        }
    };

    const totalPages = Math.max(1, Math.ceil((pagination.total || 0) / (pagination.limit || 15)));

    return (
        <div className={`abdm-hip-stack ${className}`}>
            {/* Filter Toolbar */}
            <div className="abdm-hip-toolbar">
                <form className="abdm-hip-toolbar-group" onSubmit={handleSearchSubmit}>
                    <select
                        aria-label="Filter data transfers by status"
                        className="abdm-hip-select"
                        value={statusFilter}
                        onChange={(e) => {
                            setStatusFilter(e.target.value);
                            setPage(1);
                        }}
                    >
                        <option value="">All Statuses</option>
                        <option value="TRANSFERRED">Transferred</option>
                        <option value="PARTIAL">Partial</option>
                        <option value="PROCESSING">Processing</option>
                        <option value="ACKNOWLEDGED">Acknowledged</option>
                        <option value="FAILED">Failed</option>
                        <option value="REJECTED">Rejected</option>
                    </select>

                    <input
                        type="text"
                        aria-label="Filter by Consent ID"
                        className="abdm-hip-input"
                        placeholder="Filter by Consent ID..."
                        value={consentQuery}
                        onChange={(e) => setConsentQuery(e.target.value)}
                    />
                    <button type="submit" className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm">
                        <FiSearch size={13} />
                        Filter
                    </button>
                </form>

                <button
                    type="button"
                    className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                    onClick={fetchTransfers}
                    disabled={loading}
                >
                    <FiRefreshCw size={13} />
                    Refresh
                </button>
            </div>

            {error && <div className="abdm-hip-error-box">{error}</div>}

            {loading && jobs.length === 0 ? (
                <div className="abdm-hip-empty">Loading HIP encrypted health information transfers...</div>
            ) : jobs.length === 0 ? (
                <div className="abdm-hip-empty">
                    <FiSend size={18} style={{ marginBottom: 6, display: 'inline-block' }} />
                    <div>No HIP health information transfer jobs recorded yet.</div>
                </div>
            ) : (
                <div className="abdm-hip-table-wrap">
                    <table className="abdm-hip-table">
                        <thead>
                            <tr>
                                <th>Transaction ID</th>
                                <th>Consent ID</th>
                                <th>Pages Pushed</th>
                                <th>20-Min SLA</th>
                                <th>Status</th>
                                <th style={{ textAlign: 'right' }}>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {jobs.map((job) => {
                                const rowKey = job._id || job.transactionId;
                                const isExpanded = expandedTxId === rowKey;
                                const sla = formatSlaState(job);
                                const canRetry =
                                    ['FAILED', 'PARTIAL', 'ACKNOWLEDGED', 'RECEIVED'].includes(job.status) &&
                                    !sla.expired;

                                return (
                                    <React.Fragment key={rowKey}>
                                        <tr>
                                            <td>
                                                <span className="abdm-hip-mono" title={job.transactionId}>
                                                    {String(job.transactionId || '').length > 20
                                                        ? `${job.transactionId.slice(0, 16)}…`
                                                        : job.transactionId}
                                                </span>
                                                <div className="abdm-hip-muted">{formatDateTime(job.createdAt)}</div>
                                            </td>
                                            <td>
                                                <span className="abdm-hip-mono" title={job.consentId}>
                                                    {String(job.consentId || '').length > 20
                                                        ? `${job.consentId.slice(0, 16)}…`
                                                        : job.consentId}
                                                </span>
                                            </td>
                                            <td>
                                                <strong>{job.pagesPushed ?? 0}</strong> / {job.pageCount ?? 0} pages
                                            </td>
                                            <td>
                                                <span className={`abdm-hip-pill ${sla.pillClass}`}>
                                                    {sla.text}
                                                </span>
                                            </td>
                                            <td>{renderTransferStatusPill(job.status)}</td>
                                            <td>
                                                <div className="abdm-hip-actions" style={{ justifyContent: 'flex-end' }}>
                                                    {canRetry && (
                                                        <button
                                                            type="button"
                                                            className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                                                            disabled={retryingTxId === job.transactionId}
                                                            onClick={() => handleRetry(job.transactionId)}
                                                        >
                                                            <FiRotateCw size={12} />
                                                            {retryingTxId === job.transactionId ? 'Retrying...' : 'Retry'}
                                                        </button>
                                                    )}
                                                    <button
                                                        type="button"
                                                        className="abdm-hip-btn abdm-hip-btn--ghost abdm-hip-btn--sm"
                                                        aria-label={isExpanded ? 'Hide transfer details' : 'View transfer details'}
                                                        onClick={() => setExpandedTxId(isExpanded ? null : rowKey)}
                                                    >
                                                        {isExpanded ? <FiChevronUp size={15} /> : <FiChevronDown size={15} />}
                                                    </button>
                                                </div>
                                            </td>
                                        </tr>

                                        {isExpanded && (
                                            <tr className="abdm-hip-detail-row">
                                                <td colSpan={6}>
                                                    <div className="abdm-hip-detail-box">
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Full Transaction ID</span>
                                                            <span className="abdm-hip-kv-val abdm-hip-mono">{job.transactionId}</span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Ack & Notify Timestamps</span>
                                                            <span className="abdm-hip-kv-val">
                                                                Ack: {formatDateTime(job.ackSentAt)} | Notify: {formatDateTime(job.notifySentAt)}
                                                            </span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">HIU Data Push URL</span>
                                                            <span className="abdm-hip-kv-val abdm-hip-mono">{job.dataPushUrl || '—'}</span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Care Context Delivery Status</span>
                                                            <div className="abdm-hip-tags" style={{ marginTop: 2 }}>
                                                                {Array.isArray(job.careContextStatuses) && job.careContextStatuses.length > 0 ? (
                                                                    job.careContextStatuses.map((s) => (
                                                                        <span
                                                                            key={s.careContextReference}
                                                                            className={`abdm-hip-pill ${
                                                                                s.hiStatus === 'DELIVERED' || s.hiStatus === 'OK'
                                                                                    ? 'abdm-hip-pill--green'
                                                                                    : 'abdm-hip-pill--red'
                                                                            }`}
                                                                            title={s.description || s.hiStatus}
                                                                        >
                                                                            {s.careContextReference}: {s.hiStatus}
                                                                        </span>
                                                                    ))
                                                                ) : (
                                                                    <span className="abdm-hip-muted">Pending status update</span>
                                                                )}
                                                            </div>
                                                        </div>
                                                        {job.error?.message && (
                                                            <div className="abdm-hip-kv">
                                                                <span className="abdm-hip-kv-label">Last Error</span>
                                                                <span className="abdm-hip-kv-val" style={{ color: '#b91c1c' }}>
                                                                    {job.error.code ? `${job.error.code}: ` : ''}{job.error.message}
                                                                </span>
                                                            </div>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Pagination */}
            {pagination.total > 0 && (
                <div className="abdm-hip-pagination">
                    <span>
                        Showing page <strong>{page}</strong> of <strong>{totalPages}</strong> ({pagination.total} total)
                    </span>
                    <div className="abdm-hip-actions">
                        <button
                            type="button"
                            className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                            disabled={page <= 1}
                            onClick={() => setPage((p) => Math.max(1, p - 1))}
                        >
                            Previous
                        </button>
                        <button
                            type="button"
                            className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                            disabled={page >= totalPages}
                            onClick={() => setPage((p) => p + 1)}
                        >
                            Next
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default HipDataTransferPanel;
