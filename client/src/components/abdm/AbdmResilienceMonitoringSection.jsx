import React from 'react';
import {
    FiActivity,
    FiRefreshCw,
    FiCheckCircle,
    FiAlertTriangle,
    FiXCircle,
    FiClock,
    FiShield,
    FiServer,
} from 'react-icons/fi';

const STATUS_BADGE_STYLE = {
    HEALTHY: { bg: '#ecfdf5', color: '#166534', border: '#86efac', label: 'Healthy' },
    VERIFIED_REACHABLE: { bg: '#ecfdf5', color: '#166534', border: '#86efac', label: 'Verified Reachable' },
    IDLE: { bg: '#f8fafc', color: '#475569', border: '#cbd5e1', label: 'Idle (No Traffic Yet)' },
    UNVERIFIED: { bg: '#fffbeb', color: '#92400e', border: '#fcd34d', label: 'Unverified (No Traffic Yet)' },
    DEGRADED: { bg: '#fffbeb', color: '#92400e', border: '#fcd34d', label: 'Degraded' },
    OUTBOUND_BLOCKED: { bg: '#f1f5f9', color: '#334155', border: '#94a3b8', label: 'Outbound Blocked' },
    DISABLED: { bg: '#f1f5f9', color: '#475569', border: '#cbd5e1', label: 'Disabled' },
    UNHEALTHY: { bg: '#fef2f2', color: '#991b1b', border: '#fca5a5', label: 'Unhealthy' },
    UNREACHABLE: { bg: '#fef2f2', color: '#991b1b', border: '#fca5a5', label: 'Gateway Unreachable' },
};

function getStatusMeta(status) {
    const key = String(status || 'IDLE').toUpperCase();
    return STATUS_BADGE_STYLE[key] || { bg: '#f1f5f9', color: '#475569', border: '#cbd5e1', label: key };
}

function renderStatusIcon(status) {
    const s = String(status || '').toUpperCase();
    if (s === 'HEALTHY' || s === 'VERIFIED_REACHABLE') return <FiCheckCircle color="#16a34a" size={14} />;
    if (s === 'UNHEALTHY' || s === 'UNREACHABLE') return <FiXCircle color="#dc2626" size={14} />;
    if (s === 'DEGRADED' || s === 'UNVERIFIED') return <FiAlertTriangle color="#d97706" size={14} />;
    return <FiClock color="#64748b" size={14} />;
}

const formatTs = (value) => {
    if (!value) return 'Never in this runtime';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
};

const MILESTONE_ORDER = ['M1', 'M2', 'M3', 'Bridge'];
const MILESTONE_TITLES = {
    M1: 'M1 — ABHA & Session',
    M2: 'M2 — HIP & Data Push',
    M3: 'M3 — HIU & Consent',
    Bridge: 'Bridge & Verification',
};

const SEVERITY_STYLE = {
    ERROR: { bg: '#fef2f2', color: '#991b1b', border: '#fca5a5' },
    WARN: { bg: '#fffbeb', color: '#92400e', border: '#fcd34d' },
    INFO: { bg: '#f8fafc', color: '#334155', border: '#cbd5e1' },
};

