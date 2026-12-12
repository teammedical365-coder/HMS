import React from 'react';
import {
    FiFileText,
    FiCheckCircle,
    FiClock,
    FiAlertTriangle,
    FiActivity,
    FiDatabase,
    FiXCircle,
    FiShield,
    FiLock,
    FiArrowRight,
    FiCalendar,
    FiRefreshCw,
} from 'react-icons/fi';

const DATE_RANGE_OPTIONS = [
    { id: 'today', label: 'Today' },
    { id: 'week', label: 'This Week' },
    { id: 'month', label: 'This Month' },
    { id: 'overall', label: 'Overall' },
    { id: 'custom', label: 'Custom' },
];

function computeBarWidth(count, maxCount) {
    const n = Number(count || 0);
    const max = Number(maxCount || 0);
    if (!n || !max) return '0%';
    return `${Math.max(4, Math.min(100, Math.round((n / max) * 100)))}%`;
}

function buildStatusRows(overviewData, consents, hiRequests) {
    let cCounts = overviewData?.consentStatusCounts;
    if (!cCounts && Array.isArray(overviewData?.trends?.consentStatuses)) {
        cCounts = overviewData.trends.consentStatuses.reduce((acc, row) => {
            if (row?.status) acc[String(row.status).toUpperCase()] = Number(row.count || 0);
            return acc;
        }, {});
    }
    if (cCounts && typeof cCounts === 'object') {
        return [
            { label: 'Granted Consents', count: Number(cCounts.GRANTED || 0), color: '#059669' },
            { label: 'Pending / Requested', count: Number(cCounts.REQUESTED || 0) + Number(cCounts.INITIATED || 0), color: '#2563eb' },
            { label: 'Denied', count: Number(cCounts.DENIED || 0), color: '#d97706' },
            { label: 'Revoked / Expired', count: Number(cCounts.REVOKED || 0) + Number(cCounts.EXPIRED || 0), color: '#dc2626' },
            { label: 'Failed Consents', count: Number(cCounts.FAILED || 0), color: '#64748b' },
        ];
    }

    const listC = Array.isArray(consents) ? consents : [];
    const listHi = Array.isArray(hiRequests) ? hiRequests : [];
    const countBy = (arr, predicate) => arr.filter(predicate).length;

    return [
        { label: 'Granted Consents', count: countBy(listC, (c) => c.status === 'GRANTED'), color: '#059669' },
        { label: 'Pending / Requested', count: countBy(listC, (c) => c.status === 'REQUESTED'), color: '#2563eb' },
        { label: 'Denied / Revoked / Expired', count: countBy(listC, (c) => ['DENIED', 'REVOKED', 'EXPIRED'].includes(c.status)), color: '#dc2626' },
        { label: 'HI Completed', count: countBy(listHi, (h) => h.status === 'COMPLETED'), color: '#0d9488' },
        { label: 'HI Incomplete / Failed', count: countBy(listHi, (h) => h.status !== 'COMPLETED'), color: '#ea580c' },
    ];
}

