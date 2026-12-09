import React, { useEffect, useState } from 'react';
import { abdmPhase3API } from '../../utils/abdmApi';
import toast from 'react-hot-toast';
import {
    FiShield,
    FiRefreshCw,
    FiCheckCircle,
    FiAlertTriangle,
    FiXCircle,
    FiServer,
    FiDatabase,
    FiLink,
} from 'react-icons/fi';
import './AbdmSection.css';

const HEALTH_STYLE = {
    READY: { bg: '#ecfdf5', color: '#047857', border: '#a7f3d0', label: 'Ready for Live ABDM Traffic' },
    CONFIGURATION_PENDING: { bg: '#fffbeb', color: '#b45309', border: '#fde68a', label: 'External Configuration Pending' },
    BLOCKED: { bg: '#fef2f2', color: '#dc2626', border: '#fecaca', label: 'Readiness Blocked (Action Required)' },
};

const StatusPill = ({ ok, okLabel = 'Ready', badLabel = 'Pending' }) => (
    <span
        style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            padding: '3px 10px',
            borderRadius: '999px',
            fontSize: '0.76rem',
            fontWeight: 700,
            background: ok ? '#ecfdf5' : '#fffbeb',
            color: ok ? '#047857' : '#b45309',
            border: `1px solid ${ok ? '#a7f3d0' : '#fde68a'}`,
        }}
    >
        {ok ? <FiCheckCircle /> : <FiAlertTriangle />}
        {ok ? okLabel : badLabel}
    </span>
);

/**
 * Compact Operational Readiness & ABDM Bridge Administration Panel.
 * Supports:
 *  - mode="platform" (Central Admin / Super Admin)
 *  - mode="hospital" | "clinic" (Hospital / Simple Clinic Admin)
 * Never exposes secrets, tokens, Aadhaar, or raw PII.
 */