const AbdmResilienceMonitoringSection = ({
    isPlatform = false,
    monitoringData = null,
    loading = false,
    error = '',
    onRefresh = null,
}) => {
    const mon = monitoringData?.monitoring || null;
    const gateway = mon?.gatewayReachability || null;
    const localHealth = mon?.localProcessHealth || null;
    const milestones = mon?.milestones || {};
    const totals = mon?.totals || null;
    const cbSummary = mon?.circuitBreakers?.summary || null;
    const cbItems = Array.isArray(mon?.circuitBreakers?.items) ? mon.circuitBreakers.items : [];
    const bhSummary = mon?.bulkheads?.summary || null;
    const rlSummary = mon?.rateLimiting?.summary || null;
    const recentEvents = Array.isArray(mon?.recentEvents) ? mon.recentEvents : [];
    const byGroup = mon?.byOperationGroup ? Object.values(mon.byOperationGroup) : [];
    const activeGroups = byGroup.filter(
        (g) => (g.requests?.total || 0) > 0 || (g.upstreamAttempts?.total || 0) > 0 || (g.failures?.circuitOpen || 0) > 0
    );
    const opCounts = monitoringData?.operationalCounts || null;

    const gatewayMeta = getStatusMeta(gateway?.status || 'UNVERIFIED');
    const localHealthy = String(localHealth?.status || '').toUpperCase() === 'HEALTHY';

    return (
        <div
            className="abdm-section-card"
            data-testid="abdm-resilience-monitoring-section"
            style={{ marginBottom: 0 }}
        >
            <div className="abdm-section-header" style={{ flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                <div className="abdm-title-wrapper">
                    <span className="abdm-gov-logo" style={{ background: '#eff6ff', color: '#1d4ed8' }}>
                        <FiActivity />
                    </span>
                    <div>
                        <h4 className="abdm-heading" style={{ fontSize: 15 }}>
                            {isPlatform ? 'ABDM Gateway & Resilience Monitoring' : 'Facility ABDM Operational Monitoring'}
                        </h4>
                        <p className="abdm-subheading">
                            {isPlatform
                                ? 'Live service health, M1/M2/M3/Bridge status, circuit breakers, retry/timeout trends, and sanitized technical telemetry.'
                                : 'Tenant-scoped ABDM milestone health, Gateway reachability indicator, and facility operational counts (non-clinical).'}
                        </p>
                    </div>
                </div>
                {typeof onRefresh === 'function' && (
                    <button
                        type="button"
                        className="abdm-btn-secondary"
                        onClick={onRefresh}
                        disabled={loading}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', fontSize: 12 }}
                    >
                        <FiRefreshCw className={loading ? 'abdm-spin' : ''} /> {loading ? 'Refreshing...' : 'Refresh Telemetry'}
                    </button>
                )}
            </div>

            {error && (
                <div style={{ padding: 10, borderRadius: 8, background: '#fef2f2', border: '1px solid #fca5a5', color: '#991b1b', fontSize: 12, marginBottom: 12 }}>
                    <strong>Monitoring Load Error:</strong> {error}
                </div>
            )}

            {!mon && !loading && !error && (
                <div style={{ padding: 12, borderRadius: 8, background: '#f8fafc', border: '1px dashed #cbd5e1', color: '#64748b', fontSize: 12 }}>
                    Monitoring telemetry not available yet.
                </div>
            )}

            {mon && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {/* Service Health vs External Gateway Reachability */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 }}>
                        <div style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: 12, background: '#f8fafc' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                                <span style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                    <FiServer color="#2563eb" /> Local HMS Process
                                </span>
                                <span
                                    className="abdm-badge"
                                    style={{
                                        background: localHealthy ? '#ecfdf5' : '#fffbeb',
                                        color: localHealthy ? '#166534' : '#92400e',
                                        border: `1px solid ${localHealthy ? '#86efac' : '#fcd34d'}`,
                                        fontSize: 10,
                                    }}
                                >
                                    {localHealthy ? 'Healthy' : 'Degraded'}
                                </span>
                            </div>
                            <div style={{ fontSize: 11, color: '#475569' }}>
                                Local runtime telemetry collector active
                                {typeof mon.uptimeSeconds === 'number' ? ` • Uptime ${mon.uptimeSeconds}s` : ''}
                            </div>
                        </div>

                        <div
                            data-testid="abdm-gateway-reachability-card"
                            style={{ border: `1px solid ${gatewayMeta.border}`, borderRadius: 8, padding: 12, background: '#ffffff' }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                                <span style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                    <FiShield color="#2563eb" /> External ABDM Gateway
                                </span>
                                <span
                                    className="abdm-badge"
                                    style={{
                                        background: gatewayMeta.bg,
                                        color: gatewayMeta.color,
                                        border: `1px solid ${gatewayMeta.border}`,
                                        fontSize: 10,
                                    }}
                                >
                                    {gatewayMeta.label}
                                </span>
                            </div>
                            <div style={{ fontSize: 11, color: '#334155', marginBottom: 3 }}>
                                Last Successful Gateway Check: <strong>{formatTs(gateway?.lastSuccessfulGatewayCheckAt)}</strong>
                            </div>
                            {isPlatform && gateway?.reason && (
                                <div style={{ fontSize: 11, color: '#64748b' }}>{gateway.reason}</div>
                            )}
                        </div>
                    </div>

                    {/* M1 / M2 / M3 / Bridge Milestone Health */}
                    <div>
                        <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', marginBottom: 8 }}>
                            Per-Milestone Operational Status
                        </div>
                        <div
                            data-testid="abdm-milestone-health-grid"
                            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 }}
                        >
                            {MILESTONE_ORDER.map((mKey) => {
                                const m = milestones[mKey] || { milestone: mKey, status: 'IDLE', enabled: true };
                                const meta = getStatusMeta(m.status);
                                return (
                                    <div
                                        key={mKey}
                                        data-testid={`abdm-milestone-${mKey}`}
                                        style={{
                                            border: `1px solid ${meta.border}`,
                                            borderRadius: 8,
                                            padding: 10,
                                            background: '#ffffff',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: 4,
                                        }}
                                    >
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                                            <span style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                                {renderStatusIcon(m.status)} {MILESTONE_TITLES[mKey] || mKey}
                                            </span>
                                            <span
                                                style={{
                                                    fontSize: 10,
                                                    fontWeight: 700,
                                                    padding: '2px 7px',
                                                    borderRadius: 999,
                                                    background: meta.bg,
                                                    color: meta.color,
                                                    border: `1px solid ${meta.border}`,
                                                }}
                                            >
                                                {meta.label}
                                            </span>
                                        </div>
                                        {isPlatform ? (
                                            <div style={{ fontSize: 11, color: '#475569' }}>
                                                Req: <strong>{m.requestsTotal ?? 0}</strong> • Fail: <strong>{m.failureCount ?? 0}</strong> • Retries: <strong>{m.retryAttempts ?? 0}</strong> • P95: <strong>{m.p95LatencyMs ?? 0}ms</strong>
                                            </div>
                                        ) : (
                                            <div style={{ fontSize: 11, color: '#475569' }}>
                                                {m.anyCircuitOpen ? 'Circuit Protection Active' : (m.enabled === false ? 'Module Disabled' : 'Normal Protection')}
                                            </div>
                                        )}
                                        <div style={{ fontSize: 10, color: '#64748b' }}>
                                            Last OK: {formatTs(m.lastSuccessAt)}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* Tenant Operational Counts (safe non-clinical facility metrics) */}
                    {opCounts && (
                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10 }}>
                            <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', marginBottom: 8 }}>
                                {isPlatform && monitoringData?.facilityScope
                                    ? `Facility Operational Activity — ${monitoringData.facilityScope.facilityName}`
                                    : (isPlatform ? 'Platform Operational Activity Counts' : 'Your Facility Operational Counts (Non-Clinical)')}
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8, fontSize: 11 }}>
                                <div style={{ background: '#fff', padding: 8, borderRadius: 6, border: '1px solid #e2e8f0' }}>
                                    <div style={{ color: '#64748b' }}>Scan &amp; Share</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                        {opCounts.scanShareProcessed ?? 0} OK / {opCounts.scanSharePending ?? 0} Pend / {opCounts.scanShareFailed ?? 0} Fail
                                    </div>
                                </div>
                                <div style={{ background: '#fff', padding: 8, borderRadius: 6, border: '1px solid #e2e8f0' }}>
                                    <div style={{ color: '#64748b' }}>M1 Pending Reviews</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{opCounts.pendingReviews ?? 0}</div>
                                </div>
                                <div style={{ background: '#fff', padding: 8, borderRadius: 6, border: '1px solid #e2e8f0' }}>
                                    <div style={{ color: '#64748b' }}>M3 Consent / HI Req</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                        {opCounts.m3ConsentRequests ?? 0} Consents • {opCounts.m3HealthInfoRequests ?? 0} HI
                                    </div>
                                </div>
                                <div style={{ background: '#fff', padding: 8, borderRadius: 6, border: '1px solid #e2e8f0' }}>
                                    <div style={{ color: '#64748b' }}>M3 Retrieved Bundles</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{opCounts.m3RetrievedRecords ?? 0}</div>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Platform Super Admin Deep Resilience Telemetry */}
                    {isPlatform && totals && (
                        <>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                                <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10, fontSize: 12 }}>
                                    <div style={{ color: '#64748b', fontSize: 11 }}>Circuit Breakers</div>
                                    <div style={{ fontWeight: 700, color: cbSummary?.open > 0 ? '#dc2626' : '#0f172a', marginTop: 2 }}>
                                        {cbSummary?.open ?? 0} Open • {cbSummary?.halfOpen ?? 0} Half-Open • {cbSummary?.closed ?? 0} Closed
                                    </div>
                                    <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>
                                        Trips: {cbSummary?.totalTrips ?? 0} • Blocked: {cbSummary?.totalRejected ?? 0}
                                    </div>
                                </div>

                                <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10, fontSize: 12 }}>
                                    <div style={{ color: '#64748b', fontSize: 11 }}>Retries &amp; Budgets</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a', marginTop: 2 }}>
                                        {totals.retryAttempts ?? 0} Retries • {totals.retryExhausted ?? 0} Exhausted
                                    </div>
                                    <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>
                                        Requests: {totals.requests ?? 0} (OK {totals.succeeded ?? 0} / Fail {totals.failed ?? 0})
                                    </div>
                                </div>

                                <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10, fontSize: 12 }}>
                                    <div style={{ color: '#64748b', fontSize: 11 }}>Timeouts &amp; Connections</div>
                                    <div style={{ fontWeight: 700, color: (totals.timeoutCount || totals.connectionFailureCount) ? '#b45309' : '#0f172a', marginTop: 2 }}>
                                        {totals.timeoutCount ?? 0} Timeouts • {totals.connectionFailureCount ?? 0} Net Fails
                                    </div>
                                    <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>
                                        Connect TO: {totals.connectTimeoutCount ?? 0} • Resp TO: {totals.responseTimeoutCount ?? 0}
                                    </div>
                                </div>

                                <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10, fontSize: 12 }}>
                                    <div style={{ color: '#64748b', fontSize: 11 }}>Bulkheads &amp; Rate Control</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a', marginTop: 2 }}>
                                        Active {bhSummary?.totalActive ?? 0} / Q {bhSummary?.totalQueued ?? 0}
                                    </div>
                                    <div style={{ fontSize: 10, color: '#64748b', marginTop: 2 }}>
                                        Rate Rejects: {(rlSummary?.totalRejectedLocal ?? 0) + (rlSummary?.totalRejectedCooldown ?? 0)} • Cooldowns: {rlSummary?.activeCooldownCount ?? 0}
                                    </div>
                                </div>
                            </div>

                            {cbItems.some((c) => c.state !== 'CLOSED' || (c.tripCount || 0) > 0) && (
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 11 }}>
                                    <strong style={{ color: '#334155' }}>Circuit Attention:</strong>
                                    {cbItems
                                        .filter((c) => c.state !== 'CLOSED' || (c.tripCount || 0) > 0)
                                        .slice(0, 12)
                                        .map((c) => (
                                            <span
                                                key={`${c.source}-${c.key}`}
                                                style={{
                                                    padding: '2px 8px',
                                                    borderRadius: 999,
                                                    fontFamily: 'monospace',
                                                    background: c.state === 'OPEN' ? '#fef2f2' : (c.state === 'HALF_OPEN' ? '#fffbeb' : '#f1f5f9'),
                                                    color: c.state === 'OPEN' ? '#991b1b' : (c.state === 'HALF_OPEN' ? '#92400e' : '#334155'),
                                                    border: `1px solid ${c.state === 'OPEN' ? '#fca5a5' : '#cbd5e1'}`,
                                                }}
                                            >
                                                {c.key}: {c.state} (trips={c.tripCount})
                                            </span>
                                        ))}
                                </div>
                            )}

                            {activeGroups.length > 0 && (
                                <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: 8 }}>
                                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                                        <thead>
                                            <tr style={{ background: '#f8fafc', color: '#475569', textAlign: 'left' }}>
                                                <th style={{ padding: '7px 10px' }}>Operation Group</th>
                                                <th style={{ padding: '7px 10px' }}>Milestone</th>
                                                <th style={{ padding: '7px 10px' }}>Requests</th>
                                                <th style={{ padding: '7px 10px' }}>Retries</th>
                                                <th style={{ padding: '7px 10px' }}>Timeouts / Net</th>
                                                <th style={{ padding: '7px 10px' }}>Latency (Avg / P95)</th>
                                                <th style={{ padding: '7px 10px' }}>Last Error</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {activeGroups.slice(0, 16).map((g) => (
                                                <tr key={g.operationGroup} style={{ borderTop: '1px solid #e2e8f0' }}>
                                                    <td style={{ padding: '6px 10px', fontFamily: 'monospace', fontWeight: 600 }}>{g.operationGroup}</td>
                                                    <td style={{ padding: '6px 10px' }}>{g.milestone}</td>
                                                    <td style={{ padding: '6px 10px' }}>
                                                        {g.requests.total} ({g.requests.succeeded} ok / {g.requests.failed} fail)
                                                    </td>
                                                    <td style={{ padding: '6px 10px' }}>
                                                        {g.retries.attempts} ({g.retries.exhausted} exh)
                                                    </td>
                                                    <td style={{ padding: '6px 10px' }}>
                                                        {g.failures.timeout} TO / {g.failures.connectionFailure} Net
                                                    </td>
                                                    <td style={{ padding: '6px 10px' }}>
                                                        {g.latency?.count ? `${g.latency.avgMs}ms / ${g.latency.p95Ms}ms` : '—'}
                                                    </td>
                                                    <td style={{ padding: '6px 10px', fontFamily: 'monospace', color: g.lastErrorCode ? '#991b1b' : '#64748b' }}>
                                                        {g.lastErrorCode || '—'}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            <div>
                                <div style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', marginBottom: 6 }}>
                                    Recent Sanitized Technical Events ({recentEvents.length})
                                </div>
                                {recentEvents.length === 0 ? (
                                    <div style={{ fontSize: 11, color: '#64748b', padding: 8, background: '#f8fafc', borderRadius: 6, border: '1px solid #e2e8f0' }}>
                                        No resilience warning, retry, or circuit events recorded in the current window.
                                    </div>
                                ) : (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                                        {recentEvents.slice(0, 15).map((ev, idx) => {
                                            const sev = SEVERITY_STYLE[ev.severity] || SEVERITY_STYLE.INFO;
                                            return (
                                                <div
                                                    key={`${ev.timestamp}-${idx}`}
                                                    style={{
                                                        padding: '6px 10px',
                                                        borderRadius: 6,
                                                        background: sev.bg,
                                                        border: `1px solid ${sev.border}`,
                                                        color: sev.color,
                                                        fontSize: 11,
                                                    }}
                                                >
                                                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                                                        <span>
                                                            <strong>[{ev.type}]</strong> {ev.milestone} / <code>{ev.operationGroup}</code>
                                                            {ev.code ? ` • ${ev.code}` : ''}
                                                        </span>
                                                        <span style={{ fontSize: 10 }}>{formatTs(ev.timestamp)}</span>
                                                    </div>
                                                    {ev.message && (
                                                        <div style={{ marginTop: 2 }}>{ev.message}</div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        </>
                    )}
                </div>
            )}
        </div>
    );
};

export default AbdmResilienceMonitoringSection;
