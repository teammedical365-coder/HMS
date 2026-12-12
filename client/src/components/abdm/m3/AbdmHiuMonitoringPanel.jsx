import React from 'react';
import {
    FiSearch,
    FiAlertTriangle,
    FiCheckCircle,
    FiFolder,
    FiShield,
    FiActivity,
} from 'react-icons/fi';
import { deriveSecurityStagesFallback } from '../../../utils/m3FhirViewer';

function stageCardClass(stageStatus) {
    const s = String(stageStatus || '').toUpperCase();
    if (s === 'PASSED' || s === 'COMPLETED') return 'abdm-m3-stage-card stage-passed';
    if (s === 'FAILED' || s === 'BLOCKED') return 'abdm-m3-stage-card stage-failed';
    if (s === 'RETRYING' || s === 'RETRY_PENDING' || s === 'IN_PROGRESS') return 'abdm-m3-stage-card stage-retrying';
    return 'abdm-m3-stage-card';
}

const AbdmHiuMonitoringPanel = ({
    canInitiate = false,
    fideliusReady = false,
    actionBusy = false,
    hiSearch = '',
    setHiSearch,
    hiFilter = 'ALL',
    setHiFilter,
    hiPage = 1,
    setHiPage,
    hiTotalPages = 1,
    pagedHiRequests = [],
    selectedHiKey = '',
    setSelectedHiKey,
    hiDetailLoading = false,
    hiDetail = null,
    auditEvents = [],
    correlationIdInput = '',
    setCorrelationIdInput,
    canTriggerCompletionOrRetry,
    handlePrepareReceipt,
    handleCompleteOrRetryTransfer,
    onOpenRecordsForTransaction,
    onNavigateTab,
    formatDateTime,
    statusBadgeClass,
}) => {
    const securityStages = hiDetail
        ? deriveSecurityStagesFallback({ hiDetail, auditEvents })
        : [];

    return (
        <div data-testid="abdm-hiu-monitoring-panel">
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
                <div className="abdm-m3-filter-controls">
                    {canInitiate && onNavigateTab && (
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                            onClick={() => onNavigateTab('health-info')}
                        >
                            <FiActivity /> New HI Request
                        </button>
                    )}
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
            </div>

            <div className="abdm-m3-split">
                <div>
                    <div className="abdm-m3-list">
                        {pagedHiRequests.length === 0 ? (
                            <div className="abdm-m3-empty">No Health Information transfers match the current filters.</div>
                        ) : (
                            pagedHiRequests.map((r) => {
                                const key = r.requestId || r.transactionId || r._id || r.id;
                                const isSelected = selectedHiKey === key;
                                const receivedCount = Array.isArray(r.receivedPages) ? r.receivedPages.length : 0;
                                const patDisplay = r.patientSummary?.name || (r.patientId ? `Patient …${String(r.patientId).slice(-6)}` : '—');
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
                                        <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 5 }}>
                                            Patient: <strong>{patDisplay}</strong> • HIP: <strong>{r.hipId || '—'}</strong>
                                        </div>
                                        <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: 3 }}>
                                            Pages: <strong>{receivedCount}{r.expectedPageCount ? ` / ${r.expectedPageCount}` : ''}</strong>
                                            {' • '}Consent: <span className="abdm-m3-mono">{String(r.consentId || '').slice(0, 14)}</span>
                                            {' • '}Requested: {formatDateTime(r.createdAt)}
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
                        <div className="abdm-m3-empty">Select a Health Information transfer to inspect its 8-stage Fidelius security pipeline, page progress, receipt status, and gated completion actions.</div>
                    ) : hiDetailLoading ? (
                        <div className="abdm-m3-empty">Loading Health Info transfer detail...</div>
                    ) : !hiDetail ? (
                        <div className="abdm-m3-empty">Health Info transfer detail unavailable.</div>
                    ) : (() => {
                        const completionGate = canTriggerCompletionOrRetry(hiDetail, { canInitiate, fideliusReady });
                        return (
                            <div>
                                <div className="abdm-m3-row-between">
                                    <div>
                                        <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Health Info Transfer &amp; Security Monitor</h4>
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
                                        <span className="abdm-m3-meta-label">Completion Phase</span>
                                        <span className="abdm-m3-meta-val">{hiDetail.completionPhase || '—'}</span>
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

                                {/* 8-Stage Fidelius Decryption & Data Security Pipeline */}
                                <div style={{ marginTop: 12 }} data-testid="m3-security-stages-panel">
                                    <div className="abdm-m3-row-between">
                                        <strong style={{ fontSize: '0.84rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                            <FiShield /> 8-Stage Fidelius Decryption &amp; Security Pipeline
                                        </strong>
                                        <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Factual Backend Stage Telemetry</span>
                                    </div>
                                    <div className="abdm-m3-stages-grid">
                                        {securityStages.map((stg, idx) => (
                                            <div key={stg.key || idx} className={stageCardClass(stg.status)}>
                                                <div className="abdm-m3-row-between">
                                                    <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#0f172a' }}>
                                                        {idx + 1}. {stg.label}
                                                    </span>
                                                    <span className={statusBadgeClass(stg.status)}>
                                                        {stg.status}
                                                    </span>
                                                </div>
                                                <div style={{ fontSize: '0.72rem', color: '#475569' }}>
                                                    {stg.detail || 'Pending'}
                                                </div>
                                                {stg.timestamp && (
                                                    <div style={{ fontSize: '0.68rem', color: '#64748b' }}>
                                                        {formatDateTime(stg.timestamp)}
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                <div style={{ margin: '12px 0' }}>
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
                                                onClick={() => onOpenRecordsForTransaction?.(hiDetail.transactionId)}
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
    );
};

export default AbdmHiuMonitoringPanel;
