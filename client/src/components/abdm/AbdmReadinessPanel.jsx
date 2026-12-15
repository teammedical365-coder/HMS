import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
    FiShield,
    FiCheckCircle,
    FiAlertTriangle,
    FiXCircle,
    FiRefreshCw,
    FiSearch,
    FiServer,
    FiClock,
    FiLock,
    FiExternalLink,
    FiInfo,
    FiDatabase,
} from 'react-icons/fi';
import { abdmPhase3API } from '../../utils/abdmApi';
import { toast } from '../../utils/confirmToast';
import AbdmResilienceMonitoringSection from './AbdmResilienceMonitoringSection';
import './AbdmSection.css';

const REGISTRATION_STATUS_META = {
    REGISTERED: { label: 'Registered', bg: '#dcfce7', color: '#166534', border: '#86efac' },
    PENDING: { label: 'Registration Pending', bg: '#fef9c3', color: '#854d0e', border: '#fde047' },
    FAILED: { label: 'Registration Failed', bg: '#fee2e2', color: '#991b1b', border: '#fca5a5' },
    VERIFICATION_REQUIRED: { label: 'Verification Required', bg: '#ffedd5', color: '#9a3412', border: '#fdba74' },
    NOT_REGISTERED: { label: 'Not Registered', bg: '#f1f5f9', color: '#475569', border: '#cbd5e1' },
};

function getRegBadgeStyle(status) {
    const key = String(status || 'NOT_REGISTERED').toUpperCase();
    return REGISTRATION_STATUS_META[key] || REGISTRATION_STATUS_META.NOT_REGISTERED;
}

const CHECK_STATUS_STYLE = {
    PASS: { bg: '#ecfdf5', border: '#86efac', color: '#166534', label: 'Verified' },
    WARN: { bg: '#fffbeb', border: '#fcd34d', color: '#92400e', label: 'Warning' },
    FAIL: { bg: '#fef2f2', border: '#fca5a5', color: '#991b1b', label: 'Action Needed' },
};

const formatTimestamp = (value) => {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
};

/**
 * Derive fallback checks only when talking to legacy readiness responses that omit backend `checks`.
 * Never marks any unverified check as green (`PASS`).
 */
function buildFallbackChecksList(readiness) {
    if (!readiness) return [];
    if (Array.isArray(readiness.checksList) && readiness.checksList.length > 0) {
        return readiness.checksList;
    }
    const baseIndexesReady = Boolean(readiness.databaseIndexes?.checked && readiness.databaseIndexes?.ready);
    const redisConfigured = Boolean(readiness.redisReadiness?.sharedStoreActive || readiness.redisReadiness?.configured);
    const jwksVerified = Boolean(readiness.jwksConfigured && readiness.jwksValid && !readiness.allowUnsignedCallbacks);
    const bridgeVerified = Boolean(readiness.bridgeUrlConfigured && readiness.bridgeUrlValid && readiness.httpsBridge);
    const outboundGuardLabel = readiness.outboundGuardBlocked
        ? 'Blocked (Safe Offline Mode)'
        : (readiness.outboundGuardBlocked === false ? 'Outbound Guard Active' : 'Unknown Guard');

    return [
        {
            key: 'clientCredentials',
            label: 'Client Credentials',
            scope: 'PLATFORM',
            status: readiness.configured ? 'PASS' : 'FAIL',
            ready: Boolean(readiness.configured),
            detail: readiness.configured ? 'ABDM client credentials configured' : 'Missing ABDM_CLIENT_ID / ABDM_CLIENT_SECRET',
            remediation: readiness.configured ? null : 'Set ABDM_CLIENT_ID and ABDM_CLIENT_SECRET in backend configuration.',
        },
        {
            key: 'tokenEncryption',
            label: 'Token Encryption',
            scope: 'PLATFORM',
            status: readiness.tokenEncryptionReady ? 'PASS' : 'FAIL',
            ready: Boolean(readiness.tokenEncryptionReady),
            detail: readiness.tokenEncryptionReady ? 'Token encryption key ready' : 'ABDM_TOKEN_ENCRYPTION_KEY missing or invalid',
            remediation: readiness.tokenEncryptionReady ? null : 'Configure a 64-hex ABDM_TOKEN_ENCRYPTION_KEY on the backend.',
        },
        {
            key: 'callbackUrl',
            label: 'Callback Bridge URL',
            scope: 'PLATFORM',
            status: bridgeVerified ? 'PASS' : 'FAIL',
            ready: bridgeVerified,
            detail: bridgeVerified ? 'HTTPS callback bridge URL validated' : 'ABDM_BRIDGE_URL not configured or invalid',
            remediation: bridgeVerified ? null : 'Configure an HTTPS backend URL in ABDM_BRIDGE_URL.',
        },
        {
            key: 'jwks',
            label: 'Gateway JWKS / JWT Verification',
            scope: 'PLATFORM',
            status: jwksVerified ? 'PASS' : (readiness.allowUnsignedCallbacks ? 'WARN' : 'FAIL'),
            ready: jwksVerified,
            detail: jwksVerified ? 'JWKS signature verification enabled' : 'JWKS verification unconfigured or unsigned bypass enabled',
            remediation: jwksVerified ? null : 'Configure ABDM_JWKS_URL and set ABDM_ALLOW_UNSIGNED_CALLBACKS=false.',
        },
        {
            key: 'mongoIndexes',
            label: 'MongoDB ABHA Indexes',
            scope: 'PLATFORM',
            status: baseIndexesReady ? 'PASS' : 'FAIL',
            ready: baseIndexesReady,
            checkedAt: readiness.databaseIndexes?.checkedAt || null,
            detail: baseIndexesReady ? 'ABHA partial unique indexes verified' : (readiness.databaseIndexes?.reason || 'MongoDB ABHA index check incomplete or failed'),
            remediation: baseIndexesReady ? null : 'Run MongoDB unique ABHA partial index verification.',
        },
        {
            key: 'redisRateLimit',
            label: 'Redis / Rate Limiting',
            scope: 'PLATFORM',
            status: redisConfigured ? 'PASS' : 'WARN',
            ready: redisConfigured,
            checkedAt: readiness.redisReadiness?.checkedAt || null,
            detail: redisConfigured ? 'Distributed Redis store active' : 'Redis not configured — single-instance in-memory rate limit only',
            remediation: redisConfigured ? null : 'Set REDIS_URL for multi-instance shared rate limiting.',
        },
        {
            key: 'outboundPolicy',
            label: 'Outbound Policy Guard',
            scope: 'PLATFORM',
            status: readiness.outboundGuardBlocked === false ? 'PASS' : 'WARN',
            ready: readiness.outboundGuardBlocked === false,
            detail: outboundGuardLabel,
            remediation: readiness.outboundGuardBlocked === false ? null : 'Inspect LOCAL_BLOCK_ABDM_OUTBOUND / ABDM_OUTBOUND_BLOCK.',
        },
        {
            key: 'hipRegistration',
            label: 'HIP Facility Registration',
            scope: 'FACILITY',
            status: 'FAIL',
            ready: false,
            detail: 'Select or inspect facility HIP status',
            remediation: 'Register an official ABDM HIP ID for this facility.',
        },
        {
            key: 'm3Configuration',
            label: 'M3 HIU Configuration',
            scope: 'PLATFORM / FACILITY',
            status: readiness.m3?.runtimeActive ? (readiness.m3?.readyForLiveHiuTraffic ? 'PASS' : 'WARN') : 'FAIL',
            ready: Boolean(readiness.m3?.readyForLiveHiuTraffic),
            detail: readiness.m3?.runtimeActive
                ? 'M3 runtime enabled'
                : 'ABDM M3 HIU workflows disabled (set ABDM_M3_ENABLED=true)',
            remediation: readiness.m3?.readyForLiveHiuTraffic ? null : 'Set ABDM_M3_ENABLED=true and verify HIU/Fidelius/peer trust config.',
        },
    ];
}

