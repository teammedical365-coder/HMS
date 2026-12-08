import React, { useState, useEffect, useCallback } from 'react';
import {
    FiShield,
    FiRefreshCw,
    FiChevronDown,
    FiChevronUp,
    FiSearch,
} from 'react-icons/fi';
import { listHipConsents } from '../../../utils/abdmHipApi';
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

const renderConsentStatusPill = (status) => {
    switch (status) {
        case 'GRANTED':
            return <span className="abdm-hip-pill abdm-hip-pill--green">Granted</span>;
        case 'REVOKED':
            return <span className="abdm-hip-pill abdm-hip-pill--red">Revoked</span>;
        case 'EXPIRED':
            return <span className="abdm-hip-pill abdm-hip-pill--slate">Expired</span>;
        default:
            return <span className="abdm-hip-pill abdm-hip-pill--slate">{status || 'Unknown'}</span>;
    }
};

const HipConsentArtefactsPanel = ({ className = '' }) => {
    const [consents, setConsents] = useState([]);
    const [pagination, setPagination] = useState({ page: 1, limit: 15, total: 0 });
    const [statusFilter, setStatusFilter] = useState('');
    const [abhaQuery, setAbhaQuery] = useState('');
    const [appliedAbha, setAppliedAbha] = useState('');
    const [page, setPage] = useState(1);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [expandedId, setExpandedId] = useState(null);

    const fetchConsents = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const params = { page, limit: 15 };
            if (statusFilter) params.status = statusFilter;
            if (appliedAbha) params.abhaAddress = appliedAbha;
            const res = await listHipConsents(params);
            setConsents(Array.isArray(res?.data) ? res.data : []);
            setPagination(res?.pagination || { page, limit: 15, total: 0 });
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Unable to load HIP consent artefacts';
            setError(msg);
        } finally {
            setLoading(false);
        }
    }, [page, statusFilter, appliedAbha]);

    useEffect(() => {
        fetchConsents();
    }, [fetchConsents]);

    const handleSearchSubmit = (e) => {
        e.preventDefault();
        setPage(1);
        setAppliedAbha(abhaQuery.trim().toLowerCase());
    };

    const totalPages = Math.max(1, Math.ceil((pagination.total || 0) / (pagination.limit || 15)));

    return (
        <div className={`abdm-hip-stack ${className}`}>
            {/* Filter Toolbar */}
            <div className="abdm-hip-toolbar">
                <form className="abdm-hip-toolbar-group" onSubmit={handleSearchSubmit}>
                    <select
                        aria-label="Filter consents by status"
                        className="abdm-hip-select"
                        value={statusFilter}
                        onChange={(e) => {
                            setStatusFilter(e.target.value);
                            setPage(1);
                        }}
                    >
                        <option value="">All Statuses</option>
                        <option value="GRANTED">Granted</option>
                        <option value="REVOKED">Revoked</option>
                        <option value="EXPIRED">Expired</option>
                    </select>

                    <input
                        type="text"
                        aria-label="Filter by ABHA address"
                        className="abdm-hip-input"
                        placeholder="Filter patient@abdm..."
                        value={abhaQuery}
                        onChange={(e) => setAbhaQuery(e.target.value)}
                    />
                    <button type="submit" className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm">
                        <FiSearch size={13} />
                        Filter
                    </button>
                </form>

                <button
                    type="button"
                    className="abdm-hip-btn abdm-hip-btn--secondary abdm-hip-btn--sm"
                    onClick={fetchConsents}
                    disabled={loading}
                >
                    <FiRefreshCw size={13} />
                    Refresh
                </button>
            </div>

            {error && <div className="abdm-hip-error-box">{error}</div>}

            {loading && consents.length === 0 ? (
                <div className="abdm-hip-empty">Loading ABDM HIP consent artefacts...</div>
            ) : consents.length === 0 ? (
                <div className="abdm-hip-empty">
                    <FiShield size={18} style={{ marginBottom: 6, display: 'inline-block' }} />
                    <div>No HIP consent artefacts match the selected filters.</div>
                </div>
            ) : (
                <div className="abdm-hip-table-wrap">
                    <table className="abdm-hip-table">
                        <thead>
                            <tr>
                                <th>Consent ID</th>
                                <th>Patient ABHA</th>
                                <th>HIU</th>
                                <th>HI Types</th>
                                <th>Data Erase At</th>
                                <th>Status</th>
                                <th style={{ width: 60 }} />
                            </tr>
                        </thead>
                        <tbody>
                            {consents.map((c) => {
                                const rowKey = c._id || c.consentId;
                                const isExpanded = expandedId === rowKey;
                                return (
                                    <React.Fragment key={rowKey}>
                                        <tr>
                                            <td>
                                                <span className="abdm-hip-mono" title={c.consentId}>
                                                    {String(c.consentId || '').length > 22
                                                        ? `${c.consentId.slice(0, 18)}…`
                                                        : c.consentId}
                                                </span>
                                            </td>
                                            <td>
                                                <span className="abdm-hip-mono">{c.patientAbhaAddress}</span>
                                            </td>
                                            <td>
                                                <div style={{ fontWeight: 600 }}>{c.hiu?.name || c.hiu?.id || '—'}</div>
                                                {c.hiu?.name && c.hiu?.id && (
                                                    <div className="abdm-hip-muted abdm-hip-mono">{c.hiu.id}</div>
                                                )}
                                            </td>
                                            <td>
                                                <div className="abdm-hip-tags">
                                                    {Array.isArray(c.hiTypes) && c.hiTypes.length > 0 ? (
                                                        c.hiTypes.map((ht) => (
                                                            <span key={ht} className="abdm-hip-pill abdm-hip-pill--blue">{ht}</span>
                                                        ))
                                                    ) : (
                                                        <span className="abdm-hip-muted">—</span>
                                                    )}
                                                </div>
                                            </td>
                                            <td>{formatDateTime(c.permission?.dataEraseAt)}</td>
                                            <td>{renderConsentStatusPill(c.status)}</td>
                                            <td style={{ textAlign: 'right' }}>
                                                <button
                                                    type="button"
                                                    className="abdm-hip-btn abdm-hip-btn--ghost abdm-hip-btn--sm"
                                                    aria-label={isExpanded ? 'Hide consent details' : 'View consent details'}
                                                    onClick={() => setExpandedId(isExpanded ? null : rowKey)}
                                                >
                                                    {isExpanded ? <FiChevronUp size={15} /> : <FiChevronDown size={15} />}
                                                </button>
                                            </td>
                                        </tr>

                                        {isExpanded && (
                                            <tr className="abdm-hip-detail-row">
                                                <td colSpan={7}>
                                                    <div className="abdm-hip-detail-box">
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Full Consent ID</span>
                                                            <span className="abdm-hip-kv-val abdm-hip-mono">{c.consentId}</span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Permitted Date Window</span>
                                                            <span className="abdm-hip-kv-val">
                                                                {formatDateTime(c.permission?.dateRange?.from)} → {formatDateTime(c.permission?.dateRange?.to)}
                                                            </span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Access Mode & Purpose</span>
                                                            <span className="abdm-hip-kv-val">
                                                                {c.permission?.accessMode || '—'} · {c.purpose?.text || c.purpose?.code || '—'}
                                                            </span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Care Contexts ({c.careContexts?.length || 0})</span>
                                                            <span className="abdm-hip-kv-val abdm-hip-mono">
                                                                {Array.isArray(c.careContexts) && c.careContexts.length > 0
                                                                    ? c.careContexts.map((cc) => cc.careContextReference).join(', ')
                                                                    : 'All authorized patient records'}
                                                            </span>
                                                        </div>
                                                        <div className="abdm-hip-kv">
                                                            <span className="abdm-hip-kv-label">Acknowledged / Granted</span>
                                                            <span className="abdm-hip-kv-val">
                                                                Ack: {formatDateTime(c.acknowledgedAt)} | Granted: {formatDateTime(c.grantedAt)}
                                                            </span>
                                                        </div>
                                                        {(c.revokedAt || c.expiredAt) && (
                                                            <div className="abdm-hip-kv">
                                                                <span className="abdm-hip-kv-label">Revoked / Expired</span>
                                                                <span className="abdm-hip-kv-val">
                                                                    Revoked: {formatDateTime(c.revokedAt)} | Expired: {formatDateTime(c.expiredAt)}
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

export default HipConsentArtefactsPanel;
