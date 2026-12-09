import React from 'react';
import {
    FiFileText,
    FiCheckCircle,
    FiClock,
    FiXCircle,
    FiActivity,
    FiFolder,
    FiAlertTriangle,
    FiArrowRight,
    FiEye,
    FiLock,
} from 'react-icons/fi';

const AbdmHiuOverviewPanel = ({
    metrics,
    hiRequests = [],
    records = [],
    consents = [],
    fideliusReady = false,
    canDecrypt = false,
    formatDateTime,
    statusBadgeClass,
    onNavigateTab,
    onSelectHiRequest,
    onSelectConsent,
    onOpenRecord,
}) => {
    const attentionTransfers = hiRequests
        .filter((r) => {
            const st = String(r?.status || '').toUpperCase();
            const rs = String(r?.receiptStatus || 'NOT_SENT').toUpperCase();
            return ['FAILED', 'EXPIRED', 'PARTIAL_RECEIVED', 'STAGED_UNVERIFIED', 'RECEIVED'].includes(st) ||
                rs === 'PENDING_RETRY' ||
                rs === 'PERMANENT_FAILED';
        })
        .slice(0, 5);

    const recentRecords = records.slice(0, 5);
    const pendingConsentsList = consents
        .filter((c) => ['INITIATED', 'REQUESTED'].includes(String(c?.status || '').toUpperCase()))
        .slice(0, 4);

    return (
        <div className="abdm-m3-overview-wrap" data-testid="abdm-hiu-overview">
            <div className="abdm-m3-kpi-grid">
                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('consents')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Total Consent Requests</span>
                        <FiFileText className="abdm-m3-kpi-icon kpi-blue" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.totalConsents}</div>
                    <div className="abdm-m3-kpi-sub">Click to view all consent requests</div>
                </button>

                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('consents', 'GRANTED')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Active Consents</span>
                        <FiCheckCircle className="abdm-m3-kpi-icon kpi-green" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.activeConsents}</div>
                    <div className="abdm-m3-kpi-sub">Granted &amp; within retention expiry</div>
                </button>

                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('consents', 'PENDING')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Pending Consents</span>
                        <FiClock className="abdm-m3-kpi-icon kpi-amber" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.pendingConsents}</div>
                    <div className="abdm-m3-kpi-sub">Awaiting Patient PHR decision / callback</div>
                </button>

                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('consents', 'INACTIVE')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Revoked / Expired</span>
                        <FiXCircle className="abdm-m3-kpi-icon kpi-red" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.revokedOrExpiredConsents}</div>
                    <div className="abdm-m3-kpi-sub">Revoked, expired, denied, or failed</div>
                </button>

                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('health-info', 'ALL')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Health Info Requests</span>
                        <FiActivity className="abdm-m3-kpi-icon kpi-indigo" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.healthInfoRequests}</div>
                    <div className="abdm-m3-kpi-sub">HIE-CM v3 data-flow sessions</div>
                </button>

                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('records')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Received Records</span>
                        <FiFolder className="abdm-m3-kpi-icon kpi-teal" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.receivedRecords}</div>
                    <div className="abdm-m3-kpi-sub">
                        {metrics.accessibleRecords} accessible • {metrics.redactedRecords} redacted
                    </div>
                </button>

                <button
                    type="button"
                    className="abdm-m3-kpi-card"
                    onClick={() => onNavigateTab('health-info', 'ATTENTION')}
                >
                    <div className="abdm-m3-kpi-top">
                        <span className="abdm-m3-kpi-label">Failed / Incomplete</span>
                        <FiAlertTriangle className="abdm-m3-kpi-icon kpi-orange" />
                    </div>
                    <div className="abdm-m3-kpi-val">{metrics.failedOrIncompleteTransfers}</div>
                    <div className="abdm-m3-kpi-sub">
                        {metrics.retryableReceipts} retryable receipt{metrics.retryableReceipts === 1 ? '' : 's'}
                    </div>
                </button>
            </div>

            <div className="abdm-m3-split" style={{ marginTop: 16 }}>
                <div className="abdm-m3-card">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <h4 style={{ margin: 0, fontSize: '0.92rem' }}>Transfers Requiring Action or Attention</h4>
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                            onClick={() => onNavigateTab('health-info', 'ATTENTION')}
                        >
                            View All <FiArrowRight />
                        </button>
                    </div>
                    {attentionTransfers.length === 0 ? (
                        <div className="abdm-m3-empty">
                            No failed, incomplete, or pending-completion health info transfers found.
                        </div>
                    ) : (
                        <div className="abdm-m3-list">
                            {attentionTransfers.map((r) => {
                                const key = r.transactionId || r.requestId || r._id || r.id;
                                return (
                                    <div
                                        key={key}
                                        className="abdm-m3-list-item"
                                        onClick={() => onSelectHiRequest(r.requestId || r.transactionId || r._id || r.id)}
                                    >
                                        <div className="abdm-m3-row-between">
                                            <span className="abdm-m3-mono" style={{ fontWeight: 700 }}>
                                                {r.transactionId || r.requestId}
                                            </span>
                                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                <span className={statusBadgeClass(r.status)}>{r.status}</span>
                                                {r.receiptStatus && r.receiptStatus !== 'NOT_SENT' && (
                                                    <span className={statusBadgeClass(r.receiptStatus)}>
                                                        Receipt: {r.receiptStatus}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 4 }}>
                                            HIP: <strong>{r.hipId || '—'}</strong> • Pages:{' '}
                                            <strong>
                                                {Array.isArray(r.receivedPages) ? r.receivedPages.length : 0}
                                                {r.expectedPageCount ? ` / ${r.expectedPageCount}` : ''}
                                            </strong>
                                            {r.errorCode ? ` • ${r.errorCode}` : ''}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                <div className="abdm-m3-card">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <h4 style={{ margin: 0, fontSize: '0.92rem' }}>Recent Retrieved Health Records</h4>
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                            onClick={() => onNavigateTab('records')}
                        >
                            Open Records <FiArrowRight />
                        </button>
                    </div>
                    {recentRecords.length === 0 ? (
                        <div className="abdm-m3-empty">
                            No verified retrieved records stored yet. Complete a RECEIVED transfer to persist records.
                        </div>
                    ) : (
                        <div className="abdm-m3-list">
                            {recentRecords.map((rec) => {
                                const recId = rec._id || rec.id;
                                const accessible = Boolean(rec.accessible);
                                return (
                                    <div key={recId} className="abdm-m3-list-item">
                                        <div className="abdm-m3-row-between">
                                            <div>
                                                <div style={{ fontWeight: 700, fontSize: '0.84rem', color: '#0f172a' }}>
                                                    {accessible ? (rec.summary?.title || `${rec.hiType} Record`) : 'Redacted / Inaccessible Record'}
                                                </div>
                                                <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: 2 }}>
                                                    <span className="abdm-m3-chip" style={{ marginRight: 6 }}>{rec.hiType}</span>
                                                    {formatDateTime(rec.clinicalDate || rec.createdAt)}
                                                </div>
                                            </div>
                                            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                                                <span className={statusBadgeClass(accessible ? 'GRANTED' : 'REVOKED')}>
                                                    {accessible ? 'Accessible' : 'Redacted'}
                                                </span>
                                                {accessible && canDecrypt && fideliusReady && (
                                                    <button
                                                        type="button"
                                                        className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                        onClick={() => onOpenRecord(rec)}
                                                    >
                                                        <FiEye /> View
                                                    </button>
                                                )}
                                                {accessible && !canDecrypt && (
                                                    <span title="Clinical role required to decrypt FHIR" style={{ color: '#64748b', fontSize: '0.75rem' }}>
                                                        <FiLock />
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {pendingConsentsList.length > 0 && (
                        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid #e2e8f0' }}>
                            <div className="abdm-m3-row-between" style={{ marginBottom: 6 }}>
                                <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155' }}>
                                    Pending Consent Requests ({pendingConsentsList.length})
                                </span>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                                    onClick={() => onNavigateTab('consents', 'PENDING')}
                                >
                                    Review
                                </button>
                            </div>
                            {pendingConsentsList.map((c) => {
                                const cKey = c.consentRequestId || c.requestId || c._id || c.id;
                                return (
                                    <div
                                        key={cKey}
                                        style={{
                                            display: 'flex',
                                            justifyContent: 'space-between',
                                            alignItems: 'center',
                                            fontSize: '0.76rem',
                                            padding: '4px 0',
                                            cursor: 'pointer',
                                        }}
                                        onClick={() => onSelectConsent(cKey)}
                                    >
                                        <span className="abdm-m3-mono">{String(cKey).slice(0, 18)}</span>
                                        <span className={statusBadgeClass(c.status)}>{c.status}</span>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default AbdmHiuOverviewPanel;