const AbdmHiuOverviewPanel = ({
    metrics = {},
    overviewData = null,
    overviewLoading = false,
    overviewError = '',
    dateRangeFilter = 'overall',
    onChangeDateRangeFilter,
    customDateFrom = '',
    customDateTo = '',
    onChangeCustomDateFrom,
    onChangeCustomDateTo,
    onApplyCustomDateRange,
    onRefreshOverview,
    hiRequests = [],
    records = [],
    consents = [],
    fideliusReady = false,
    canDecrypt = false,
    canInitiate = false,
    formatDateTime,
    statusBadgeClass,
    onNavigateTab,
    onSelectHiRequest,
    onSelectConsent,
    onOpenRecord,
}) => {
    const kpis = overviewData?.metrics || overviewData?.kpis || {};
    const statTotalConsents = kpis.totalConsents ?? metrics.totalConsents ?? 0;
    const statActiveConsents = kpis.activeConsents ?? metrics.activeConsents ?? 0;
    const statPendingConsents = kpis.pendingConsents ?? metrics.pendingConsents ?? 0;
    const statRevokedExpired = kpis.revokedOrExpiredConsents ?? metrics.revokedOrExpiredConsents ?? 0;
    const statHiRequests = kpis.healthInfoRequests ?? metrics.healthInfoRequests ?? 0;
    const statReceivedRecords = kpis.receivedRecords ?? metrics.receivedRecords ?? 0;
    const statFailedTransfers = kpis.failedOrIncompleteTransfers ?? metrics.failedOrIncompleteTransfers ?? 0;
    const statRetryableReceipts = kpis.retryableReceipts ?? metrics.retryableReceipts ?? 0;

    const cards = [
        {
            key: 'totalConsents',
            label: 'Total Consent Requests',
            value: statTotalConsents,
            sub: 'Persisted HIU consent requests',
            icon: <FiFileText className="abdm-m3-kpi-icon kpi-blue" />,
            targetTab: 'consents',
        },
        {
            key: 'activeConsents',
            label: 'Active Consents',
            value: statActiveConsents,
            sub: 'Granted & valid for HI request',
            icon: <FiCheckCircle className="abdm-m3-kpi-icon kpi-green" />,
            targetTab: 'consents',
        },
        {
            key: 'pendingConsents',
            label: 'Pending Consents',
            value: statPendingConsents,
            sub: 'Awaiting PHR user decision',
            icon: <FiClock className="abdm-m3-kpi-icon kpi-amber" />,
            targetTab: 'consents',
        },
        {
            key: 'revokedOrExpiredConsents',
            label: 'Revoked / Expired',
            value: statRevokedExpired,
            sub: 'Revoked, denied, expired or failed',
            icon: <FiXCircle className="abdm-m3-kpi-icon kpi-red" />,
            targetTab: 'consents',
        },
        {
            key: 'healthInfoRequests',
            label: 'Health Info Requests',
            value: statHiRequests,
            sub: 'HIP health information pulls',
            icon: <FiActivity className="abdm-m3-kpi-icon kpi-indigo" />,
            targetTab: 'monitoring',
        },
        {
            key: 'receivedRecords',
            label: 'Received Records',
            value: statReceivedRecords,
            sub: 'Encrypted FHIR records stored',
            icon: <FiDatabase className="abdm-m3-kpi-icon kpi-teal" />,
            targetTab: 'records',
        },
        {
            key: 'failedOrIncompleteTransfers',
            label: 'Failed / Incomplete',
            value: statFailedTransfers,
            sub: `${statRetryableReceipts} retryable receipt${statRetryableReceipts === 1 ? '' : 's'}`,
            icon: <FiAlertTriangle className="abdm-m3-kpi-icon kpi-orange" />,
            targetTab: 'monitoring',
        },
    ];

    const safeHiRequests = Array.isArray(hiRequests) ? hiRequests : [];
    const safeRecords = Array.isArray(records) ? records : [];
    const safeConsents = Array.isArray(consents) ? consents : [];

    const recentIncomplete = safeHiRequests.filter((r) => r.status !== 'COMPLETED').slice(0, 5);
    const recentRecords = safeRecords.slice(0, 5);
    const recentActivity = Array.isArray(overviewData?.recentActivity) && overviewData.recentActivity.length > 0
        ? overviewData.recentActivity
        : safeConsents.slice(0, 5).map((c) => ({
            id: c.consentRequestId,
            kind: 'CONSENT',
            action: `Consent ${c.status}`,
            status: c.status,
            timestamp: c.updatedAt || c.createdAt,
            reference: c.consentRequestId,
            subtitle: Array.isArray(c.hiTypes) ? c.hiTypes.slice(0, 3).join(', ') : '',
        }));

    const statusRows = buildStatusRows(overviewData, safeConsents, safeHiRequests);
    const maxStatusCount = statusRows.reduce((max, row) => Math.max(max, Number(row.count || 0)), 1);

    const trendPoints = Array.isArray(overviewData?.trends?.timeline)
        ? overviewData.trends.timeline.slice(-10)
        : [];
    const maxTrendCount = trendPoints.reduce(
        (m, pt) => Math.max(
            m,
            Number(pt.consents ?? ((pt.consentsRequested || 0) + (pt.consentsGranted || 0))),
            Number(pt.requests != null || pt.records != null ? ((pt.requests || 0) + (pt.records || 0)) : ((pt.hiRequests || 0) + (pt.recordsReceived || 0)))
        ),
        1
    );

    const pendingActions = [];
    if (statPendingConsents > 0) {
        pendingActions.push({
            id: 'pending-consents',
            title: `${statPendingConsents} consent request${statPendingConsents > 1 ? 's' : ''} awaiting patient approval`,
            hint: 'Sync Gateway status or verify notification callback arrival.',
            actionLabel: 'Inspect Consents',
            tab: 'consents',
        });
    }
    if (statRetryableReceipts > 0) {
        pendingActions.push({
            id: 'retry-receipts',
            title: `${statRetryableReceipts} health-info transfer${statRetryableReceipts > 1 ? 's' : ''} ready for completion / receipt retry`,
            hint: 'Verify all pages & dispatch signed Gateway receipt notification.',
            actionLabel: 'Open Monitoring',
            tab: 'monitoring',
        });
    }
    if (canInitiate && statActiveConsents > 0 && statHiRequests === 0) {
        pendingActions.push({
            id: 'active-no-hi',
            title: `${statActiveConsents} granted consent${statActiveConsents > 1 ? 's' : ''} ready for HI pull`,
            hint: 'Use Guided HI Request to fetch encrypted clinical records.',
            actionLabel: 'Request Health Info',
            tab: 'health-info',
        });
    }

    return (
        <div className="abdm-m3-list" data-testid="abdm-hiu-overview">
            <div className="abdm-m3-date-bar" data-testid="m3-overview-date-bar">
                <div className="abdm-m3-filter-pills">
                    <span className="abdm-m3-meta-label" style={{ margin: '0 4px 0 0', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <FiCalendar /> Overview Range
                    </span>
                    {DATE_RANGE_OPTIONS.map((opt) => (
                        <button
                            key={opt.id}
                            type="button"
                            className={`abdm-m3-pill-btn ${dateRangeFilter === opt.id ? 'active' : ''}`}
                            onClick={() => onChangeDateRangeFilter?.(opt.id)}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>

                <div className="abdm-m3-filter-controls">
                    {dateRangeFilter === 'custom' && (
                        <>
                            <input
                                type="date"
                                className="abdm-m3-select-sm"
                                aria-label="Overview start date"
                                value={customDateFrom}
                                onChange={(e) => onChangeCustomDateFrom?.(e.target.value)}
                            />
                            <input
                                type="date"
                                className="abdm-m3-select-sm"
                                aria-label="Overview end date"
                                value={customDateTo}
                                onChange={(e) => onChangeCustomDateTo?.(e.target.value)}
                            />
                            <button
                                type="button"
                                className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                onClick={() => onApplyCustomDateRange?.()}
                                disabled={overviewLoading}
                            >
                                Apply
                            </button>
                        </>
                    )}
                    {onRefreshOverview && (
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                            onClick={() => onRefreshOverview()}
                            disabled={overviewLoading}
                        >
                            <FiRefreshCw /> {overviewLoading ? 'Updating...' : 'Sync Stats'}
                        </button>
                    )}
                </div>
            </div>

            {overviewError && (
                <div className="abdm-m3-banner abdm-m3-banner-warn" role="status">
                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>Overview endpoint warning: {overviewError}. Showing loaded local counts safely.</span>
                </div>
            )}

            <div className="abdm-m3-kpi-grid">
                {cards.map((card) => (
                    <button
                        key={card.key}
                        type="button"
                        className="abdm-m3-kpi-card"
                        onClick={() => onNavigateTab?.(card.targetTab)}
                    >
                        <div className="abdm-m3-kpi-top">
                            <span className="abdm-m3-kpi-label">{card.label}</span>
                            {card.icon}
                        </div>
                        <div className="abdm-m3-kpi-val">{card.value}</div>
                        <div className="abdm-m3-kpi-sub">{card.sub}</div>
                    </button>
                ))}
            </div>

            <div className="abdm-m3-charts-grid">
                <div className="abdm-m3-chart-card" data-testid="m3-chart-distribution">
                    <div className="abdm-m3-row-between">
                        <strong style={{ fontSize: '0.88rem' }}>Consent & Transfer Distribution</strong>
                        <span className="abdm-m3-badge abdm-m3-badge-neutral">
                            {dateRangeFilter.toUpperCase()}
                        </span>
                    </div>
                    <div className="abdm-m3-hbar-list">
                        {statusRows.map((row) => (
                            <div key={row.label} className="abdm-m3-hbar-row">
                                <div className="abdm-m3-hbar-meta">
                                    <span>{row.label}</span>
                                    <span>{row.count}</span>
                                </div>
                                <div className="abdm-m3-hbar-track">
                                    <div
                                        className="abdm-m3-hbar-fill"
                                        style={{
                                            width: computeBarWidth(row.count, maxStatusCount),
                                            backgroundColor: row.color,
                                        }}
                                    />
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                <div className="abdm-m3-chart-card" data-testid="m3-chart-trends">
                    <div className="abdm-m3-row-between">
                        <strong style={{ fontSize: '0.88rem' }}>Consent & Exchange Activity Trend</strong>
                        <span style={{ fontSize: '0.73rem', color: '#64748b' }}>
                            Blue: Consents • Teal: HI / Records
                        </span>
                    </div>
                    {trendPoints.length === 0 ? (
                        <div className="abdm-m3-empty" style={{ padding: '18px 12px' }}>
                            No dated HIU consent or exchange timeline points exist in this range yet.
                        </div>
                    ) : (
                        <svg
                            viewBox={`0 0 ${Math.max(360, trendPoints.length * 52)} 145`}
                            className="abdm-m3-svg-chart"
                            role="img"
                            aria-label="Consent and health information exchange trend chart"
                        >
                            {trendPoints.map((pt, idx) => {
                                const groupX = 16 + idx * 50;
                                const consentsVal = Number(pt.consents ?? ((pt.consentsRequested || 0) + (pt.consentsGranted || 0)));
                                const exchangeVal = Number(pt.requests != null || pt.records != null ? ((pt.requests || 0) + (pt.records || 0)) : ((pt.hiRequests || 0) + (pt.recordsReceived || 0)));
                                const hConsent = consentsVal > 0 ? Math.max(6, Math.round((consentsVal / maxTrendCount) * 88)) : 0;
                                const hExch = exchangeVal > 0 ? Math.max(6, Math.round((exchangeVal / maxTrendCount) * 88)) : 0;
                                return (
                                    <g key={pt.date || idx}>
                                        <rect
                                            x={groupX}
                                            y={105 - hConsent}
                                            width={14}
                                            height={hConsent}
                                            rx={3}
                                            fill="#2563eb"
                                        >
                                            <title>{`${pt.date}: Consents (${consentsVal})`}</title>
                                        </rect>
                                        <rect
                                            x={groupX + 18}
                                            y={105 - hExch}
                                            width={14}
                                            height={hExch}
                                            rx={3}
                                            fill="#0d9488"
                                        >
                                            <title>{`${pt.date}: HI Requests & Records (${exchangeVal})`}</title>
                                        </rect>
                                        <text
                                            x={groupX + 16}
                                            y={124}
                                            textAnchor="middle"
                                            fontSize="9"
                                            fill="#64748b"
                                        >
                                            {String(pt.date || '').slice(5)}
                                        </text>
                                    </g>
                                );
                            })}
                            <line x1="8" y1="106" x2={Math.max(350, trendPoints.length * 52 - 8)} y2="106" stroke="#cbd5e1" strokeWidth="1" />
                        </svg>
                    )}
                </div>
            </div>

            {pendingActions.length > 0 && (
                <div className="abdm-m3-card" data-testid="m3-pending-actions">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                        <strong style={{ fontSize: '0.88rem' }}>Pending Clinical & Governance Actions</strong>
                    </div>
                    <div className="abdm-m3-list">
                        {pendingActions.map((act) => (
                            <div key={act.id} className="abdm-m3-row-between" style={{ padding: '7px 10px', borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0' }}>
                                <div>
                                    <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#0f172a' }}>{act.title}</div>
                                    <div style={{ fontSize: '0.73rem', color: '#64748b' }}>{act.hint}</div>
                                </div>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                    onClick={() => onNavigateTab?.(act.tab)}
                                >
                                    {act.actionLabel} <FiArrowRight />
                                </button>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            <div className="abdm-m3-split">
                <div className="abdm-m3-card">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <strong style={{ fontSize: '0.9rem' }}>Pending / Incomplete Exchanges</strong>
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                            onClick={() => onNavigateTab?.('monitoring')}
                        >
                            View All <FiArrowRight />
                        </button>
                    </div>
                    {recentIncomplete.length === 0 ? (
                        <div className="abdm-m3-empty">
                            No failed, incomplete, or pending-completion health info transfers found.
                        </div>
                    ) : (
                        <div className="abdm-m3-list">
                            {recentIncomplete.map((req) => (
                                <div
                                    key={req.transactionId || req.requestId}
                                    className="abdm-m3-list-item"
                                    onClick={() => {
                                        onSelectHiRequest?.(req);
                                        onNavigateTab?.('monitoring');
                                    }}
                                >
                                    <div className="abdm-m3-row-between">
                                        <span className="abdm-m3-mono" style={{ fontWeight: 700 }}>
                                            {req.transactionId || req.requestId}
                                        </span>
                                        <span className={statusBadgeClass ? statusBadgeClass(req.status) : 'abdm-m3-badge'}>
                                            {req.status}
                                        </span>
                                    </div>
                                    <div style={{ fontSize: '0.76rem', color: '#475569', marginTop: 4 }}>
                                        Pages: {Array.isArray(req.receivedPages) ? req.receivedPages.length : (req.receivedPages ?? 0)} / {req.expectedPageCount ?? '?'} • Receipt:{' '}
                                        <strong>{req.receiptStatus || 'NOT_SENT'}</strong>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>

                <div className="abdm-m3-card">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <strong style={{ fontSize: '0.9rem' }}>Recent Retrieved Records</strong>
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                            onClick={() => onNavigateTab?.('records')}
                        >
                            Open Records <FiArrowRight />
                        </button>
                    </div>
                    {recentRecords.length === 0 ? (
                        <div className="abdm-m3-empty">
                            No retrieved FHIR health records available yet.
                        </div>
                    ) : (
                        <div className="abdm-m3-list">
                            {recentRecords.map((rec) => {
                                const isAccessible = Boolean(rec.accessible && !rec.expired && rec.consentValid !== false);
                                return (
                                    <div key={rec._id} className="abdm-m3-list-item" style={{ cursor: 'default' }}>
                                        <div className="abdm-m3-row-between">
                                            <strong style={{ fontSize: '0.82rem' }}>
                                                {isAccessible ? (rec.summary?.title || rec.hiType) : 'Redacted / Inaccessible Record'}
                                            </strong>
                                            <span className={`abdm-m3-badge ${isAccessible ? 'abdm-m3-badge-granted' : 'abdm-m3-badge-danger'}`}>
                                                {isAccessible ? (rec.validationStatus || 'VALIDATED') : (rec.expired ? 'EXPIRED' : 'REDACTED')}
                                            </span>
                                        </div>
                                        <div className="abdm-m3-row-between" style={{ marginTop: 6, fontSize: '0.75rem', color: '#64748b' }}>
                                            <span>Received {formatDateTime ? formatDateTime(rec.receivedAt) : String(rec.receivedAt || '—')}</span>
                                            {isAccessible && canDecrypt && fideliusReady ? (
                                                <button
                                                    type="button"
                                                    className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                    onClick={() => onOpenRecord?.(rec._id, 'VIEW')}
                                                >
                                                    Open Viewer
                                                </button>
                                            ) : (
                                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                                    <FiLock /> {!canDecrypt ? 'Summary Only Role' : 'Encrypted / Blocked'}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            <div className="abdm-m3-card" data-testid="m3-recent-activity">
                <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                    <strong style={{ fontSize: '0.9rem' }}>Recent HIU Activity</strong>
                    <span className="abdm-m3-badge abdm-m3-badge-neutral">
                        <FiShield /> Audit Trail Synced
                    </span>
                </div>
                {recentActivity.length === 0 ? (
                    <div className="abdm-m3-empty">No recent HIU activity recorded.</div>
                ) : (
                    <div className="abdm-m3-table-wrap">
                        <table className="abdm-m3-table">
                            <thead>
                                <tr>
                                    <th>Event</th>
                                    <th>Reference</th>
                                    <th>Status</th>
                                    <th>Timestamp</th>
                                </tr>
                            </thead>
                            <tbody>
                                {recentActivity.slice(0, 6).map((item, idx) => {
                                    const refVal = item.reference || item.referenceId || '';
                                    const titleVal = item.action || item.label || item.kind || 'Activity';
                                    const tsVal = item.timestamp || item.occurredAt || null;
                                    const subVal = item.subtitle || item.patientSummary?.name || item.abhaMasked || '';
                                    return (
                                        <tr key={item.id || `${refVal}-${idx}`}>
                                            <td>
                                                <strong>{titleVal}</strong>
                                                {subVal && (
                                                    <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{subVal}</div>
                                                )}
                                            </td>
                                            <td className="abdm-m3-mono">
                                                {item.kind === 'CONSENT' && onSelectConsent && refVal ? (
                                                    <button
                                                        type="button"
                                                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                                                        onClick={() => {
                                                            const match = safeConsents.find((c) => c.consentRequestId === refVal || c.requestId === refVal);
                                                            if (match) onSelectConsent(match);
                                                            else onSelectConsent(refVal);
                                                            onNavigateTab?.('consents');
                                                        }}
                                                    >
                                                        {refVal}
                                                    </button>
                                                ) : (refVal || '—')}
                                            </td>
                                            <td>
                                                <span className={statusBadgeClass ? statusBadgeClass(item.status) : 'abdm-m3-badge'}>
                                                    {item.status || 'LOGGED'}
                                                </span>
                                            </td>
                                            <td>{formatDateTime ? formatDateTime(tsVal) : String(tsVal || '—')}</td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </div>
    );
};

export default AbdmHiuOverviewPanel;
