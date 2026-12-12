import React, { useState, useEffect } from 'react';
import {
    FiAlertTriangle,
    FiCheckCircle,
    FiXCircle,
    FiShield,
    FiLock,
    FiServer,
} from 'react-icons/fi';
import * as abdmApi from '../../../utils/abdmApi';

const AbdmHiuConfigPanel = ({
    readiness = null,
    m3Status = null,
    isHospitalAdmin = false,
    isPlatformAdmin = false,
    selectedHospitalId = '',
}) => {
    const [bridgeStatus, setBridgeStatus] = useState(null);
    const [bridgeError, setBridgeError] = useState('');

    useEffect(() => {
        if (!abdmApi?.abdmPhase3API) return undefined;
        let cancelled = false;

        if (isPlatformAdmin && selectedHospitalId && abdmApi.abdmPhase3API.getPlatformHospitalBridgeStatus) {
            abdmApi.abdmPhase3API.getPlatformHospitalBridgeStatus(selectedHospitalId)
                .then((res) => {
                    if (!cancelled && res?.success) {
                        setBridgeError('');
                        setBridgeStatus(res.data || res);
                    }
                })
                .catch((err) => {
                    if (!cancelled) {
                        setBridgeStatus(null);
                        setBridgeError(err?.response?.data?.message || 'Selected facility bridge summary unavailable');
                    }
                });
            return () => { cancelled = true; };
        }

        if (isHospitalAdmin && !isPlatformAdmin && abdmApi.abdmPhase3API.getFacilityBridgeStatus) {
            abdmApi.abdmPhase3API.getFacilityBridgeStatus()
                .then((res) => {
                    if (!cancelled && res?.success) {
                        setBridgeError('');
                        setBridgeStatus(res.data || res);
                    }
                })
                .catch((err) => {
                    if (!cancelled) {
                        setBridgeStatus(null);
                        setBridgeError(err?.response?.data?.message || 'Facility bridge summary unavailable');
                    }
                });
            return () => { cancelled = true; };
        }

        return undefined;
    }, [isHospitalAdmin, isPlatformAdmin, selectedHospitalId]);

    const visibleBridgeStatus = (isPlatformAdmin && selectedHospitalId) || (isHospitalAdmin && !isPlatformAdmin)
        ? bridgeStatus
        : null;
    const effectiveReport = readiness || m3Status || null;
    const prereqEntries = effectiveReport?.prerequisiteChecks
        ? Object.values(effectiveReport.prerequisiteChecks)
        : [];
    const remediationList = Array.isArray(effectiveReport?.remediation) ? effectiveReport.remediation : [];

    return (
        <div className="abdm-m3-list" data-testid="abdm-hiu-config-panel">
            <div className="abdm-m3-banner abdm-m3-banner-info">
                <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                <span>
                    <strong>Read-Only Governance Configuration:</strong> HIU identifiers, Fidelius Wei25519 keys, Gateway JWKS, and peer data-push trust are controlled server-side. Secrets and private keys are never exposed to the browser.
                </span>
            </div>

            {!effectiveReport ? (
                <div className="abdm-m3-empty">M3 readiness configuration unavailable for this session.</div>
            ) : (
                <div className="abdm-m3-card">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <strong style={{ fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <FiServer /> M3 HIU Runtime &amp; Security Readiness
                        </strong>
                        <span className={`abdm-m3-badge ${effectiveReport.readyForLiveHiuTraffic ? 'abdm-m3-badge-granted' : (effectiveReport.runtimeActive ? 'abdm-m3-badge-warn' : 'abdm-m3-badge-danger')}`}>
                            {effectiveReport.readyForLiveHiuTraffic
                                ? <><FiCheckCircle /> Ready for Live HIU Traffic</>
                                : effectiveReport.runtimeActive
                                    ? <><FiAlertTriangle /> Gate Restricted</>
                                    : <><FiXCircle /> M3 Runtime Disabled</>}
                        </span>
                    </div>

                    <div className="abdm-m3-meta-grid">
                        <div className="abdm-m3-meta-cell">
                            <span className="abdm-m3-meta-label">ABDM_M3_ENABLED Runtime</span>
                            <span className="abdm-m3-meta-val">
                                {effectiveReport.runtimeActive ? (effectiveReport.enabled ? 'ENABLED (Explicit)' : 'ACTIVE (Test Mode)') : 'DISABLED'}
                            </span>
                        </div>
                        <div className="abdm-m3-meta-cell">
                            <span className="abdm-m3-meta-label">M3 Environment</span>
                            <span className="abdm-m3-meta-val">{String(effectiveReport.env || 'sandbox').toUpperCase()}</span>
                        </div>
                        <div className="abdm-m3-meta-cell">
                            <span className="abdm-m3-meta-label">Facility HIU Scope</span>
                            <span className="abdm-m3-meta-val">
                                {effectiveReport.hiuIdConfigured ? `Configured (${effectiveReport.hiuIdSource || 'tenant'})` : 'Not Registered'}
                            </span>
                        </div>
                        <div className="abdm-m3-meta-cell">
                            <span className="abdm-m3-meta-label">Fidelius Interop (M3-E)</span>
                            <span className="abdm-m3-meta-val">{effectiveReport.fideliusInteropVerified ? 'VERIFIED' : 'BLOCKED'}</span>
                        </div>
                        <div className="abdm-m3-meta-cell">
                            <span className="abdm-m3-meta-label">Peer Data Push Trust</span>
                            <span className="abdm-m3-meta-val">
                                {effectiveReport.dataPushAuthConfigured ? 'JWT / JWKS Verified' : 'Unconfigured'}
                            </span>
                        </div>
                        <div className="abdm-m3-meta-cell">
                            <span className="abdm-m3-meta-label">Outbound Safety Guard</span>
                            <span className="abdm-m3-meta-val">
                                {effectiveReport.outboundGuardBlocked ? 'Blocked (Safe Offline Mode)' : 'Permitted'}
                            </span>
                        </div>
                    </div>

                    {prereqEntries.length > 0 && (
                        <div style={{ marginTop: 12 }}>
                            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#0f172a', marginBottom: 8 }}>
                                M3 Prerequisite Checklist
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
                                {prereqEntries.map((item) => (
                                    <div
                                        key={item.key}
                                        style={{
                                            padding: '8px 10px',
                                            borderRadius: 8,
                                            border: `1px solid ${item.status === 'PASS' ? '#86efac' : (item.status === 'WARN' ? '#fcd34d' : '#fca5a5')}`,
                                            background: item.status === 'PASS' ? '#f0fdf4' : (item.status === 'WARN' ? '#fffbeb' : '#fef2f2'),
                                            fontSize: '0.78rem',
                                        }}
                                    >
                                        <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5, marginBottom: 3 }}>
                                            {item.status === 'PASS' ? <FiCheckCircle color="#16a34a" /> : (item.status === 'WARN' ? <FiAlertTriangle color="#d97706" /> : <FiXCircle color="#dc2626" />)}
                                            <span>{item.label}</span>
                                        </div>
                                        <div style={{ color: '#334155' }}>{item.detail}</div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {Array.isArray(effectiveReport.blockers) && effectiveReport.blockers.length > 0 && (
                        <div className="abdm-m3-banner abdm-m3-banner-warn" style={{ marginTop: 10 }}>
                            <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>Active Blockers / External Dependencies:</strong> {effectiveReport.blockers.join(' • ')}
                            </div>
                        </div>
                    )}

                    {remediationList.length > 0 && (
                        <div className="abdm-m3-banner abdm-m3-banner-info" style={{ marginTop: 10 }}>
                            <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>Required Configuration Remediation:</strong>
                                <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                                    {remediationList.map((msg, idx) => (
                                        <li key={idx}>{msg}</li>
                                    ))}
                                </ul>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {(isHospitalAdmin || (isPlatformAdmin && selectedHospitalId)) && (
                <div className="abdm-m3-card abdm-m3-card-muted">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                        <strong style={{ fontSize: '0.88rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <FiShield /> Facility Bridge Registration Status
                        </strong>
                    </div>
                    {bridgeError && (
                        <div style={{ fontSize: '0.78rem', color: '#b45309' }}>{bridgeError}</div>
                    )}
                    {visibleBridgeStatus ? (
                        <div className="abdm-m3-meta-grid" style={{ margin: 0 }}>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Facility Name</span>
                                <span className="abdm-m3-meta-val">{visibleBridgeStatus.facilityName || visibleBridgeStatus.hospital || '—'}</span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Bridge Environment</span>
                                <span className="abdm-m3-meta-val">{visibleBridgeStatus.environment || visibleBridgeStatus.readiness?.env || 'sandbox'}</span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Registration Status</span>
                                <span className="abdm-m3-meta-val">{visibleBridgeStatus.registrationStatus || (visibleBridgeStatus.hipId ? 'REGISTERED' : 'NOT_REGISTERED')}</span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Registered HIP ID</span>
                                <span className="abdm-m3-meta-val abdm-m3-mono">{visibleBridgeStatus.hipId || 'Not Assigned'}</span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Registered HIU ID</span>
                                <span className="abdm-m3-meta-val abdm-m3-mono">{visibleBridgeStatus.hiuId || (effectiveReport?.hiuIdConfigured ? `Configured (${effectiveReport.hiuIdSource})` : 'Not Configured')}</span>
                            </div>
                        </div>
                    ) : !bridgeError ? (
                        <div style={{ fontSize: '0.78rem', color: '#64748b' }}>Loading facility bridge status...</div>
                    ) : null}
                </div>
            )}
        </div>
    );
};

export default AbdmHiuConfigPanel;
