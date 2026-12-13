import React, { useEffect, useState } from 'react';
import {
    FiSend,
    FiShield,
    FiAlertTriangle,
    FiCheckCircle,
    FiSearch,
    FiActivity,
    FiArrowRight,
} from 'react-icons/fi';

const WIZARD_STEPS = [
    { id: 1, title: 'Patient' },
    { id: 2, title: 'Identity' },
    { id: 3, title: 'Consent' },
    { id: 4, title: 'HI Types' },
    { id: 5, title: 'Date & Context' },
    { id: 6, title: 'Review' },
    { id: 7, title: 'Submit' },
    { id: 8, title: 'Status' },
];

const AbdmHiuRequestWorkflowPanel = ({
    canInitiate = false,
    fideliusReady = false,
    actionBusy = false,
    patient = null,
    activeGrantedArtefacts = [],
    artefactByConsentId,
    hiForm,
    setHiForm,
    hiSubmitError = null,
    prefillHealthInfoFormFromArtefact,
    toggleRequestedHiType,
    handleSubmitHealthInfoRequest,
    ALL_HI_TYPE_FILTERS = [],
    hiRequests = [],
    selectedHiKey = '',
    setSelectedHiKey,
    hiDetail = null,
    onNavigateTab,
    formatDateTime,
    statusBadgeClass,
}) => {
    const [activeStep, setActiveStep] = useState(3);
    const [clockMs, setClockMs] = useState(0);

    useEffect(() => {
        const initTimer = setTimeout(() => setClockMs(Date.now()), 0);
        const tickTimer = setInterval(() => setClockMs(Date.now()), 15000);
        return () => {
            clearTimeout(initTimer);
            clearInterval(tickTimer);
        };
    }, []);

    const selectedArt = hiForm.consentId && artefactByConsentId ? artefactByConsentId.get(hiForm.consentId) : null;
    const availableHiTypes = (selectedArt && Array.isArray(selectedArt.hiTypes) && selectedArt.hiTypes.length > 0)
        ? selectedArt.hiTypes
        : ALL_HI_TYPE_FILTERS;

    const toLocalInputBound = (rawIso, { roundUpMinute = false } = {}) => {
        if (!rawIso) return undefined;
        const raw = new Date(rawIso);
        if (Number.isNaN(raw.getTime())) return undefined;
        const d = (roundUpMinute && (raw.getSeconds() !== 0 || raw.getMilliseconds() !== 0))
            ? new Date(Math.ceil(raw.getTime() / 60000) * 60000)
            : raw;
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    const artFromMs = selectedArt?.permission?.dateRange?.from ? new Date(selectedArt.permission.dateRange.from).getTime() : NaN;
    const artToMs = selectedArt?.permission?.dateRange?.to ? new Date(selectedArt.permission.dateRange.to).getTime() : NaN;
    const reqFromMs = hiForm.dateFrom ? new Date(hiForm.dateFrom).getTime() : NaN;
    const reqToMs = hiForm.dateTo ? new Date(hiForm.dateTo).getTime() : NaN;
    const artEraseMs = selectedArt?.permission?.dataEraseAt ? new Date(selectedArt.permission.dataEraseAt).getTime() : NaN;
    const selectedArtInactive = Boolean(
        selectedArt && (
            selectedArt.status !== 'GRANTED' ||
            selectedArt.revokedAt ||
            selectedArt.supersededByConsentId ||
            (!Number.isNaN(artEraseMs) && clockMs > 0 && artEraseMs <= clockMs)
        )
    );
    const dateOutsideConsentedRange = Boolean(
        selectedArt && (
            (!Number.isNaN(reqFromMs) && !Number.isNaN(artFromMs) && reqFromMs < artFromMs) ||
            (!Number.isNaN(reqToMs) && !Number.isNaN(artToMs) && reqToMs > artToMs) ||
            (!Number.isNaN(reqFromMs) && !Number.isNaN(reqToMs) && reqFromMs > reqToMs)
        )
    );
    let minDateBound = toLocalInputBound(selectedArt?.permission?.dateRange?.from, { roundUpMinute: true });
    if (minDateBound && !Number.isNaN(artToMs) && new Date(minDateBound).getTime() > artToMs) {
        minDateBound = toLocalInputBound(selectedArt?.permission?.dateRange?.from, { roundUpMinute: false });
    }
    const maxDateBound = toLocalInputBound(selectedArt?.permission?.dateRange?.to);

    const artefactContexts = Array.isArray(selectedArt?.careContexts) ? selectedArt.careContexts : [];
    const selectedCareContextSet = new Set(
        String(hiForm.careContextRefsText || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
    );

    const toggleCareContextRef = (ref) => {
        const next = new Set(selectedCareContextSet);
        if (next.has(ref)) next.delete(ref);
        else next.add(ref);
        setHiForm((p) => ({ ...p, careContextRefsText: Array.from(next).join(', ') }));
    };

    const stepDone = {
        1: Boolean(patient?._id || selectedArt?.patientId),
        2: Boolean(selectedArt?.patientAbhaAddress || patient?.abdm?.abhaAddress),
        3: Boolean(hiForm.consentId?.trim()),
        4: hiForm.requestedHiTypes.length > 0,
        5: Boolean(hiForm.dateFrom || selectedArt?.permission?.dateRange?.from),
        6: Boolean(hiForm.consentId?.trim() && (availableHiTypes.length === 0 || hiForm.requestedHiTypes.length > 0)),
        7: Boolean(hiRequests.some((r) => r.consentId === hiForm.consentId)),
        8: Boolean(hiDetail?.transactionId || hiRequests.length > 0),
    };

    const recentRequests = Array.isArray(hiRequests) ? hiRequests.slice(0, 8) : [];

    return (
        <div className="abdm-m3-list" data-testid="abdm-hiu-hi-workflow">
            {!canInitiate ? (
                <div className="abdm-m3-banner abdm-m3-banner-info">
                    <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                        Your role has read-only visibility into Health Information Requests. Initiating new ABDM Health Information requests requires an authorized practitioner, nurse, or consent manager.
                    </span>
                </div>
            ) : (
                <form className="abdm-m3-card" onSubmit={handleSubmitHealthInfoRequest}>
                    <div className="abdm-m3-row-between" style={{ marginBottom: 12 }}>
                        <div>
                            <h4 style={{ margin: 0, fontSize: '0.96rem' }}>Guided Health Information Request Workflow</h4>
                            <p style={{ margin: '2px 0 0', fontSize: '0.76rem', color: '#64748b' }}>
                                Validated against granted ABDM Consent Artefact permissions and Fidelius Wei25519 key generation.
                            </p>
                        </div>
                        <span className={`abdm-m3-badge ${fideliusReady ? 'abdm-m3-badge-granted' : 'abdm-m3-badge-warn'}`}>
                            {fideliusReady ? 'M3-E Fidelius Wei25519 Active' : 'M3-E Crypto Fail-Closed'}
                        </span>
                    </div>

                    <div className="abdm-m3-stepper" aria-label="8-Step Health Information Request Guide">
                        {WIZARD_STEPS.map((st) => (
                            <button
                                key={st.id}
                                type="button"
                                className={`abdm-m3-step ${activeStep === st.id ? 'active' : (stepDone[st.id] ? 'done' : '')}`}
                                onClick={() => setActiveStep(st.id)}
                            >
                                <span className="abdm-m3-step-num">{st.id}</span>
                                <span>{st.title}</span>
                            </button>
                        ))}
                    </div>

                    {hiSubmitError && (
                        <div className="abdm-m3-banner abdm-m3-banner-error" role="alert">
                            <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>{hiSubmitError.code}:</strong> {hiSubmitError.message}
                            </div>
                        </div>
                    )}

                    {/* Step 1 & 2 Banner */}
                    <div className="abdm-m3-card abdm-m3-card-muted" style={{ marginBottom: 12, padding: 11 }}>
                        <div className="abdm-m3-row-between">
                            <div style={{ fontSize: '0.8rem' }}>
                                <strong>Steps 1–2 • Patient &amp; ABHA Identity:</strong>{' '}
                                {patient?.name
                                    ? `${patient.name} (ID …${String(patient._id || '').slice(-6)})`
                                    : (selectedArt?.patientAbhaAddress ? `Linked via Artefact (${selectedArt.patientAbhaAddress})` : 'Select a patient from Patient Search or choose a granted Consent Artefact below.')}
                            </div>
                            <button
                                type="button"
                                className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                onClick={() => onNavigateTab?.('patients')}
                            >
                                <FiSearch /> Search Tenant Patient
                            </button>
                        </div>
                    </div>

                    {/* Step 3 & 5 Fields */}
                    <div className="abdm-m3-form-grid">
                        <div className="abdm-m3-field">
                            <label>Step 3 • Granted Consent Artefact ID *</label>
                            {activeGrantedArtefacts.length > 0 ? (
                                <select
                                    value={hiForm.consentId}
                                    onChange={(e) => {
                                        const art = artefactByConsentId?.get(e.target.value);
                                        if (art) {
                                            prefillHealthInfoFormFromArtefact(art);
                                        } else {
                                            setHiForm((p) => ({ ...p, consentId: e.target.value }));
                                        }
                                        setActiveStep(4);
                                    }}
                                    required
                                >
                                    <option value="">Select granted consent artefact...</option>
                                    {activeGrantedArtefacts.map((a) => (
                                        <option key={a.consentId} value={a.consentId}>
                                            {a.consentId.slice(0, 14)}... ({a.hip?.name || a.hip?.id || 'HIP'} • {a.permission?.accessMode})
                                        </option>
                                    ))}
                                </select>
                            ) : (
                                <input
                                    type="text"
                                    value={hiForm.consentId}
                                    onChange={(e) => setHiForm((p) => ({ ...p, consentId: e.target.value }))}
                                    placeholder="Granted consentId UUID (none active — create consent first)"
                                    required
                                />
                            )}
                        </div>
                        <div className="abdm-m3-field">
                            <label>Consented Source HIP ID</label>
                            <input
                                type="text"
                                value={hiForm.hipId}
                                onChange={(e) => setHiForm((p) => ({ ...p, hipId: e.target.value }))}
                                placeholder="Resolved from artefact or HIP ID"
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Step 5 • Narrowed Date From</label>
                            <input
                                type="datetime-local"
                                step="60"
                                min={minDateBound}
                                max={maxDateBound}
                                value={hiForm.dateFrom}
                                onChange={(e) => setHiForm((p) => ({ ...p, dateFrom: e.target.value }))}
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Step 5 • Narrowed Date To</label>
                            <input
                                type="datetime-local"
                                step="60"
                                min={minDateBound}
                                max={maxDateBound}
                                value={hiForm.dateTo}
                                onChange={(e) => setHiForm((p) => ({ ...p, dateTo: e.target.value }))}
                            />
                        </div>
                    </div>

                    {selectedArt && (
                        <div className="abdm-m3-meta-grid" style={{ marginTop: 10 }}>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Purpose / Mode</span>
                                <span className="abdm-m3-meta-val">
                                    {selectedArt.purpose?.code || 'CAREMGT'} • {selectedArt.permission?.accessMode || 'VIEW'}
                                </span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Consent Data Range</span>
                                <span className="abdm-m3-meta-val">
                                    {formatDateTime?.(selectedArt.permission?.dateRange?.from)} → {formatDateTime?.(selectedArt.permission?.dateRange?.to)}
                                </span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Frequency Quota</span>
                                <span className="abdm-m3-meta-val">
                                    {selectedArt.permission?.frequency?.unit || 'DAY'} / {selectedArt.permission?.frequency?.value || 1} (repeats: {selectedArt.permission?.frequency?.repeats ?? 0})
                                </span>
                            </div>
                            <div className="abdm-m3-meta-cell">
                                <span className="abdm-m3-meta-label">Retention Erase At</span>
                                <span className="abdm-m3-meta-val">
                                    {formatDateTime?.(selectedArt.permission?.dataEraseAt)}
                                </span>
                            </div>
                        </div>
                    )}

                    {/* Step 4: HI Types (data-testid="m3-hi-requested-types" MUST always remain mounted cleanly) */}
                    <div style={{ marginTop: 12 }} data-testid="m3-hi-requested-types">
                        <label style={{ fontSize: '0.76rem', fontWeight: 600, color: '#334155', display: 'block', marginBottom: 4 }}>
                            Step 4 • Requested HI Types {selectedArt ? '(Subset of Consented Types)' : '(Optional Narrowing)'}
                        </label>
                        <div className="abdm-m3-hi-grid">
                            {availableHiTypes.map((type) => (
                                <label key={type} className="abdm-m3-hi-option">
                                    <input
                                        type="checkbox"
                                        checked={hiForm.requestedHiTypes.includes(type)}
                                        onChange={() => {
                                            toggleRequestedHiType(type);
                                            setActiveStep(5);
                                        }}
                                    />
                                    <span>{type}</span>
                                </label>
                            ))}
                        </div>
                    </div>

                    {/* Step 5 Care Context Selection from Granted Artefact */}
                    <div style={{ marginTop: 12 }}>
                        <label style={{ fontSize: '0.76rem', fontWeight: 600, color: '#334155', display: 'block', marginBottom: 4 }}>
                            Step 5 • Consented Care Context References
                        </label>
                        {artefactContexts.length > 0 && (
                            <div className="abdm-m3-hi-grid" style={{ marginBottom: 8 }}>
                                {artefactContexts.map((ctx) => {
                                    const ref = ctx.careContextReference;
                                    return (
                                        <label key={ref} className="abdm-m3-hi-option">
                                            <input
                                                type="checkbox"
                                                checked={selectedCareContextSet.has(ref)}
                                                onChange={() => toggleCareContextRef(ref)}
                                            />
                                            <span className="abdm-m3-mono">{ref}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        )}
                        <div className="abdm-m3-field">
                            <input
                                type="text"
                                value={hiForm.careContextRefsText}
                                onChange={(e) => setHiForm((p) => ({ ...p, careContextRefsText: e.target.value }))}
                                placeholder="Optional comma-separated care context refs (blank uses granted artefact contexts)"
                            />
                        </div>
                    </div>

                    {(selectedArtInactive || dateOutsideConsentedRange) && (
                        <div className="abdm-m3-banner abdm-m3-banner-error" style={{ marginTop: 10 }} role="alert">
                            <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                {selectedArtInactive
                                    ? 'Selected Consent Artefact is revoked, expired, or superseded and cannot authorize a Health Information request.'
                                    : 'Requested Date From / Date To must stay within the granted Consent Artefact date range.'}
                            </div>
                        </div>
                    )}

                    {/* Step 6 & 7: Review + Submit */}
                    <div className="abdm-m3-card abdm-m3-card-muted" style={{ marginTop: 12, padding: 12 }}>
                        <div className="abdm-m3-row-between">
                            <div style={{ fontSize: '0.78rem', color: '#334155' }}>
                                <strong>Step 6–7 • Review &amp; Dispatch:</strong>{' '}
                                Consent <span className="abdm-m3-mono">{hiForm.consentId ? hiForm.consentId.slice(0, 14) : 'Not Selected'}</span>
                                {' • '}HI Types: <strong>{hiForm.requestedHiTypes.length}</strong>
                                {' • '}Fidelius Ephemeral Key: <strong>Server-Generated Wei25519</strong>
                            </div>
                            <button
                                type="submit"
                                className="abdm-m3-btn abdm-m3-btn-primary"
                                disabled={actionBusy || selectedArtInactive || dateOutsideConsentedRange}
                            >
                                <FiSend /> {actionBusy ? 'Submitting...' : 'Submit Health Info Request'}
                            </button>
                        </div>
                    </div>

                    {/* Step 8 Live Status Box */}
                    {hiDetail && (
                        <div className="abdm-m3-banner abdm-m3-banner-success" style={{ marginTop: 12, marginBottom: 0, justifyContent: 'space-between', alignItems: 'center' }}>
                            <div>
                                <strong>Step 8 • Latest Transaction Status ({hiDetail.status}):</strong>{' '}
                                <span className="abdm-m3-mono">{hiDetail.transactionId || hiDetail.requestId}</span>
                            </div>
                            <button
                                type="button"
                                className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                onClick={() => onNavigateTab?.('monitoring')}
                            >
                                Inspect Live Pipeline <FiArrowRight />
                            </button>
                        </div>
                    )}
                </form>
            )}

            <div className="abdm-m3-card">
                <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                    <strong style={{ fontSize: '0.9rem' }}>Recent Health Information Requests</strong>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                        onClick={() => onNavigateTab?.('monitoring')}
                    >
                        <FiActivity /> Open Exchange Monitor
                    </button>
                </div>
                {recentRequests.length === 0 ? (
                    <div className="abdm-m3-empty">No Health Information requests submitted yet.</div>
                ) : (
                    <div className="abdm-m3-table-wrap">
                        <table className="abdm-m3-table">
                            <thead>
                                <tr>
                                    <th>Transaction / Request ID</th>
                                    <th>Patient</th>
                                    <th>Consent ID</th>
                                    <th>Source HIP</th>
                                    <th>Pages</th>
                                    <th>Status</th>
                                    <th>Action</th>
                                </tr>
                            </thead>
                            <tbody>
                                {recentRequests.map((r) => {
                                    const key = r.requestId || r.transactionId || r._id;
                                    const receivedCount = Array.isArray(r.receivedPages) ? r.receivedPages.length : 0;
                                    return (
                                        <tr key={key}>
                                            <td className="abdm-m3-mono">{r.transactionId || r.requestId}</td>
                                            <td>{r.patientSummary?.name || (r.patientId ? `Patient …${String(r.patientId).slice(-6)}` : '—')}</td>
                                            <td className="abdm-m3-mono">{String(r.consentId || '').slice(0, 14)}</td>
                                            <td>{r.hipId || '—'}</td>
                                            <td>{receivedCount}{r.expectedPageCount ? ` / ${r.expectedPageCount}` : ''}</td>
                                            <td><span className={statusBadgeClass?.(r.status) || 'abdm-m3-badge'}>{r.status}</span></td>
                                            <td>
                                                <button
                                                    type="button"
                                                    className={`abdm-m3-btn abdm-m3-btn-sm ${selectedHiKey === key ? 'abdm-m3-btn-primary' : 'abdm-m3-btn-outline'}`}
                                                    onClick={() => {
                                                        setSelectedHiKey?.(key);
                                                        onNavigateTab?.('monitoring');
                                                    }}
                                                >
                                                    <FiCheckCircle /> Monitor
                                                </button>
                                            </td>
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

export default AbdmHiuRequestWorkflowPanel;
