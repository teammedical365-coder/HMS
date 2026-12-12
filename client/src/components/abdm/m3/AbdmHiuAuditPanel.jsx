import React, { useState } from 'react';
import {
    FiSearch,
    FiDownload,
    FiChevronDown,
    FiChevronRight,
} from 'react-icons/fi';

function csvEscapeCell(val) {
    const raw = String(val ?? '').replace(/\r?\n/g, ' ');
    const neutralized = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return `"${neutralized.replace(/"/g, '""')}"`;
}

const AbdmHiuAuditPanel = ({
    auditSearch = '',
    setAuditSearch,
    auditOutcomeFilter = 'ALL',
    setAuditOutcomeFilter,
    auditActionFilter = '',
    setAuditActionFilter,
    auditDateFrom = '',
    setAuditDateFrom,
    auditDateTo = '',
    setAuditDateTo,
    auditPage = 1,
    setAuditPage,
    auditTotalPages = 1,
    pagedAuditEvents = [],
    allFilteredAuditEvents = [],
    formatDateTime,
    statusBadgeClass,
}) => {
    const [expandedRowId, setExpandedRowId] = useState('');

    const handleExportAuditCsv = () => {
        if (!Array.isArray(allFilteredAuditEvents) || allFilteredAuditEvents.length === 0) return;
        const headers = ['Timestamp', 'Action', 'Outcome', 'ActorRole', 'ConsentRequestId', 'ConsentId', 'TransactionId', 'Reason'];
        const rows = allFilteredAuditEvents.map((ev) => [
            csvEscapeCell(ev.occurredAt || ev.createdAt || ''),
            csvEscapeCell(ev.action || ''),
            csvEscapeCell(ev.outcome || ''),
            csvEscapeCell(ev.actorRole || ''),
            csvEscapeCell(ev.consentRequestId || ''),
            csvEscapeCell(ev.consentId || ''),
            csvEscapeCell(ev.transactionId || ''),
            csvEscapeCell(ev.reason || ''),
        ].join(','));
        const csv = [headers.join(','), ...rows].join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `abdm_m3_audit_events_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    };

    return (
        <div data-testid="abdm-hiu-audit-panel">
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
                <div className="abdm-m3-filter-controls">
                    <input
                        type="text"
                        value={auditActionFilter}
                        onChange={(e) => { setAuditActionFilter?.(e.target.value); setAuditPage(1); }}
                        placeholder="Action filter..."
                        className="abdm-m3-select-sm"
                        style={{ maxWidth: 145 }}
                        aria-label="Filter by audit action"
                    />
                    <input
                        type="date"
                        value={auditDateFrom}
                        onChange={(e) => { setAuditDateFrom?.(e.target.value); setAuditPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Audit from date"
                    />
                    <input
                        type="date"
                        value={auditDateTo}
                        onChange={(e) => { setAuditDateTo?.(e.target.value); setAuditPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Audit to date"
                    />
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                        disabled={allFilteredAuditEvents.length === 0}
                        onClick={handleExportAuditCsv}
                    >
                        <FiDownload /> Export CSV
                    </button>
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
                                    <th style={{ width: 28 }}></th>
                                    <th>Timestamp</th>
                                    <th>Action</th>
                                    <th>Outcome</th>
                                    <th>Actor Role</th>
                                    <th>Correlation</th>
                                    <th>Reason / Context</th>
                                </tr>
                            </thead>
                            <tbody>
                                {pagedAuditEvents.map((ev, idx) => {
                                    const rowId = String(ev._id || idx);
                                    const isOpen = expandedRowId === rowId;
                                    return (
                                        <React.Fragment key={rowId}>
                                            <tr>
                                                <td>
                                                    <button
                                                        type="button"
                                                        aria-label="Toggle audit metadata"
                                                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                                                        style={{ padding: '2px 6px' }}
                                                        onClick={() => setExpandedRowId(isOpen ? '' : rowId)}
                                                    >
                                                        {isOpen ? <FiChevronDown /> : <FiChevronRight />}
                                                    </button>
                                                </td>
                                                <td>{formatDateTime(ev.occurredAt || ev.createdAt)}</td>
                                                <td className="abdm-m3-mono">{ev.action}</td>
                                                <td><span className={statusBadgeClass(ev.outcome)}>{ev.outcome}</span></td>
                                                <td>{ev.actorRole || '—'}</td>
                                                <td className="abdm-m3-mono">{ev.transactionId || ev.consentId || ev.consentRequestId || '—'}</td>
                                                <td>{ev.reason || '—'}</td>
                                            </tr>
                                            {isOpen && (
                                                <tr>
                                                    <td colSpan={7} style={{ background: '#f8fafc' }}>
                                                        <div style={{ fontSize: '0.74rem', color: '#334155', display: 'grid', gap: 4 }}>
                                                            <div>
                                                                <strong>Correlation:</strong> ConsentReq: <span className="abdm-m3-mono">{ev.consentRequestId || '—'}</span> • Consent: <span className="abdm-m3-mono">{ev.consentId || '—'}</span> • Txn: <span className="abdm-m3-mono">{ev.transactionId || '—'}</span>
                                                            </div>
                                                            {ev.errorCode && (
                                                                <div><strong>Error Code:</strong> {ev.errorCode}</div>
                                                            )}
                                                            {ev.metadata && Object.keys(ev.metadata).length > 0 && (
                                                                <pre className="abdm-m3-fhir-narrative" style={{ marginTop: 4 }}>
                                                                    {JSON.stringify(ev.metadata, null, 2)}
                                                                </pre>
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
    );
};

export default AbdmHiuAuditPanel;