const AbdmReadinessPanel = ({ mode = 'platform', hospitals = [] }) => {
    const isPlatform = mode === 'platform';
    const [loading, setLoading] = useState(false);
    const [actionLoading, setActionLoading] = useState(false);
    const [data, setData] = useState(null);
    const [errorMessage, setErrorMessage] = useState('');
    const [probeResult, setProbeResult] = useState(null);
    const [hipHospitalId, setHipHospitalId] = useState('');
    const [hipIdInput, setHipIdInput] = useState('');

    const fetchReadinessData = async () => {
        return isPlatform
            ? abdmPhase3API.getPlatformBridgeConfig()
            : abdmPhase3API.getFacilityBridgeStatus();
    };

    const loadReadiness = async () => {
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await fetchReadinessData();
            if (res?.success) setData(res);
        } catch (err) {
            setErrorMessage(err?.response?.data?.message || err?.message || 'Could not load ABDM readiness status');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        let active = true;
        Promise.resolve().then(async () => {
            if (!active) return;
            setLoading(true);
            setErrorMessage('');
            try {
                const res = await (isPlatform
                    ? abdmPhase3API.getPlatformBridgeConfig()
                    : abdmPhase3API.getFacilityBridgeStatus());
                if (active && res?.success) setData(res);
            } catch (err) {
                if (active) {
                    setErrorMessage(err?.response?.data?.message || err?.message || 'Could not load ABDM readiness status');
                }
            } finally {
                if (active) setLoading(false);
            }
        });
        return () => { active = false; };
    }, [isPlatform]);

    const handleProbeBridge = async () => {
        setActionLoading(true);
        setProbeResult(null);
        try {
            const res = await abdmPhase3API.probeBridgeUrl();
            setProbeResult(res?.probe || null);
            if (res?.probe?.reachesCallbackHandler) {
                toast.success('Public ABDM callback bridge reached Medical365 callback handler!');
            } else {
                toast.error(res?.probe?.hint || 'Bridge probe did not reach callback handler');
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Bridge probe failed');
        } finally {
            setActionLoading(false);
        }
    };

    const handleRegisterBridgeUrl = async (skipProbe = false) => {
        setActionLoading(true);
        try {
            const res = await abdmPhase3API.registerBridgeUrl({ skipProbe });
            toast.success(res?.message || 'Bridge URL registered with ABDM Gateway');
            await loadReadiness();
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Bridge URL registration failed');
        } finally {
            setActionLoading(false);
        }
    };

    const handleAssignHip = async (e) => {
        e.preventDefault();
        if (!hipHospitalId || !hipIdInput.trim()) {
            toast.error('Select a facility and enter a valid HIP ID');
            return;
        }
        setActionLoading(true);
        try {
            const res = await abdmPhase3API.registerHospitalHip(hipHospitalId, { hipId: hipIdInput.trim() });
            if (res?.success) {
                toast.success(`Assigned HIP ID ${res.hipId} cleanly`);
                setHipIdInput('');
                await loadReadiness();
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to register facility HIP ID');
        } finally {
            setActionLoading(false);
        }
    };

    const readiness = data?.readiness || {};
    const health = HEALTH_STYLE[readiness.healthStatus] || HEALTH_STYLE.CONFIGURATION_PENDING;
    const dbIdx = readiness.databaseIndexes || {};
    const redisInfo = readiness.redisReadiness || {};
    const cbStats = readiness.callbacks?.inMemoryStats || null;
    const lastInbox = readiness.callbacks?.lastInboxCallback || null;
    const mon = readiness.monitoring || {};

    return (
        <div className="abdm-card" style={{ marginBottom: '20px' }}>
            <div className="abdm-card-header">
                <div className="abdm-title-row">
                    <div className="abdm-icon-shield">
                        <FiShield />
                    </div>
                    <div>
                        <h3 className="abdm-heading">
                            ABDM HIE-CM v3 Operational Readiness {isPlatform ? '(Platform Bridge & Compliance)' : '(Facility Status)'}
                        </h3>
                        <p className="abdm-subheading">
                            Entity: <strong>{readiness.entityType || 'PRIVATE'}</strong> · Environment:{' '}
                            <strong>{String(readiness.env || data?.environment || 'sandbox').toUpperCase()}</strong>
                            {!isPlatform && data?.hospital && (
                                <>
                                    {' '}· Facility: <strong>{data.hospital}</strong> ({data.clinicType === 'clinic' ? 'Simple Clinic' : 'Hospital'})
                                </>
                            )}
                        </p>
                    </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span
                        style={{
                            padding: '5px 12px',
                            borderRadius: '999px',
                            fontSize: '0.78rem',
                            fontWeight: 700,
                            background: health.bg,
                            color: health.color,
                            border: `1px solid ${health.border}`,
                        }}
                    >
                        {health.label}
                    </span>
                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={loadReadiness} disabled={loading}>
                        <FiRefreshCw /> {loading ? 'Checking...' : 'Refresh'}
                    </button>
                </div>
            </div>

            {errorMessage && (
                <div className="abdm-alert-box abdm-alert-warning" style={{ marginBottom: '12px' }}>
                    {errorMessage}
                </div>
            )}

            <div
                style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: '10px',
                    marginBottom: '14px',
                }}
            >
                <div className="abdm-field-box">
                    <span className="abdm-field-label">Client Credentials</span>
                    <div style={{ marginTop: '4px' }}>
                        <StatusPill ok={Boolean(readiness.configured || data?.isConfigured)} okLabel="Configured" badLabel="Missing" />
                    </div>
                    {isPlatform && data?.clientId && (
                        <small style={{ color: '#64748b', marginTop: '4px', display: 'block' }}>Client: {data.clientId}</small>
                    )}
                </div>

                {!isPlatform && (
                    <div className="abdm-field-box">
                        <span className="abdm-field-label">Facility HIP Registration</span>
                        <div style={{ marginTop: '4px' }}>
                            <StatusPill ok={Boolean(data?.enabled && data?.hipId)} okLabel={`HIP: ${data?.hipId}`} badLabel="Not Assigned" />
                        </div>
                        <small style={{ color: '#64748b', marginTop: '4px', display: 'block' }}>
                            Scan & Share Counter: {data?.scanShareReady ? 'Enabled' : 'Waiting for HIP ID'}
                        </small>
                    </div>
                )}

                <div className="abdm-field-box">
                    <span className="abdm-field-label">Token Encryption (AES-256-GCM)</span>
                    <div style={{ marginTop: '4px' }}>
                        <StatusPill ok={Boolean(readiness.tokenEncryptionReady)} okLabel="Key Validated" badLabel="Key Missing" />
                    </div>
                    <small style={{ color: '#64748b', marginTop: '4px', display: 'block' }}>
                        Protects temporary X-token & R-token vault
                    </small>
                </div>

                <div className="abdm-field-box">
                    <span className="abdm-field-label"><FiDatabase style={{ marginRight: '4px' }} /> MongoDB ABHA Indexes</span>
                    <div style={{ marginTop: '4px' }}>
                        <StatusPill ok={Boolean(dbIdx.ready)} okLabel="Partial Unique Ready" badLabel={dbIdx.checked ? 'Migration Needed' : 'Not Checked'} />
                    </div>
                    <small style={{ color: '#64748b', marginTop: '4px', display: 'block' }}>
                        {dbIdx.checked
                            ? `User: ${dbIdx.user?.compliantCount || 0}/2 · Clinic: ${dbIdx.clinicPatient?.compliantCount || 0}/2`
                            : (dbIdx.reason || 'Run dry-run index audit')}
                    </small>
                </div>

                <div className="abdm-field-box">
                    <span className="abdm-field-label"><FiServer style={{ marginRight: '4px' }} /> Redis & Rate Limiting</span>
                    <div style={{ marginTop: '4px' }}>
                        <StatusPill
                            ok={Boolean(redisInfo.sharedStoreActive || !redisInfo.multiInstanceMode)}
                            okLabel={redisInfo.sharedStoreActive ? 'Shared Store Active' : 'Single-Instance OK'}
                            badLabel="Shared Store Required"
                        />
                    </div>
                    <small style={{ color: '#64748b', marginTop: '4px', display: 'block' }}>
                        {redisInfo.configured ? 'Redis/Shared URL configured' : 'Single-instance MemoryStore fallback'}
                    </small>
                </div>

                <div className="abdm-field-box">
                    <span className="abdm-field-label"><FiLink style={{ marginRight: '4px' }} /> Callback & JWKS Security</span>
                    <div style={{ marginTop: '4px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <StatusPill
                            ok={Boolean(readiness.httpsBridge)}
                            okLabel="HTTPS Bridge"
                            badLabel={readiness.bridgeUrlConfigured ? 'Invalid Bridge URL' : 'Bridge URL Unset'}
                        />
                        <StatusPill
                            ok={Boolean(readiness.callbackVerificationReady)}
                            okLabel="JWKS Active"
                            badLabel={readiness.jwksConfigured && readiness.jwksValid === false ? 'JWKS Invalid' : 'JWKS Pending'}
                        />
                    </div>
                </div>

                <div className="abdm-field-box">
                    <span className="abdm-field-label">Outbound Policy & Readiness</span>
                    <div style={{ marginTop: '4px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <StatusPill
                            ok={!readiness.outboundGuardBlocked}
                            okLabel="Outbound Allowed"
                            badLabel="Outbound Blocked"
                        />
                        <StatusPill
                            ok={Boolean(readiness.env === 'sandbox' ? readiness.sandboxReady : readiness.readyForLiveTraffic)}
                            okLabel={readiness.env === 'sandbox' ? 'Sandbox Ready' : 'Live Ready'}
                            badLabel={readiness.configReady ? 'Config Ready (Blocked)' : 'Config Incomplete'}
                        />
                    </div>
                    <small style={{ color: '#64748b', display: 'block', marginTop: '4px' }}>
                        Guard: {readiness.outboundGuardMode || 'unknown'} · Live Traffic: {readiness.readyForLiveTraffic ? 'Yes' : 'No'}
                    </small>
                </div>

                <div className="abdm-field-box">
                    <span className="abdm-field-label">Last Inbound Callback</span>
                    <div style={{ marginTop: '4px', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>
                        {lastInbox
                            ? `${lastInbox.status} · ${lastInbox.path}`
                            : (cbStats?.lastEvent ? `${cbStats.lastEvent.type} (${cbStats.lastEvent.httpStatus})` : 'No callbacks received yet')}
                    </div>
                    <small style={{ color: '#64748b', display: 'block', marginTop: '2px' }}>
                        {lastInbox?.at ? new Date(lastInbox.at).toLocaleString() : (cbStats ? `Accepted: ${cbStats.totalAccepted} · Rejected: ${cbStats.totalRejected}` : 'Awaiting first gateway event')}
                    </small>
                </div>
            </div>

            <div className="abdm-field-box" style={{ marginBottom: '12px', background: '#f8fafc' }}>
                <span className="abdm-field-label">Monitoring & Compliance Counters (Non-PII)</span>
                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginTop: '6px', fontSize: '0.83rem', color: '#334155' }}>
                    <span>Consent Grants: <strong>{mon.consentGrants ?? 0}</strong></span>
                    <span>Consent Withdrawals: <strong>{mon.consentWithdrawals ?? 0}</strong></span>
                    <span>Pending Identity Reviews: <strong>{mon.pendingReviews ?? 0}</strong></span>
                    <span>Scan & Share Processed: <strong>{mon.scanShareProcessed ?? 0}</strong></span>
                    <span>Scan & Share Review Queue: <strong>{mon.scanShareManualReview ?? 0}</strong></span>
                    <span>Scan & Share Failed: <strong>{mon.scanShareFailed ?? 0}</strong></span>
                </div>
            </div>

            {((Array.isArray(readiness.blockers) && readiness.blockers.length > 0) ||
                (Array.isArray(readiness.pendingExternal) && readiness.pendingExternal.length > 0)) && (
                <div className="abdm-alert-box abdm-alert-warning" style={{ marginBottom: '12px' }}>
                    <strong>Setup Checklist Before Live Certification:</strong>
                    <ul style={{ margin: '6px 0 0 18px', padding: 0, fontSize: '0.82rem' }}>
                        {(readiness.blockers || []).map((b, i) => (
                            <li key={`b-${i}`}><FiXCircle style={{ marginRight: '4px' }} /> {b}</li>
                        ))}
                        {(readiness.pendingExternal || []).map((p, i) => (
                            <li key={`p-${i}`}>{p}</li>
                        ))}
                    </ul>
                </div>
            )}

            {isPlatform && (
                <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '12px', marginTop: '8px' }}>
                    <div className="abdm-action-row" style={{ marginTop: 0, marginBottom: '12px' }}>
                        <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleProbeBridge} disabled={actionLoading}>
                            Probe Callback Handler
                        </button>
                        <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={() => handleRegisterBridgeUrl(false)} disabled={actionLoading}>
                            Register Bridge URL with ABDM
                        </button>
                    </div>

                    {probeResult && (
                        <div className={`abdm-alert-box ${probeResult.reachesCallbackHandler ? 'abdm-alert-info' : 'abdm-alert-warning'}`} style={{ marginBottom: '12px' }}>
                            <strong>Probe Result:</strong> HTTP {probeResult.status ?? 'N/A'} — {probeResult.hint}
                        </div>
                    )}

                    {Array.isArray(hospitals) && hospitals.length > 0 && (
                        <form onSubmit={handleAssignHip} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                            <select
                                className="abdm-input"
                                style={{ maxWidth: '280px' }}
                                value={hipHospitalId}
                                onChange={(e) => setHipHospitalId(e.target.value)}
                            >
                                <option value="">Select Hospital or Simple Clinic...</option>
                                {hospitals.map((h) => (
                                    <option key={h._id} value={h._id}>
                                        {h.name} ({h.clinicType === 'clinic' ? 'Clinic' : 'Hospital'}{h.abdm?.hipId ? ` · HIP: ${h.abdm.hipId}` : ''})
                                    </option>
                                ))}
                            </select>
                            <input
                                type="text"
                                className="abdm-input"
                                style={{ maxWidth: '220px' }}
                                placeholder="Facility HIP ID (e.g. M365_HOSP_1)"
                                value={hipIdInput}
                                onChange={(e) => setHipIdInput(e.target.value)}
                            />
                            <button type="submit" className="abdm-btn abdm-btn-secondary abdm-btn-sm" disabled={actionLoading}>
                                Assign & Register HIP ID
                            </button>
                        </form>
                    )}
                </div>
            )}
        </div>
    );
};

export default AbdmReadinessPanel;