const AbdmReadinessPanel = ({ mode = 'hospital', hospitals = [] }) => {
    const isPlatform = mode === 'platform';

    // Platform Super Admin states
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [platformConfig, setPlatformConfig] = useState(null);
    const [facilities, setFacilities] = useState([]);
    const [facilityCounts, setFacilityCounts] = useState(null);
    const [facilitySearch, setFacilitySearch] = useState('');
    const [facilityTypeFilter, setFacilityTypeFilter] = useState('all');
    const [facilityStatusFilter, setFacilityStatusFilter] = useState('all');
    const [selectedFacilityId, setSelectedFacilityId] = useState('');
    const [selectedFacilityStatus, setSelectedFacilityStatus] = useState(null);
    const [loadingFacilityDetail, setLoadingFacilityDetail] = useState(false);

    // Super Admin HIP Registration Form
    const [hipIdInput, setHipIdInput] = useState('');
    const [hiuIdInput, setHiuIdInput] = useState('');
    const [confirmReplace, setConfirmReplace] = useState(false);
    const [actionBusy, setActionBusy] = useState('');
    const [probeResult, setProbeResult] = useState(null);
    const [liveServicesResult, setLiveServicesResult] = useState(null);
    const [lastActionResult, setLastActionResult] = useState(null);

    // Hospital / Clinic Admin own tenant status
    const [ownStatus, setOwnStatus] = useState(null);

    // Phase 4D Monitoring & Resilience Observability state
    const [monitoringData, setMonitoringData] = useState(null);
    const [monitoringLoading, setMonitoringLoading] = useState(false);
    const [monitoringError, setMonitoringError] = useState('');

    const loadMonitoring = useCallback(async (facilityId = '') => {
        setMonitoringLoading(true);
        setMonitoringError('');
        try {
            const res = isPlatform
                ? await abdmPhase3API.getPlatformMonitoring(facilityId ? { hospitalId: facilityId } : {})
                : await abdmPhase3API.getFacilityMonitoring();
            setMonitoringData(res || null);
        } catch (err) {
            setMonitoringError(err?.response?.data?.message || err?.message || 'Failed to load ABDM monitoring');
        } finally {
            setMonitoringLoading(false);
        }
    }, [isPlatform]);

    const loadPlatformOverview = useCallback(async (activeFacilityId = '') => {
        setLoading(true);
        setLoadError('');
        try {
            const [cfgRes, facRes] = await Promise.all([
                abdmPhase3API.getPlatformBridgeConfig(activeFacilityId ? { hospitalId: activeFacilityId } : {}),
                abdmPhase3API.listBridgeFacilities({ limit: 250 }).catch(() => null),
            ]);
            loadMonitoring(activeFacilityId);
            setPlatformConfig(cfgRes || null);

            if (facRes?.success && Array.isArray(facRes.facilities)) {
                setFacilities(facRes.facilities);
                setFacilityCounts(facRes.counts || null);
            } else if (Array.isArray(hospitals) && hospitals.length > 0) {
                const mappedProps = hospitals.map((h) => ({
                    hospitalId: String(h._id || h.id || ''),
                    name: h.name,
                    facilityType: h.clinicType === 'clinic' ? 'clinic' : 'hospital',
                    clinicType: h.clinicType || 'hospital',
                    code: h.hospitalCode || h.clinicCode || null,
                    abdmEnabled: Boolean(h.abdm?.enabled),
                    hipId: h.abdm?.hipId || null,
                    hiuId: h.abdm?.hiuId || null,
                    registrationStatus: h.abdm?.registrationStatus || (h.abdm?.hipId && h.abdm?.enabled ? 'REGISTERED' : 'NOT_REGISTERED'),
                    environment: h.abdm?.environment || cfgRes?.environment || 'sandbox',
                })).filter((f) => f.hospitalId);
                setFacilities(mappedProps);
            }
        } catch (err) {
            setLoadError(err?.response?.data?.message || err?.message || 'Failed to load ABDM platform configuration');
        } finally {
            setLoading(false);
        }
    }, [hospitals, loadMonitoring]);

    const loadOwnHospitalStatus = useCallback(async () => {
        setLoading(true);
        setLoadError('');
        try {
            const res = await abdmPhase3API.getFacilityBridgeStatus();
            setOwnStatus(res || null);
            loadMonitoring('');
        } catch (err) {
            setLoadError(err?.response?.data?.message || err?.message || 'Failed to load facility ABDM status');
        } finally {
            setLoading(false);
        }
    }, [loadMonitoring]);

    useEffect(() => {
        let active = true;
        Promise.resolve().then(() => {
            if (!active) return;
            if (isPlatform) {
                loadPlatformOverview(selectedFacilityId);
            } else {
                loadOwnHospitalStatus();
            }
        });
        return () => { active = false; };
    }, [isPlatform]); // eslint-disable-line react-hooks/exhaustive-deps

    const loadSelectedFacilityDetail = useCallback(async (facilityId, { preserveActionResult = false } = {}) => {
        if (!facilityId) {
            setSelectedFacilityStatus(null);
            setHipIdInput('');
            setHiuIdInput('');
            setConfirmReplace(false);
            setLastActionResult(null);
            return;
        }
        // Reset previous facility state immediately on switch so histories/statuses never mix across facilities
        if (!preserveActionResult) {
            setSelectedFacilityStatus(null);
            setLastActionResult(null);
            setHipIdInput('');
            setHiuIdInput('');
            setConfirmReplace(false);
        }
        setLoadingFacilityDetail(true);
        try {
            const [statusRes, cfgRes] = await Promise.all([
                abdmPhase3API.getPlatformHospitalBridgeStatus(facilityId),
                abdmPhase3API.getPlatformBridgeConfig({ hospitalId: facilityId }).catch(() => null),
            ]);
            loadMonitoring(facilityId);
            setSelectedFacilityStatus(statusRes || null);
            if (cfgRes) setPlatformConfig(cfgRes);
            setHipIdInput(statusRes?.hipId || '');
            setHiuIdInput(statusRes?.hiuId || '');
            setConfirmReplace(false);
            if (!preserveActionResult) {
                setLastActionResult(null);
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to load selected facility ABDM status');
        } finally {
            setLoadingFacilityDetail(false);
        }
    }, [loadMonitoring]);

    const handleSelectFacility = (facilityId) => {
        setSelectedFacilityId(facilityId);
        loadSelectedFacilityDetail(facilityId);
    };

    const filteredFacilities = useMemo(() => {
        const needle = facilitySearch.trim().toLowerCase();
        return facilities.filter((f) => {
            if (facilityTypeFilter !== 'all' && f.facilityType !== facilityTypeFilter) return false;
            if (facilityStatusFilter !== 'all' && f.registrationStatus !== facilityStatusFilter) return false;
            if (!needle) return true;
            return (
                String(f.name || '').toLowerCase().includes(needle) ||
                String(f.hipId || '').toLowerCase().includes(needle) ||
                String(f.hiuId || '').toLowerCase().includes(needle) ||
                String(f.code || '').toLowerCase().includes(needle) ||
                String(f.hospitalId || '').toLowerCase().includes(needle)
            );
        });
    }, [facilities, facilitySearch, facilityTypeFilter, facilityStatusFilter]);

    const selectedDirectoryFacility = useMemo(
        () => facilities.find((f) => f.hospitalId === selectedFacilityId) || null,
        [facilities, selectedFacilityId]
    );

    const existingHipId = selectedFacilityStatus?.hipId || selectedDirectoryFacility?.hipId || '';
    const isChangingExistingHip = Boolean(
        existingHipId &&
        hipIdInput.trim() &&
        existingHipId.toLowerCase() !== hipIdInput.trim().toLowerCase()
    );

    const handleProbeBridge = async () => {
        setActionBusy('probe');
        try {
            const res = await abdmPhase3API.probeBridgeUrl();
            setProbeResult(res?.probe || null);
            if (res?.probe?.reachesCallbackHandler) {
                toast.success('Bridge callback URL reachable and verified');
            } else {
                toast.warn(res?.probe?.hint || 'Bridge probe completed with warning');
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to probe bridge URL');
        } finally {
            setActionBusy('');
        }
    };

    const handleRegisterBridgeUrl = async (skipProbe = false) => {
        setActionBusy('registerBridge');
        try {
            const res = await abdmPhase3API.registerBridgeUrl({ skipProbe });
            toast.success(res?.message || 'Bridge URL submitted to ABDM Gateway');
            await loadPlatformOverview(selectedFacilityId);
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Bridge URL registration failed');
        } finally {
            setActionBusy('');
        }
    };

    const handleVerifyPlatformServices = async () => {
        setActionBusy('verifyAll');
        try {
            const res = await abdmPhase3API.verifyBridgeServices();
            setLiveServicesResult(res?.services || null);
            toast.success('Fetched live ABDM Bridge registered services');
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Could not verify live Bridge services');
        } finally {
            setActionBusy('');
        }
    };

    const validateHipMappingInputs = () => {
        if (!selectedFacilityId) {
            toast.error('Select a facility first');
            return null;
        }
        const trimmedHip = hipIdInput.trim();
        if (!trimmedHip) {
            toast.error('Official ABDM HIP ID is required');
            return null;
        }
        if (!/^[A-Za-z0-9_-]{3,64}$/.test(trimmedHip)) {
            toast.error('HIP ID must be 3-64 alphanumeric, underscore, or hyphen characters');
            return null;
        }
        const trimmedHiu = hiuIdInput.trim();
        if (trimmedHiu && !/^[A-Za-z0-9_-]{3,64}$/.test(trimmedHiu)) {
            toast.error('HIU ID must be 3-64 alphanumeric, underscore, or hyphen characters');
            return null;
        }
        if (isChangingExistingHip && !confirmReplace) {
            toast.error('Please confirm replacing the existing HIP ID before submitting');
            return null;
        }
        return {
            trimmedHip,
            trimmedHiu,
            facName: selectedFacilityStatus?.facilityName || selectedDirectoryFacility?.name,
            facType: selectedFacilityStatus?.facilityType || selectedDirectoryFacility?.facilityType,
        };
    };

    const handleSaveFacilityMapping = async () => {
        if (actionBusy) return;
        const parsed = validateHipMappingInputs();
        if (!parsed) return;
        setActionBusy('saveMapping');
        setLastActionResult(null);
        try {
            const res = await abdmPhase3API.saveHospitalHipMapping(selectedFacilityId, {
                hipId: parsed.trimmedHip,
                hiuId: parsed.trimmedHiu || null,
                expectedFacilityType: parsed.facType,
                confirmReplace: Boolean(isChangingExistingHip),
            });
            setLastActionResult({ kind: 'mapping', ok: true, data: res });
            toast.success(`Mapping saved for ${res.hipId} (${res.registrationStatus}). Verify or Register on Bridge next.`);
            await Promise.all([
                loadPlatformOverview(selectedFacilityId),
                loadSelectedFacilityDetail(selectedFacilityId, { preserveActionResult: true }),
            ]);
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Failed to save facility HIP mapping';
            setLastActionResult({ kind: 'mapping', ok: false, error: msg, status: err?.response?.status || null });
            toast.error(msg);
        } finally {
            setActionBusy('');
        }
    };

    const handleRegisterFacilityHip = async (e) => {
        e.preventDefault();
        if (actionBusy) return;
        const parsed = validateHipMappingInputs();
        if (!parsed) return;
        setActionBusy('registerHip');
        setLastActionResult(null);
        try {
            const res = await abdmPhase3API.registerHospitalHip(selectedFacilityId, {
                hipId: parsed.trimmedHip,
                hiuId: parsed.trimmedHiu || undefined,
                name: parsed.facName,
                expectedFacilityType: parsed.facType,
                confirmReplace: Boolean(isChangingExistingHip),
            });
            setLastActionResult({ kind: 'register', ok: true, data: res });
            toast.success(`Facility HIP ${res.hipId} status: ${res.registrationStatus}`);
            await Promise.all([
                loadPlatformOverview(selectedFacilityId),
                loadSelectedFacilityDetail(selectedFacilityId, { preserveActionResult: true }),
            ]);
        } catch (err) {
            const respData = err?.response?.data || {};
            const msg = respData.message || err?.message || 'Facility HIP registration failed';
            setLastActionResult({
                kind: 'register',
                ok: false,
                error: msg,
                status: err?.response?.status || null,
                gatewayStatus: respData.gatewayStatus || null,
                gatewayResponse: respData.gatewayResponse || null,
                mappingPreserved: Boolean(respData.mappingPreserved),
            });
            toast.error(msg);
            const preservedHip = parsed.trimmedHip;
            const preservedHiu = parsed.trimmedHiu;
            await Promise.all([
                loadPlatformOverview(selectedFacilityId),
                loadSelectedFacilityDetail(selectedFacilityId, { preserveActionResult: true }),
            ]);
            // Keep entered inputs visible even if remote refresh lagged
            setHipIdInput((cur) => cur || preservedHip);
            if (preservedHiu) setHiuIdInput((cur) => cur || preservedHiu);
        } finally {
            setActionBusy('');
        }
    };

    const handleVerifyFacilityHip = async () => {
        if (actionBusy || !selectedFacilityId) return;
        setActionBusy('verifyHip');
        setLastActionResult(null);
        try {
            const res = await abdmPhase3API.verifyHospitalHip(selectedFacilityId);
            setLastActionResult({ kind: 'verify', ok: Boolean(res?.verified), data: res });
            if (res?.verified) {
                toast.success(res.message || 'Facility HIP verified on ABDM Gateway');
            } else {
                toast.warn(res?.message || 'Facility HIP requires verification on ABDM Gateway');
            }
            await Promise.all([
                loadPlatformOverview(selectedFacilityId),
                loadSelectedFacilityDetail(selectedFacilityId, { preserveActionResult: true }),
            ]);
        } catch (err) {
            const respData = err?.response?.data || {};
            const msg = respData.message || err?.message || 'Facility HIP verification failed';
            setLastActionResult({
                kind: 'verify',
                ok: false,
                error: msg,
                status: err?.response?.status || null,
                gatewayStatus: respData.gatewayStatus || null,
                gatewayResponse: respData.gatewayResponse || null,
            });
            toast.error(msg);
            await loadSelectedFacilityDetail(selectedFacilityId, { preserveActionResult: true });
        } finally {
            setActionBusy('');
        }
    };

    // Resolve active readiness source
    const activeReadiness = isPlatform
        ? (selectedFacilityStatus?.readiness || platformConfig?.readiness || null)
        : (ownStatus?.readiness || null);
    const checksList = useMemo(() => buildFallbackChecksList(activeReadiness), [activeReadiness]);

    if (loading) {
        return (
            <div className="abdm-section-card" data-testid="abdm-readiness-panel">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: '#64748b', fontSize: 13 }}>
                    <FiRefreshCw className="abdm-spin" /> Loading ABDM Operational Readiness...
                </div>
            </div>
        );
    }

    const activeFacilityView = isPlatform ? (selectedFacilityStatus || selectedDirectoryFacility) : ownStatus;
    const regBadge = getRegBadgeStyle(activeFacilityView?.registrationStatus);
    const m3Summary = activeReadiness?.m3 || null;

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="abdm-readiness-panel">
            {/* Header Summary */}
            <div className="abdm-section-card" style={{ marginBottom: 0 }}>
                <div className="abdm-section-header" style={{ flexWrap: 'wrap', gap: 12 }}>
                    <div className="abdm-title-wrapper">
                        <span className="abdm-gov-logo"><FiShield /></span>
                        <div>
                            <h3 className="abdm-heading">
                                {isPlatform
                                    ? 'ABDM HIE-CM v3 Platform & Operational Readiness'
                                    : 'Facility ABDM Operational Readiness & Compliance'}
                            </h3>
                            <p className="abdm-subheading">
                                {isPlatform
                                    ? 'Select a facility from the live directory to inspect readiness, HIP registration lifecycle, and M1/M2/M3 posture.'
                                    : 'Read-only tenant ABDM posture, Gateway registration status, and M1/M2/M3 readiness checks.'}
                            </p>
                        </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span
                            className="abdm-badge"
                            style={{
                                background: '#eff6ff',
                                color: '#1d4ed8',
                                border: '1px solid #bfdbfe',
                                textTransform: 'uppercase',
                            }}
                        >
                            ENV: {String(activeReadiness?.env || platformConfig?.environment || 'sandbox').toUpperCase()}
                        </span>
                        <span
                            className="abdm-badge"
                            style={{
                                background: activeReadiness?.healthStatus === 'READY' ? '#ecfdf5' : (activeReadiness?.healthStatus === 'BLOCKED' ? '#fef2f2' : '#fffbeb'),
                                color: activeReadiness?.healthStatus === 'READY' ? '#166534' : (activeReadiness?.healthStatus === 'BLOCKED' ? '#991b1b' : '#92400e'),
                                border: `1px solid ${activeReadiness?.healthStatus === 'READY' ? '#86efac' : (activeReadiness?.healthStatus === 'BLOCKED' ? '#fca5a5' : '#fde68a')}`,
                            }}
                        >
                            {activeReadiness?.healthStatus || 'UNAVAILABLE'}
                        </span>
                        <button
                            type="button"
                            className="abdm-btn-secondary"
                            onClick={() => (isPlatform ? loadPlatformOverview(selectedFacilityId) : loadOwnHospitalStatus())}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', fontSize: 12 }}
                        >
                            <FiRefreshCw /> Refresh
                        </button>
                    </div>
                </div>

                {loadError && (
                    <div style={{ padding: 12, borderRadius: 8, background: '#fef2f2', border: '1px solid #fca5a5', color: '#991b1b', fontSize: 13 }}>
                        <strong>Load Error:</strong> {loadError}
                    </div>
                )}

                {/* SUPER ADMIN ONLY: Dynamic Searchable DB Facility Selector */}
                {isPlatform && (
                    <div
                        data-testid="abdm-platform-facility-selector"
                        style={{
                            background: '#f8fafc',
                            border: '1px solid #e2e8f0',
                            borderRadius: 10,
                            padding: 14,
                            marginBottom: 14,
                        }}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 6 }}>
                                <FiDatabase color="#2563eb" /> Platform Facility Directory ({facilities.length})
                                {facilityCounts && (
                                    <span style={{ fontSize: 11, fontWeight: 500, color: '#64748b' }}>
                                        • {facilityCounts.hospitals} Hospitals • {facilityCounts.clinics} Clinics • {facilityCounts.registered} HIP Registered
                                    </span>
                                )}
                            </div>
                            {selectedFacilityId && (
                                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                                    <a
                                        href={`/abdm/hiu?hospitalId=${encodeURIComponent(selectedFacilityId)}`}
                                        style={{
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: 5,
                                            fontSize: 12,
                                            fontWeight: 600,
                                            color: '#1d4ed8',
                                            background: '#eff6ff',
                                            border: '1px solid #bfdbfe',
                                            borderRadius: 6,
                                            padding: '4px 10px',
                                            textDecoration: 'none',
                                        }}
                                    >
                                        Open HIU Workspace <FiExternalLink size={12} />
                                    </a>
                                    <button
                                        type="button"
                                        onClick={() => handleSelectFacility('')}
                                        style={{
                                            fontSize: 12,
                                            fontWeight: 600,
                                            color: '#475569',
                                            background: '#ffffff',
                                            border: '1px solid #cbd5e1',
                                            borderRadius: 6,
                                            padding: '4px 10px',
                                            cursor: 'pointer',
                                        }}
                                    >
                                        Clear Facility
                                    </button>
                                </div>
                            )}
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10, marginBottom: 10 }}>
                            <div style={{ position: 'relative' }}>
                                <FiSearch size={14} style={{ position: 'absolute', left: 10, top: 10, color: '#64748b' }} />
                                <input
                                    type="text"
                                    value={facilitySearch}
                                    onChange={(e) => setFacilitySearch(e.target.value)}
                                    placeholder="Search facility name, HIP ID, code..."
                                    aria-label="Search facilities"
                                    style={{
                                        width: '100%',
                                        padding: '7px 10px 7px 30px',
                                        borderRadius: 7,
                                        border: '1px solid #cbd5e1',
                                        fontSize: 13,
                                        boxSizing: 'border-box',
                                    }}
                                />
                            </div>
                            <select
                                value={facilityTypeFilter}
                                onChange={(e) => setFacilityTypeFilter(e.target.value)}
                                aria-label="Filter by facility type"
                                style={{ padding: '7px 10px', borderRadius: 7, border: '1px solid #cbd5e1', fontSize: 13, background: '#fff' }}
                            >
                                <option value="all">All Facility Types</option>
                                <option value="hospital">Hospitals Only</option>
                                <option value="clinic">Clinics Only</option>
                            </select>
                            <select
                                value={facilityStatusFilter}
                                onChange={(e) => setFacilityStatusFilter(e.target.value)}
                                aria-label="Filter by registration status"
                                style={{ padding: '7px 10px', borderRadius: 7, border: '1px solid #cbd5e1', fontSize: 13, background: '#fff' }}
                            >
                                <option value="all">All HIP Statuses</option>
                                <option value="REGISTERED">Registered</option>
                                <option value="NOT_REGISTERED">Not Registered</option>
                                <option value="PENDING">Pending</option>
                                <option value="FAILED">Failed</option>
                                <option value="VERIFICATION_REQUIRED">Verification Required</option>
                            </select>
                            <select
                                data-testid="abdm-facility-dropdown"
                                value={selectedFacilityId}
                                onChange={(e) => handleSelectFacility(e.target.value)}
                                aria-label="Select hospital or clinic facility"
                                style={{ padding: '7px 10px', borderRadius: 7, border: '1px solid #93c5fd', fontSize: 13, background: '#fff', fontWeight: 600 }}
                            >
                                <option value="">-- Select Facility from Database ({filteredFacilities.length}) --</option>
                                {filteredFacilities.map((f) => (
                                    <option key={f.hospitalId} value={f.hospitalId}>
                                        {f.name} ({f.facilityType === 'clinic' ? 'Clinic' : 'Hospital'}) — {f.hipId ? `HIP: ${f.hipId}` : 'No HIP'} [{f.registrationStatus}]
                                    </option>
                                ))}
                            </select>
                        </div>

                        {selectedFacilityId && (selectedFacilityStatus || selectedDirectoryFacility) && (
                            <div
                                data-testid="abdm-selected-facility-banner"
                                style={{
                                    background: '#ffffff',
                                    border: '1px solid #bfdbfe',
                                    borderRadius: 8,
                                    padding: '10px 12px',
                                    display: 'grid',
                                    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                                    gap: 10,
                                    fontSize: 12,
                                }}
                            >
                                <div>
                                    <div style={{ color: '#64748b' }}>Selected Facility</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                        {selectedFacilityStatus?.facilityName || selectedDirectoryFacility?.name}
                                    </div>
                                </div>
                                <div>
                                    <div style={{ color: '#64748b' }}>Type / Env</div>
                                    <div style={{ fontWeight: 600 }}>
                                        {(selectedFacilityStatus?.facilityType || selectedDirectoryFacility?.facilityType || 'hospital').toUpperCase()} • {String(selectedFacilityStatus?.environment || selectedDirectoryFacility?.environment || 'sandbox').toUpperCase()}
                                    </div>
                                </div>
                                <div>
                                    <div style={{ color: '#64748b' }}>Internal Facility ID</div>
                                    <div style={{ fontFamily: 'monospace', fontSize: 11, color: '#334155' }}>
                                        {selectedFacilityId}
                                    </div>
                                </div>
                                <div>
                                    <div style={{ color: '#64748b' }}>HIP ID / Registration</div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                        <span style={{ fontFamily: 'monospace', fontWeight: 700 }} data-testid="abdm-banner-hip-id">
                                            {selectedFacilityStatus?.hipId || selectedDirectoryFacility?.hipId || 'Not Assigned'}
                                        </span>
                                        <span
                                            data-testid="abdm-banner-reg-status"
                                            style={{
                                                fontSize: 10,
                                                fontWeight: 700,
                                                padding: '2px 6px',
                                                borderRadius: 999,
                                                background: regBadge.bg,
                                                color: regBadge.color,
                                                border: `1px solid ${regBadge.border}`,
                                            }}
                                        >
                                            {regBadge.label}
                                        </span>
                                    </div>
                                    {(selectedFacilityStatus?.lastMappedAt || selectedFacilityStatus?.lastVerifiedAt) && (
                                        <div style={{ fontSize: 10, color: '#64748b', marginTop: 3 }}>
                                            {selectedFacilityStatus?.lastMappedAt
                                                ? `Mapped ${formatTimestamp(selectedFacilityStatus.lastMappedAt)}${selectedFacilityStatus.lastMappedByName ? ` by ${selectedFacilityStatus.lastMappedByName}` : ''}`
                                                : ''}
                                            {selectedFacilityStatus?.lastVerifiedAt
                                                ? `${selectedFacilityStatus?.lastMappedAt ? ' • ' : ''}Verified ${formatTimestamp(selectedFacilityStatus.lastVerifiedAt)}`
                                                : ''}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* HOSPITAL / CLINIC ADMIN READ-ONLY FACILITY CONTEXT (NO facility selector, NO editing other hospitals) */}
                {!isPlatform && ownStatus && (
                    <div
                        data-testid="abdm-hospital-readonly-summary"
                        style={{
                            background: '#f8fafc',
                            border: '1px solid #e2e8f0',
                            borderRadius: 10,
                            padding: 14,
                            marginBottom: 14,
                        }}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                            <strong style={{ fontSize: 13, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <FiLock color="#2563eb" /> Read-Only Facility ABDM Context
                            </strong>
                            <span
                                style={{
                                    fontSize: 11,
                                    fontWeight: 700,
                                    padding: '3px 10px',
                                    borderRadius: 999,
                                    background: regBadge.bg,
                                    color: regBadge.color,
                                    border: `1px solid ${regBadge.border}`,
                                }}
                            >
                                {regBadge.label}
                            </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, fontSize: 12 }}>
                            <div>
                                <div style={{ color: '#64748b' }}>Facility Name</div>
                                <div style={{ fontWeight: 700, color: '#0f172a' }}>{ownStatus.facilityName || ownStatus.hospital}</div>
                            </div>
                            <div>
                                <div style={{ color: '#64748b' }}>Facility Type / Env</div>
                                <div style={{ fontWeight: 600 }}>
                                    {(ownStatus.facilityType || ownStatus.clinicType || 'hospital').toUpperCase()} • {String(ownStatus.environment || activeReadiness?.env || 'sandbox').toUpperCase()}
                                </div>
                            </div>
                            <div>
                                <div style={{ color: '#64748b' }}>Internal Facility ID (Read-Only)</div>
                                <div style={{ fontFamily: 'monospace', fontSize: 11, color: '#334155' }}>{ownStatus.hospitalId || '—'}</div>
                            </div>
                            <div>
                                <div style={{ color: '#64748b' }}>Assigned HIP ID (Read-Only)</div>
                                <div style={{ fontFamily: 'monospace', fontWeight: 700, color: ownStatus.hipId ? '#0f172a' : '#64748b' }}>
                                    {ownStatus.hipId || 'Not Assigned'}
                                </div>
                            </div>
                            <div>
                                <div style={{ color: '#64748b' }}>HIU ID Scope</div>
                                <div style={{ fontFamily: 'monospace', fontWeight: 600 }}>
                                    {ownStatus.hiuId || (m3Summary?.hiuIdConfigured ? `Configured (${m3Summary.hiuIdSource})` : 'Not Configured')}
                                </div>
                            </div>
                            <div>
                                <div style={{ color: '#64748b' }}>M1/M2 vs M3 Readiness</div>
                                <div style={{ fontWeight: 600 }}>
                                    M1/M2: {ownStatus.scanShareReady ? 'Ready' : 'Pending HIP'} • M3 HIU: {m3Summary?.runtimeActive ? (m3Summary?.readyForLiveHiuTraffic ? 'Ready' : 'Checks Needed') : 'Disabled'}
                                </div>
                            </div>
                        </div>

                        {ownStatus.nextRequiredAction && ownStatus.nextRequiredAction.step !== 'NONE' && (
                            <div
                                data-testid="abdm-hospital-next-action"
                                style={{
                                    marginTop: 12,
                                    padding: '10px 12px',
                                    borderRadius: 8,
                                    background: '#fffbeb',
                                    border: '1px solid #fcd34d',
                                    color: '#78350f',
                                    fontSize: 12,
                                    display: 'flex',
                                    alignItems: 'flex-start',
                                    gap: 8,
                                }}
                            >
                                <FiInfo style={{ marginTop: 2, flexShrink: 0 }} />
                                <div>
                                    <strong>Next Required Action: {ownStatus.nextRequiredAction.title}</strong>
                                    <div style={{ marginTop: 2 }}>{ownStatus.nextRequiredAction.description}</div>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* 9 Independent Operational Readiness Checks Grid */}
                <div style={{ marginBottom: 4 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a', marginBottom: 10 }}>
                        9 Independent Operational Readiness Checks
                    </div>
                    <div
                        data-testid="abdm-readiness-checks-grid"
                        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10 }}
                    >
                        {checksList.map((chk) => {
                            const st = CHECK_STATUS_STYLE[chk.status] || CHECK_STATUS_STYLE.FAIL;
                            return (
                                <div
                                    key={chk.key}
                                    data-testid={`abdm-check-${chk.key}`}
                                    style={{
                                        border: `1px solid ${st.border}`,
                                        background: '#ffffff',
                                        borderRadius: 8,
                                        padding: 12,
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 6,
                                    }}
                                >
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                        <span style={{ fontSize: 12, fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                            {chk.status === 'PASS' ? <FiCheckCircle color="#16a34a" /> : (chk.status === 'WARN' ? <FiAlertTriangle color="#d97706" /> : <FiXCircle color="#dc2626" />)}
                                            {chk.label}
                                        </span>
                                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                            {chk.scope && (
                                                <span
                                                    style={{
                                                        fontSize: 9.5,
                                                        fontWeight: 700,
                                                        padding: '1px 6px',
                                                        borderRadius: 999,
                                                        background: '#f1f5f9',
                                                        color: '#475569',
                                                        border: '1px solid #cbd5e1',
                                                    }}
                                                >
                                                    {chk.scope}
                                                </span>
                                            )}
                                            <span
                                                style={{
                                                    fontSize: 10,
                                                    fontWeight: 700,
                                                    padding: '2px 7px',
                                                    borderRadius: 999,
                                                    background: st.bg,
                                                    color: st.color,
                                                    border: `1px solid ${st.border}`,
                                                }}
                                            >
                                                {st.label}
                                            </span>
                                        </div>
                                    </div>
                                    <div style={{ fontSize: 12, color: '#334155', lineHeight: 1.4, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{chk.detail}</div>
                                    {chk.remediation && (
                                        <div
                                            style={{
                                                fontSize: 11,
                                                color: st.color,
                                                background: st.bg,
                                                borderRadius: 6,
                                                padding: '6px 8px',
                                                lineHeight: 1.35,
                                                overflowWrap: 'anywhere',
                                                wordBreak: 'break-word',
                                            }}
                                        >
                                            <strong>Remediation:</strong> {chk.remediation}
                                        </div>
                                    )}
                                    {chk.checkedAt && (
                                        <div style={{ fontSize: 10, color: '#64748b', marginTop: 'auto' }}>
                                            Checked: {formatTimestamp(chk.checkedAt)}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            {/* Phase 4D Operational Monitoring & Gateway Resilience Section */}
            <AbdmResilienceMonitoringSection
                isPlatform={isPlatform}
                monitoringData={monitoringData}
                loading={monitoringLoading}
                error={monitoringError}
                onRefresh={() => loadMonitoring(selectedFacilityId)}
            />

            {/* SUPER ADMIN ONLY: Facility HIP Registration Lifecycle + Bridge Gateway Controls */}
            {isPlatform && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16 }}>
                    {/* Facility HIP Registration Card */}
                    <div className="abdm-section-card" style={{ marginBottom: 0 }}>
                        <h4 className="abdm-heading" style={{ fontSize: 14, marginBottom: 6 }}>
                            Facility HIP ID Registration &amp; Verification
                        </h4>
                        <p className="abdm-subheading" style={{ marginBottom: 12 }}>
                            Map an official ABDM HFR/Sandbox HIP ID to the selected hospital or clinic. Validates uniqueness across tenants and preserves full history.
                        </p>

                        {!selectedFacilityId ? (
                            <div style={{ padding: 14, borderRadius: 8, background: '#f8fafc', border: '1px dashed #cbd5e1', fontSize: 12, color: '#64748b' }}>
                                Select a hospital or clinic from the Platform Facility Directory above to view or register its HIP mapping.
                            </div>
                        ) : loadingFacilityDetail ? (
                            <div style={{ padding: 14, fontSize: 12, color: '#64748b' }}>Loading facility registration details...</div>
                        ) : (
                            <form onSubmit={handleRegisterFacilityHip} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                                    <div>
                                        <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: '#475569', marginBottom: 4 }}>
                                            Official ABDM HIP ID <span style={{ color: '#dc2626' }}>*</span>
                                        </label>
                                        <input
                                            type="text"
                                            value={hipIdInput}
                                            onChange={(e) => {
                                                setHipIdInput(e.target.value);
                                                setConfirmReplace(false);
                                            }}
                                            placeholder="Enter official ABDM HFR / Sandbox HIP ID"
                                            data-testid="abdm-hip-id-input"
                                            style={{ width: '100%', padding: '8px 10px', borderRadius: 7, border: '1px solid #cbd5e1', fontSize: 13, boxSizing: 'border-box', fontFamily: 'monospace' }}
                                        />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', fontSize: 11, fontWeight: 600, color: '#475569', marginBottom: 4 }}>
                                            Facility HIU ID (Optional)
                                        </label>
                                        <input
                                            type="text"
                                            value={hiuIdInput}
                                            onChange={(e) => setHiuIdInput(e.target.value)}
                                            placeholder="Optional facility HIU ID"
                                            data-testid="abdm-hiu-id-input"
                                            style={{ width: '100%', padding: '8px 10px', borderRadius: 7, border: '1px solid #cbd5e1', fontSize: 13, boxSizing: 'border-box', fontFamily: 'monospace' }}
                                        />
                                    </div>
                                </div>

                                {isChangingExistingHip && (
                                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#9a3412', background: '#ffedd5', padding: '8px 10px', borderRadius: 7, border: '1px solid #fdba74' }}>
                                        <input
                                            type="checkbox"
                                            data-testid="abdm-confirm-replace-checkbox"
                                            checked={confirmReplace}
                                            onChange={(e) => setConfirmReplace(e.target.checked)}
                                        />
                                        <span>
                                            Confirm replacing existing HIP ID <strong style={{ fontFamily: 'monospace' }}>{existingHipId}</strong> with <strong style={{ fontFamily: 'monospace' }}>{hipIdInput.trim()}</strong>.
                                        </span>
                                    </label>
                                )}

                                {selectedFacilityStatus?.lastRegistrationError && (
                                    <div
                                        data-testid="abdm-last-gateway-error"
                                        style={{ padding: '8px 10px', borderRadius: 7, background: '#fef2f2', border: '1px solid #fca5a5', color: '#991b1b', fontSize: 12 }}
                                    >
                                        <strong>Last Gateway Error:</strong> {selectedFacilityStatus.lastRegistrationError}
                                    </div>
                                )}

                                {lastActionResult && (
                                    <div
                                        data-testid="abdm-action-result-banner"
                                        style={{
                                            padding: '8px 10px',
                                            borderRadius: 7,
                                            background: lastActionResult.ok ? '#ecfdf5' : '#fef2f2',
                                            border: `1px solid ${lastActionResult.ok ? '#86efac' : '#fca5a5'}`,
                                            color: lastActionResult.ok ? '#166534' : '#991b1b',
                                            fontSize: 12,
                                        }}
                                    >
                                        {lastActionResult.kind === 'mapping' && lastActionResult.ok && (
                                            <span>
                                                <strong>Mapping Saved Locally:</strong> {lastActionResult.data?.hipId} — Status = {lastActionResult.data?.registrationStatus} (Gateway registration not yet completed)
                                            </span>
                                        )}
                                        {lastActionResult.kind === 'verify' && lastActionResult.ok && (
                                            <span>
                                                <strong>Gateway Verification Succeeded:</strong> Verified active at {formatTimestamp(lastActionResult.data?.lastVerifiedAt)} (HTTP {lastActionResult.data?.gatewayStatus || 200})
                                            </span>
                                        )}
                                        {lastActionResult.kind === 'verify' && !lastActionResult.ok && lastActionResult.data && (
                                            <span>
                                                <strong>Verification Check Completed:</strong> {lastActionResult.data?.message || 'Service not verified active'} ({lastActionResult.data?.registrationStatus}) at {formatTimestamp(lastActionResult.data?.lastVerifiedAt)}
                                            </span>
                                        )}
                                        {lastActionResult.kind === 'register' && lastActionResult.ok && (
                                            <span>
                                                <strong>ABDM Bridge Responded (HTTP {lastActionResult.data?.gatewayStatus || 200}):</strong> Status = {lastActionResult.data?.registrationStatus}
                                                {lastActionResult.data?.verifiedViaBridgeServices ? ' (verified active via Gateway /bridge-services)' : ''}
                                            </span>
                                        )}
                                        {!lastActionResult.ok && !lastActionResult.data && (
                                            <span>
                                                <strong>Error{lastActionResult.gatewayStatus || lastActionResult.status ? ` (HTTP ${lastActionResult.gatewayStatus || lastActionResult.status})` : ''}:</strong> {lastActionResult.error}
                                                {lastActionResult.mappingPreserved ? ' — Entered HIP mapping was preserved.' : ''}
                                            </span>
                                        )}
                                    </div>
                                )}

                                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                    <button
                                        type="button"
                                        disabled={Boolean(actionBusy)}
                                        onClick={handleSaveFacilityMapping}
                                        data-testid="abdm-save-mapping-btn"
                                        className="abdm-btn-secondary"
                                        style={{ padding: '8px 13px', fontSize: 12, fontWeight: 600 }}
                                    >
                                        {actionBusy === 'saveMapping' ? 'Saving Mapping...' : 'Save Mapping'}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={Boolean(actionBusy) || !existingHipId}
                                        onClick={handleVerifyFacilityHip}
                                        data-testid="abdm-verify-gateway-btn"
                                        className="abdm-btn-secondary"
                                        title={existingHipId ? 'Verify saved HIP ID against live ABDM Gateway services' : 'Save an HIP ID mapping first before verifying'}
                                        style={{ padding: '8px 12px', fontSize: 12 }}
                                    >
                                        {actionBusy === 'verifyHip' ? 'Verifying...' : 'Verify on Gateway'}
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={Boolean(actionBusy)}
                                        data-testid="abdm-register-hip-btn"
                                        className="abdm-btn-primary"
                                        style={{ padding: '8px 14px', fontSize: 12 }}
                                    >
                                        {actionBusy === 'registerHip' ? 'Submitting to Bridge...' : 'Register / Update HIP on Bridge'}
                                    </button>
                                </div>

                                {(selectedFacilityStatus?.lastVerifiedAt || selectedFacilityStatus?.lastRegisteredAt || selectedFacilityStatus?.lastGatewayResponse) && (
                                    <div
                                        data-testid="abdm-gateway-telemetry-box"
                                        style={{ padding: '8px 10px', borderRadius: 7, background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: 11, color: '#334155' }}
                                    >
                                        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: selectedFacilityStatus?.lastGatewayResponse ? 6 : 0 }}>
                                            <span><strong>Last Request:</strong> {formatTimestamp(selectedFacilityStatus?.lastRegisteredAt)}</span>
                                            <span><strong>Last Verified:</strong> {formatTimestamp(selectedFacilityStatus?.lastVerifiedAt)}</span>
                                            <span><strong>Gateway HTTP:</strong> {selectedFacilityStatus?.lastGatewayStatus ?? '—'}</span>
                                        </div>
                                        {selectedFacilityStatus?.lastGatewayResponse && (
                                            <pre style={{ margin: 0, maxHeight: 90, overflowY: 'auto', fontSize: 10.5, background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 5, padding: 6, whiteSpace: 'pre-wrap' }}>
                                                {JSON.stringify(selectedFacilityStatus.lastGatewayResponse, null, 2)}
                                            </pre>
                                        )}
                                    </div>
                                )}

                                {Array.isArray(selectedFacilityStatus?.registrationHistory) && selectedFacilityStatus.registrationHistory.length > 0 && (
                                    <div style={{ marginTop: 6 }} data-testid="abdm-facility-history">
                                        <div style={{ fontSize: 11, fontWeight: 700, color: '#475569', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                                            <FiClock /> Facility Registration History ({selectedFacilityStatus.registrationHistory.length})
                                        </div>
                                        <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: 7 }}>
                                            {selectedFacilityStatus.registrationHistory.slice(0, 10).map((h, idx) => (
                                                <div
                                                    key={`${h.timestamp || idx}-${h.action || h.status}`}
                                                    data-testid="abdm-history-row"
                                                    style={{
                                                        padding: '8px 10px',
                                                        fontSize: 11,
                                                        borderBottom: '1px solid #f1f5f9',
                                                        background: idx % 2 === 0 ? '#ffffff' : '#f8fafc',
                                                    }}
                                                >
                                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                                        <span>
                                                            <strong>{h.status}</strong> · <span style={{ fontFamily: 'monospace' }}>{h.hipId || '—'}</span>
                                                            {h.hiuId ? <span style={{ color: '#64748b', fontFamily: 'monospace' }}> (HIU: {h.hiuId})</span> : null}
                                                            {h.action ? <span style={{ color: '#64748b' }}> [{h.action}]</span> : null}
                                                        </span>
                                                        <span style={{ color: '#64748b', fontSize: 10 }}>
                                                            User: <strong>{h.actorName || h.actorEmail || (h.actorId ? String(h.actorId) : 'System')}</strong>
                                                        </span>
                                                    </div>
                                                    {(h.error || h.message) && (
                                                        <div style={{ color: h.error ? '#991b1b' : '#334155', marginTop: 3 }}>
                                                            {h.error || h.message}
                                                        </div>
                                                    )}
                                                    <div style={{ color: '#64748b', fontSize: 10, marginTop: 3, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                                                        <span>Req: {formatTimestamp(h.requestedAt || h.timestamp)}</span>
                                                        <span>Verified: {h.verifiedAt ? formatTimestamp(h.verifiedAt) : '—'}</span>
                                                        {h.gatewayStatus ? <span>HTTP {h.gatewayStatus}</span> : null}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </form>
                        )}
                    </div>

                    {/* Platform Bridge Callback URL & Service Verification */}
                    <div className="abdm-section-card" style={{ marginBottom: 0 }}>
                        <h4 className="abdm-heading" style={{ fontSize: 14, marginBottom: 6 }}>
                            <FiServer /> Shared ABDM Bridge Callback Configuration
                        </h4>
                        <p className="abdm-subheading" style={{ marginBottom: 12 }}>
                            Platform-wide ABDM Gateway Bridge URL (resolved strictly from backend <code>ABDM_BRIDGE_URL</code> env var).
                        </p>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, fontSize: 12, marginBottom: 12 }}>
                            <div style={{ background: '#f8fafc', padding: 8, borderRadius: 7, border: '1px solid #e2e8f0' }}>
                                <div style={{ color: '#64748b' }}>Client ID (Masked)</div>
                                <div style={{ fontFamily: 'monospace', fontWeight: 600 }}>{platformConfig?.clientId || 'Not Configured'}</div>
                            </div>
                            <div style={{ background: '#f8fafc', padding: 8, borderRadius: 7, border: '1px solid #e2e8f0' }}>
                                <div style={{ color: '#64748b' }}>Configured Bridge URL</div>
                                <div style={{ fontFamily: 'monospace', fontWeight: 600, wordBreak: 'break-all' }}>{platformConfig?.configuredBridgeUrl || 'Not Set'}</div>
                            </div>
                        </div>

                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                            <button
                                type="button"
                                disabled={Boolean(actionBusy)}
                                onClick={handleProbeBridge}
                                className="abdm-btn-secondary"
                                style={{ padding: '7px 12px', fontSize: 12 }}
                            >
                                {actionBusy === 'probe' ? 'Probing...' : 'Probe Callback Handler'}
                            </button>
                            <button
                                type="button"
                                disabled={Boolean(actionBusy)}
                                onClick={() => handleRegisterBridgeUrl(false)}
                                className="abdm-btn-secondary"
                                style={{ padding: '7px 12px', fontSize: 12 }}
                            >
                                {actionBusy === 'registerBridge' ? 'Registering...' : 'Register Bridge URL'}
                            </button>
                            <button
                                type="button"
                                disabled={Boolean(actionBusy)}
                                onClick={handleVerifyPlatformServices}
                                className="abdm-btn-secondary"
                                style={{ padding: '7px 12px', fontSize: 12 }}
                            >
                                {actionBusy === 'verifyAll' ? 'Loading Services...' : 'List Gateway Services'}
                            </button>
                        </div>

                        {probeResult && (
                            <div style={{ padding: '8px 10px', borderRadius: 7, fontSize: 12, background: probeResult.reachesCallbackHandler ? '#ecfdf5' : '#fffbeb', border: `1px solid ${probeResult.reachesCallbackHandler ? '#86efac' : '#fcd34d'}`, marginBottom: 8 }}>
                                <strong>Probe HTTP {probeResult.status ?? 'ERR'}:</strong> {probeResult.hint}
                            </div>
                        )}

                        {liveServicesResult && (
                            <div style={{ fontSize: 11, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 7, padding: 8, maxHeight: 120, overflowY: 'auto' }}>
                                <strong>ABDM Gateway Registered Services:</strong>
                                <pre style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{JSON.stringify(liveServicesResult, null, 2)}</pre>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};

export default AbdmReadinessPanel;
