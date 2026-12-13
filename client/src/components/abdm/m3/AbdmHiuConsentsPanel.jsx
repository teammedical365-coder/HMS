import React, { useEffect, useState } from 'react';
import {
    FiSend,
    FiShield,
    FiSearch,
    FiRefreshCw,
    FiAlertTriangle,
    FiDownload,
    FiActivity,
    FiClock,
} from 'react-icons/fi';
import { maskAbhaDisplay } from '../../../utils/m3FhirViewer';

const AbdmHiuConsentsPanel = ({
    patient = null,
    canInitiate = false,
    showCreateForm = false,
    setShowCreateForm,
    consentForm,
    setConsentForm,
    handleCreateConsent,
    actionBusy = false,
    PURPOSE_OPTIONS = [],
    ACCESS_MODES = [],
    FREQUENCY_UNITS = [],
    ALL_HI_TYPE_FILTERS = [],
    CLINICAL_HI_TYPES = [],
    toggleAllowInvoice,
    toggleHiType,
    applyConsentPreset,
    consentSearch = '',
    setConsentSearch,
    consentStatusFilter = 'ALL',
    setConsentStatusFilter,
    consentPurposeFilter = 'ALL',
    setConsentPurposeFilter,
    consentDateFrom = '',
    setConsentDateFrom,
    consentDateTo = '',
    setConsentDateTo,
    setConsentPage,
    consentPage = 1,
    consentTotalPages = 1,
    pagedConsents = [],
    loading = false,
    selectedConsentKey = '',
    setSelectedConsentKey,
    detailLoading = false,
    consentDetail = null,
    handleSyncConsent,
    handleFetchArtefact,
    prefillHealthInfoFormFromArtefact,
    formatDateTime,
    statusBadgeClass,
}) => {
    const [clockMs, setClockMs] = useState(0);

    useEffect(() => {
        const initTimer = setTimeout(() => setClockMs(Date.now()), 0);
        const tickTimer = setInterval(() => setClockMs(Date.now()), 15000);
        return () => {
            clearTimeout(initTimer);
            clearInterval(tickTimer);
        };
    }, []);

    return (
        <div data-testid="abdm-hiu-consents-panel">
            {showCreateForm && canInitiate && (
                <form className="abdm-m3-card abdm-m3-card-muted" style={{ marginBottom: 16 }} onSubmit={handleCreateConsent}>
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <div>
                            <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Create ABDM HIE-CM v3 Consent Request</h4>
                            <p style={{ margin: '2px 0 0', fontSize: '0.76rem', color: '#64748b' }}>
                                Patient ABHA approval happens asynchronously in the ABHA PHR App; status arrives via signed callbacks.
                            </p>
                        </div>
                    </div>

                    <div className="abdm-m3-form-grid">
                        <div className="abdm-m3-field">
                            <label>Hospital Patient ID *</label>
                            <input
                                type="text"
                                value={consentForm.patientId}
                                disabled={Boolean(patient?._id)}
                                onChange={(e) => setConsentForm((p) => ({ ...p, patientId: e.target.value }))}
                                placeholder="24-char Patient ID"
                                required
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Patient ABHA Address *</label>
                            <input
                                type="text"
                                value={consentForm.patientAbhaAddress}
                                onChange={(e) => setConsentForm((p) => ({ ...p, patientAbhaAddress: e.target.value }))}
                                placeholder="e.g. patient.name@sbx"
                                required
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Target HIP ID (Optional)</label>
                            <input
                                type="text"
                                value={consentForm.hipId}
                                onChange={(e) => setConsentForm((p) => ({ ...p, hipId: e.target.value }))}
                                placeholder="Leave blank for broad discovery"
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Purpose *</label>
                            <select
                                value={consentForm.purposeCode}
                                onChange={(e) => setConsentForm((p) => ({ ...p, purposeCode: e.target.value }))}
                            >
                                {PURPOSE_OPTIONS.map((opt) => (
                                    <option key={opt.code} value={opt.code}>{opt.label}</option>
                                ))}
                            </select>
                        </div>
                        <div className="abdm-m3-field">
                            <label>Access Mode *</label>
                            <select
                                value={consentForm.accessMode}
                                onChange={(e) => setConsentForm((p) => ({ ...p, accessMode: e.target.value }))}
                            >
                                {ACCESS_MODES.map((m) => (
                                    <option key={m} value={m}>{m}</option>
                                ))}
                            </select>
                        </div>
                        <div className="abdm-m3-field">
                            <label>Date Range From *</label>
                            <input
                                type="datetime-local"
                                step="60"
                                value={consentForm.dateFrom}
                                onChange={(e) => setConsentForm((p) => ({ ...p, dateFrom: e.target.value }))}
                                required
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Date Range To *</label>
                            <input
                                type="datetime-local"
                                step="60"
                                value={consentForm.dateTo}
                                onChange={(e) => setConsentForm((p) => ({ ...p, dateTo: e.target.value }))}
                                required
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Data Erase At (Expiry) *</label>
                            <input
                                type="datetime-local"
                                step="60"
                                value={consentForm.dataEraseAt}
                                onChange={(e) => setConsentForm((p) => ({ ...p, dataEraseAt: e.target.value }))}
                                required
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Frequency Unit</label>
                            <select
                                value={consentForm.frequencyUnit}
                                onChange={(e) => setConsentForm((p) => ({ ...p, frequencyUnit: e.target.value }))}
                            >
                                {FREQUENCY_UNITS.map((u) => (
                                    <option key={u} value={u}>{u}</option>
                                ))}
                            </select>
                        </div>
                        <div className="abdm-m3-field">
                            <label>Frequency Value / Repeats</label>
                            <div style={{ display: 'flex', gap: 6 }}>
                                <input
                                    type="number"
                                    min="1"
                                    max="366"
                                    value={consentForm.frequencyValue}
                                    onChange={(e) => setConsentForm((p) => ({ ...p, frequencyValue: e.target.value }))}
                                    style={{ width: '50%' }}
                                    title="Frequency value"
                                />
                                <input
                                    type="number"
                                    min="0"
                                    max="100"
                                    value={consentForm.frequencyRepeats}
                                    onChange={(e) => setConsentForm((p) => ({ ...p, frequencyRepeats: e.target.value }))}
                                    style={{ width: '50%' }}
                                    title="Max repeats"
                                />
                            </div>
                        </div>
                        <div className="abdm-m3-field">
                            <label>Requester Name *</label>
                            <input
                                type="text"
                                value={consentForm.requesterName}
                                onChange={(e) => setConsentForm((p) => ({ ...p, requesterName: e.target.value }))}
                                placeholder="Dr. Full Name"
                                required
                            />
                        </div>
                        <div className="abdm-m3-field">
                            <label>Registration Type *</label>
                            <select
                                value={consentForm.requesterRegType}
                                onChange={(e) => setConsentForm((p) => ({ ...p, requesterRegType: e.target.value }))}
                            >
                                <option value="REGNO">REGNO</option>
                                <option value="NMC">NMC</option>
                            </select>
                        </div>
                        <div className="abdm-m3-field">
                            <label>Practitioner Reg No. *</label>
                            <input
                                type="text"
                                value={consentForm.requesterRegNumber}
                                onChange={(e) => setConsentForm((p) => ({ ...p, requesterRegNumber: e.target.value }))}
                                placeholder="e.g. MH-12345"
                                required
                            />
                        </div>
                    </div>

                    <div style={{ marginTop: 12 }}>
                        <div className="abdm-m3-row-between" style={{ marginBottom: 6, gap: 8, flexWrap: 'wrap' }}>
                            <label style={{ fontSize: '0.76rem', fontWeight: 600, color: '#334155' }}>HI Types *</label>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                {applyConsentPreset && (
                                    <>
                                        <button
                                            type="button"
                                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                            onClick={() => applyConsentPreset('ALL_8_HI')}
                                        >
                                            Select All 8 HI Types
                                        </button>
                                        <button
                                            type="button"
                                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                            onClick={() => applyConsentPreset('EXPIRY_5_MIN')}
                                        >
                                            +5 Min Expiry
                                        </button>
                                        <button
                                            type="button"
                                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                            onClick={() => applyConsentPreset('TODAY_SO_FAR')}
                                        >
                                            Today Range
                                        </button>
                                    </>
                                )}
                                <label
                                    htmlFor="m3-allow-invoice-checkbox"
                                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.76rem', fontWeight: 600, color: '#1e3a8a', cursor: 'pointer' }}
                                >
                                    <input
                                        id="m3-allow-invoice-checkbox"
                                        data-testid="m3-allow-invoice-toggle"
                                        type="checkbox"
                                        checked={Boolean(consentForm.allowInvoice)}
                                        onChange={(e) => toggleAllowInvoice(e.target.checked)}
                                    />
                                    <span>Allow Invoice HI Type (Billing)</span>
                                </label>
                            </div>
                        </div>
                        <div className="abdm-m3-hi-grid">
                            {(consentForm.allowInvoice ? ALL_HI_TYPE_FILTERS : CLINICAL_HI_TYPES).map((type) => (
                                <label key={type} className="abdm-m3-hi-option">
                                    <input
                                        type="checkbox"
                                        checked={consentForm.hiTypes.includes(type)}
                                        onChange={() => toggleHiType(type)}
                                    />
                                    <span>{type}</span>
                                </label>
                            ))}
                        </div>
                    </div>

                    <div style={{ marginTop: 14, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-secondary"
                            onClick={() => setShowCreateForm(false)}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            className="abdm-m3-btn abdm-m3-btn-primary"
                            disabled={actionBusy}
                        >
                            <FiSend /> {actionBusy ? 'Submitting...' : 'Submit Consent Request'}
                        </button>
                    </div>
                </form>
            )}

            <div className="abdm-m3-banner abdm-m3-banner-info" style={{ marginBottom: 12 }}>
                <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                <span>
                    <strong>ABDM HIE-CM v3 Consent Lifecycle Boundary:</strong> Grant, Deny, and Revoke actions are executed by the patient in their ABHA PHR App and delivered to this HIU asynchronously via signed ABDM Gateway callbacks (`hiu/notify`). Use <strong>Sync Status</strong> or <strong>Fetch Artefact</strong> for Gateway polling.
                </span>
            </div>

            <div className="abdm-m3-filter-bar">
                <div className="abdm-m3-search-wrap">
                    <FiSearch className="abdm-m3-search-icon" />
                    <input
                        type="text"
                        value={consentSearch}
                        onChange={(e) => { setConsentSearch(e.target.value); setConsentPage(1); }}
                        placeholder="Search Patient, Consent ID, ABHA, Purpose, HI Type..."
                        className="abdm-m3-search-input"
                    />
                </div>
                <div className="abdm-m3-filter-controls">
                    <select
                        value={consentPurposeFilter}
                        onChange={(e) => { setConsentPurposeFilter?.(e.target.value); setConsentPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Filter by consent purpose"
                    >
                        <option value="ALL">All Purposes</option>
                        {PURPOSE_OPTIONS.map((p) => (
                            <option key={p.code} value={p.code}>{p.code}</option>
                        ))}
                    </select>
                    <input
                        type="date"
                        value={consentDateFrom}
                        onChange={(e) => { setConsentDateFrom?.(e.target.value); setConsentPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Consent filter from date"
                        title="Created on or after"
                    />
                    <input
                        type="date"
                        value={consentDateTo}
                        onChange={(e) => { setConsentDateTo?.(e.target.value); setConsentPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Consent filter to date"
                        title="Created on or before"
                    />
                </div>
                <div className="abdm-m3-filter-pills">
                    {['ALL', 'GRANTED', 'PENDING', 'INACTIVE'].map((flt) => (
                        <button
                            key={flt}
                            type="button"
                            className={`abdm-m3-pill-btn ${consentStatusFilter === flt ? 'active' : ''}`}
                            onClick={() => { setConsentStatusFilter(flt); setConsentPage(1); }}
                        >
                            {flt}
                        </button>
                    ))}
                </div>
            </div>

            <div className="abdm-m3-split">
                <div>
                    <div className="abdm-m3-list">
                        {pagedConsents.length === 0 ? (
                            <div className="abdm-m3-empty">
                                {loading ? 'Loading consent requests...' : 'No HIU consent requests match the current filters.'}
                            </div>
                        ) : (
                            pagedConsents.map((c) => {
                                const key = c.consentRequestId || c.requestId || c._id || c.id;
                                const isSelected = selectedConsentKey === key;
                                const patDisplay = c.patientSummary?.name || patient?.name || (c.patientId ? `Patient …${String(c.patientId).slice(-6)}` : 'Tenant Patient');
                                const listEraseMs = c.permission?.dataEraseAt ? new Date(c.permission.dataEraseAt).getTime() : NaN;
                                const listLiveExpired = Boolean(
                                    c.status === 'GRANTED' && clockMs > 0 && !Number.isNaN(listEraseMs) && listEraseMs <= clockMs
                                );
                                const listStatus = c.revokedAt ? 'REVOKED' : (listLiveExpired ? 'EXPIRED' : c.status);
                                return (
                                    <div
                                        key={key}
                                        className={`abdm-m3-list-item ${isSelected ? 'selected' : ''}`}
                                        onClick={() => setSelectedConsentKey(key)}
                                    >
                                        <div className="abdm-m3-row-between">
                                            <div>
                                                <div style={{ fontWeight: 700, fontSize: '0.84rem', color: '#0f172a' }}>{patDisplay}</div>
                                                <span className="abdm-m3-mono" style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                                    {c.consentRequestId || `Req:${String(c.requestId || key).slice(0, 14)}`}
                                                </span>
                                            </div>
                                            <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                                                {c.scopeEdited && <span className="abdm-m3-chip">Edited</span>}
                                                <span className={statusBadgeClass(listStatus)}>{listStatus}</span>
                                            </span>
                                        </div>
                                        <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 6 }}>
                                            <span>ABHA: <strong>{c.patientAbhaAddressMasked || maskAbhaDisplay(c.patientAbhaAddress) || '—'}</strong></span>
                                            {' • '}
                                            <span>Purpose: <strong>{c.purpose?.code || '—'}</strong></span>
                                            {' • '}
                                            <span>Mode: <strong>{c.permission?.accessMode || '—'}</strong></span>
                                        </div>
                                        <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: 3 }}>
                                            Created: {formatDateTime(c.createdAt)} • Range:{' '}
                                            {formatDateTime(c.permission?.dateRange?.from)} → {formatDateTime(c.permission?.dateRange?.to)}
                                            {' • '}Expiry: {formatDateTime(c.permission?.dataEraseAt)}
                                            {c.revokedAt ? ` • Revoked: ${formatDateTime(c.revokedAt)}` : ''}
                                            {!c.revokedAt && c.deniedAt ? ` • Denied: ${formatDateTime(c.deniedAt)}` : ''}
                                            {!c.revokedAt && !c.deniedAt && c.expiredAt ? ` • Expired: ${formatDateTime(c.expiredAt)}` : ''}
                                        </div>
                                        {(c.errorCode || c.errorMessage) && (
                                            <div style={{ fontSize: '0.72rem', color: '#b91c1c', marginTop: 3 }}>
                                                <strong>{c.errorCode || 'ERROR'}:</strong> {c.errorMessage || 'Consent error recorded'}
                                            </div>
                                        )}
                                        <div className="abdm-m3-chips" style={{ marginTop: 6 }}>
                                            {(c.hiTypes || []).slice(0, 4).map((t) => (
                                                <span key={t} className="abdm-m3-chip">{t}</span>
                                            ))}
                                            {(c.hiTypes || []).length > 4 && (
                                                <span className="abdm-m3-chip">+{c.hiTypes.length - 4}</span>
                                            )}
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                    {consentTotalPages > 1 && (
                        <div className="abdm-m3-pagination">
                            <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={consentPage <= 1} onClick={() => setConsentPage((p) => p - 1)}>Prev</button>
                            <span>Page {consentPage} / {consentTotalPages}</span>
                            <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={consentPage >= consentTotalPages} onClick={() => setConsentPage((p) => p + 1)}>Next</button>
                        </div>
                    )}
                </div>

                <div className="abdm-m3-card">
                    {!selectedConsentKey ? (
                        <div className="abdm-m3-empty">Select a consent request to inspect its patient, requester, permission details, artefacts, and lifecycle timeline.</div>
                    ) : detailLoading ? (
                        <div className="abdm-m3-empty">Loading consent request detail...</div>
                    ) : !consentDetail?.consentRequest ? (
                        <div className="abdm-m3-empty">Consent request detail unavailable.</div>
                    ) : (() => {
                        const reqObj = consentDetail.consentRequest;
                        const detailEraseMs = reqObj.permission?.dataEraseAt ? new Date(reqObj.permission.dataEraseAt).getTime() : NaN;
                        const detailLiveExpired = Boolean(
                            reqObj.status === 'GRANTED' && clockMs > 0 && !Number.isNaN(detailEraseMs) && detailEraseMs <= clockMs
                        );
                        const detailStatus = reqObj.revokedAt ? 'REVOKED' : (detailLiveExpired ? 'EXPIRED' : reqObj.status);
                        const origRequestedHiTypes = (Array.isArray(reqObj.requestedHiTypes) && reqObj.requestedHiTypes.length > 0)
                            ? reqObj.requestedHiTypes
                            : (consentDetail.editSummary?.requestedHiTypes || reqObj.hiTypes || []);
                        const effectiveGrantedHiTypes = (Array.isArray(reqObj.grantedHiTypes) && reqObj.grantedHiTypes.length > 0)
                            ? reqObj.grantedHiTypes
                            : (consentDetail.editSummary?.grantedHiTypes || ((reqObj.status === 'GRANTED' || (consentDetail.artefacts || []).length > 0) ? (reqObj.hiTypes || []) : []));
                        const grantedHiSet = new Set(effectiveGrantedHiTypes);
                        const origHiSet = new Set(origRequestedHiTypes);
                        const origReqPerm = reqObj.requestedPermission || consentDetail.editSummary?.requestedPermission || reqObj.permission;
                        const grantedPerm = reqObj.grantedPermission || consentDetail.editSummary?.grantedPermission || ((reqObj.status === 'GRANTED' || (consentDetail.artefacts || []).length > 0) ? reqObj.permission : null);
                        const cbStatus = consentDetail.callbackStatus || reqObj.callbackSummary || null;
                        const linkedHiReqs = Array.isArray(consentDetail.hiRequests) ? consentDetail.hiRequests : [];

                        return (
                        <div>
                            <div className="abdm-m3-row-between">
                                <div>
                                    <h4 style={{ margin: 0, fontSize: '0.94rem' }}>Consent Request Details</h4>
                                    <div className="abdm-m3-mono" style={{ color: '#64748b', fontSize: '0.73rem' }}>
                                        Gateway ID: {reqObj.consentRequestId || 'Awaiting on-init'}
                                        {reqObj.requestId ? ` • Outbound Request ID: ${reqObj.requestId}` : ''}
                                    </div>
                                </div>
                                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                                    {((reqObj.version || 1) > 1 || reqObj.scopeEdited) && (
                                        <span className="abdm-m3-chip">v{reqObj.version || 1} (PHR Edited)</span>
                                    )}
                                    <span className={statusBadgeClass(detailStatus)}>
                                        {detailStatus}
                                    </span>
                                    {canInitiate && reqObj.consentRequestId &&
                                        !['REVOKED', 'DENIED', 'EXPIRED'].includes(String(detailStatus || '').toUpperCase()) && (
                                        <button
                                            type="button"
                                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                            disabled={actionBusy}
                                            onClick={() => handleSyncConsent(reqObj.consentRequestId)}
                                        >
                                            <FiRefreshCw /> Sync Status
                                        </button>
                                    )}
                                    {canInitiate && ['FAILED', 'DENIED', 'EXPIRED', 'REVOKED'].includes(String(detailStatus || '').toUpperCase()) && setConsentForm && setShowCreateForm && (
                                        <button
                                            type="button"
                                            className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                                            onClick={() => {
                                                setConsentForm((p) => ({
                                                    ...p,
                                                    patientId: reqObj.patientId || p.patientId,
                                                    purposeCode: reqObj.purpose?.code || p.purposeCode,
                                                    accessMode: origReqPerm?.accessMode || p.accessMode,
                                                    hiTypes: origRequestedHiTypes.length > 0 ? [...origRequestedHiTypes] : p.hiTypes,
                                                }));
                                                setShowCreateForm(true);
                                            }}
                                        >
                                            <FiRefreshCw /> Re-create Request
                                        </button>
                                    )}
                                </div>
                            </div>

                            <div className="abdm-m3-meta-grid">
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Patient / Masked ABHA</span>
                                    <span className="abdm-m3-meta-val">
                                        {reqObj.patientSummary?.name || patient?.name || 'Patient'}{' '}
                                        ({reqObj.patientAbhaAddressMasked || maskAbhaDisplay(reqObj.patientAbhaAddress) || '—'})
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Requester</span>
                                    <span className="abdm-m3-meta-val">
                                        {reqObj.requester?.name || '—'}
                                        {reqObj.requester?.identifier?.value
                                            ? ` (${reqObj.requester.identifier.type || 'REGNO'}: ${reqObj.requester.identifier.value})`
                                            : ''}
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Purpose / Mode</span>
                                    <span className="abdm-m3-meta-val">{reqObj.purpose?.code} • {reqObj.permission?.accessMode}</span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Frequency</span>
                                    <span className="abdm-m3-meta-val">
                                        {reqObj.permission?.frequency?.unit || 'DAY'} / {reqObj.permission?.frequency?.value || 1} (repeats: {reqObj.permission?.frequency?.repeats ?? 0})
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Requested Validity / Expiry</span>
                                    <span className="abdm-m3-meta-val">
                                        {formatDateTime(origReqPerm?.dateRange?.from)} → {formatDateTime(origReqPerm?.dateRange?.to)} • Erase: {formatDateTime(origReqPerm?.dataEraseAt)}
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Granted Validity / Expiry</span>
                                    <span className="abdm-m3-meta-val">
                                        {grantedPerm
                                            ? `${formatDateTime(grantedPerm?.dateRange?.from)} → ${formatDateTime(grantedPerm?.dateRange?.to)} • Erase: ${formatDateTime(grantedPerm?.dataEraseAt)}`
                                            : 'Awaiting PHR grant'}
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Originally Requested HI Types</span>
                                    <span className="abdm-m3-meta-val">
                                        <div className="abdm-m3-chips" style={{ marginTop: 2 }}>
                                            {origRequestedHiTypes.map((ht) => {
                                                const droppedByPhr = effectiveGrantedHiTypes.length > 0 && !grantedHiSet.has(ht);
                                                return (
                                                    <span
                                                        key={ht}
                                                        className="abdm-m3-chip"
                                                        style={droppedByPhr ? { textDecoration: 'line-through', opacity: 0.65, background: '#fee2e2', color: '#991b1b' } : undefined}
                                                    >
                                                        {ht}{droppedByPhr ? ' (excluded in PHR)' : ''}
                                                    </span>
                                                );
                                            })}
                                        </div>
                                    </span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Granted HI Types</span>
                                    <span className="abdm-m3-meta-val">
                                        {effectiveGrantedHiTypes.length > 0 ? (
                                            <div className="abdm-m3-chips" style={{ marginTop: 2 }}>
                                                {effectiveGrantedHiTypes.map((ht) => {
                                                    const addedByPhr = !origHiSet.has(ht);
                                                    return (
                                                        <span
                                                            key={ht}
                                                            className="abdm-m3-chip"
                                                            style={addedByPhr ? { background: '#dcfce7', color: '#166534' } : undefined}
                                                        >
                                                            {ht}{addedByPhr ? ' (added in PHR)' : ''}
                                                        </span>
                                                    );
                                                })}
                                            </div>
                                        ) : 'Not granted yet'}
                                    </span>
                                </div>
                                {(reqObj.grantedAt || reqObj.revokedAt || reqObj.deniedAt || reqObj.expiredAt) && (
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Lifecycle Timestamp</span>
                                        <span className="abdm-m3-meta-val">
                                            {[
                                                reqObj.grantedAt ? `Granted: ${formatDateTime(reqObj.grantedAt)}` : null,
                                                reqObj.revokedAt ? `Revoked: ${formatDateTime(reqObj.revokedAt)}` : null,
                                                reqObj.deniedAt ? `Denied: ${formatDateTime(reqObj.deniedAt)}` : null,
                                                reqObj.expiredAt ? `Expired: ${formatDateTime(reqObj.expiredAt)}` : (detailLiveExpired ? `Expired (dataEraseAt): ${formatDateTime(reqObj.permission?.dataEraseAt)}` : null),
                                            ].filter(Boolean).join(' • ')}
                                        </span>
                                    </div>
                                )}
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Notification &amp; Callback Status</span>
                                    <span className="abdm-m3-meta-val">
                                        {[
                                            `on-init: ${cbStatus?.onInitReceived ? 'OK' : 'Pending'}`,
                                            `hiu/notify: ${cbStatus?.hiuNotifyReceived ? 'OK' : 'Pending'}`,
                                            `on-fetch: ${cbStatus?.onFetchReceivedCount ?? 0}/${cbStatus?.artefactsCount ?? (consentDetail.artefacts || []).length}`,
                                            cbStatus?.lastGatewayCallbackAt ? `Last CB: ${formatDateTime(cbStatus.lastGatewayCallbackAt)}` : null,
                                            cbStatus?.lastStatusSyncedAt ? `Synced: ${formatDateTime(cbStatus.lastStatusSyncedAt)}` : null,
                                        ].filter(Boolean).join(' • ')}
                                    </span>
                                </div>
                            </div>

                            {Array.isArray(reqObj.previousVersions) && reqObj.previousVersions.length > 0 && (
                                <div className="abdm-m3-banner abdm-m3-banner-info" style={{ marginBottom: 10 }}>
                                    <FiClock style={{ marginTop: 2, flexShrink: 0 }} />
                                    <div>
                                        <strong>Consent Edit History ({reqObj.previousVersions.length} prior version(s)):</strong>
                                        <div style={{ marginTop: 4, fontSize: '0.76rem' }}>
                                            {reqObj.previousVersions.map((pv, pvIdx) => (
                                                <div key={`${pv.version}-${pvIdx}`} style={{ marginBottom: 2 }}>
                                                    <strong>v{pv.version}</strong> ({pv.reason || 'PHR_EDIT'}) • {formatDateTime(pv.modifiedAt)} — HI Types:{' '}
                                                    {(pv.hiTypes || []).join(', ') || '—'}
                                                    {pv.permission?.dateRange ? ` • Range: ${formatDateTime(pv.permission.dateRange.from)} → ${formatDateTime(pv.permission.dateRange.to)}` : ''}
                                                    {pv.permission?.accessMode ? ` • Mode: ${pv.permission.accessMode}` : ''}
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            )}

                            {reqObj.errorMessage && (
                                <div className="abdm-m3-banner abdm-m3-banner-error">
                                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                    <div>
                                        <strong>{reqObj.errorCode || 'ERROR'}:</strong> {reqObj.errorMessage}
                                    </div>
                                </div>
                            )}

                            <h5 style={{ margin: '12px 0 6px', fontSize: '0.84rem' }}>
                                Linked Artefacts ({(consentDetail.artefacts || []).length})
                            </h5>
                            {(consentDetail.artefacts || []).length === 0 ? (
                                <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '4px 0 10px' }}>No consent artefacts persisted yet.</p>
                            ) : (
                                <div className="abdm-m3-list" style={{ marginBottom: 12 }}>
                                    {consentDetail.artefacts.map((art) => {
                                        const artEraseMs = art?.permission?.dataEraseAt ? new Date(art.permission.dataEraseAt).getTime() : NaN;
                                        const artExpired = Boolean(
                                            art.status === 'EXPIRED' ||
                                            art.supersededByConsentId ||
                                            (clockMs > 0 && !Number.isNaN(artEraseMs) && artEraseMs <= clockMs)
                                        );
                                        const effectiveArtStatus = art.revokedAt
                                            ? 'REVOKED'
                                            : (art.supersededByConsentId ? 'SUPERSEDED' : (artExpired && art.status === 'GRANTED' ? 'EXPIRED' : art.status));
                                        const artUsable = Boolean(art.status === 'GRANTED' && !art.revokedAt && !artExpired);
                                        return (
                                        <div key={art.consentId} className="abdm-m3-card abdm-m3-card-muted" style={{ padding: 10 }}>
                                            <div className="abdm-m3-row-between">
                                                <span className="abdm-m3-mono" style={{ fontWeight: 700 }}>{art.consentId}</span>
                                                <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                                                    {(art.version || 1) > 1 && <span className="abdm-m3-chip">v{art.version}</span>}
                                                    <span className={statusBadgeClass(effectiveArtStatus === 'SUPERSEDED' ? 'EXPIRED' : effectiveArtStatus)}>
                                                        {effectiveArtStatus}
                                                    </span>
                                                </span>
                                            </div>
                                            <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 4 }}>
                                                HIP: <strong>{art.hip?.name || art.hip?.id || '—'}</strong> • Purpose: <strong>{art.purpose?.code || 'CAREMGT'}</strong> • Mode: <strong>{art.permission?.accessMode || '—'}</strong> • Sig: <strong>{art.signatureVerificationStatus || 'NONE'}</strong>
                                            </div>
                                            <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: 3 }}>
                                                Granted Range: {formatDateTime(art.permission?.dateRange?.from)} → {formatDateTime(art.permission?.dateRange?.to)} • Erase At: {formatDateTime(art.permission?.dataEraseAt)}
                                                {art.permission?.frequency ? ` • Freq: ${art.permission.frequency.unit || 'HOUR'}/${art.permission.frequency.value || 1} (repeats: ${art.permission.frequency.repeats ?? 0})` : ''}
                                            </div>
                                            <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: 2 }}>
                                                Fetched: {art.fetchedAt ? formatDateTime(art.fetchedAt) : 'Pending'}
                                                {art.lastModifiedAt ? ` • Modified: ${formatDateTime(art.lastModifiedAt)}` : ''}
                                                {art.supersededByConsentId ? ` • Superseded By: ${art.supersededByConsentId}` : ''}
                                                {art.revokedAt ? ` • Revoked At: ${formatDateTime(art.revokedAt)}` : ''}
                                            </div>
                                            {Array.isArray(art.careContexts) && art.careContexts.length > 0 && (
                                                <div style={{ fontSize: '0.73rem', color: '#334155', marginTop: 4 }}>
                                                    <strong>Consented Care Contexts ({art.careContexts.length}):</strong>{' '}
                                                    {art.careContexts.map((cc) => cc.careContextReference || cc.patientReference).filter(Boolean).join(', ')}
                                                </div>
                                            )}
                                            {Array.isArray(art.hiTypes) && art.hiTypes.length > 0 && (
                                                <div className="abdm-m3-chips" style={{ marginTop: 5 }}>
                                                    {art.hiTypes.map((ht) => (
                                                        <span key={ht} className="abdm-m3-chip">{ht}</span>
                                                    ))}
                                                </div>
                                            )}
                                            {Array.isArray(art.previousVersions) && art.previousVersions.length > 0 && (
                                                <div style={{ fontSize: '0.72rem', color: '#475569', marginTop: 5 }}>
                                                    <strong>Artefact Edit Snapshots:</strong>{' '}
                                                    {art.previousVersions.map((pv) => `v${pv.version} [${(pv.hiTypes || []).join(', ')}] @ ${formatDateTime(pv.modifiedAt)}`).join(' → ')}
                                                </div>
                                            )}
                                            {canInitiate && artUsable && (
                                                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                                                    <button
                                                        type="button"
                                                        className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                        disabled={actionBusy}
                                                        onClick={() => handleFetchArtefact(art.consentId)}
                                                    >
                                                        <FiDownload /> Fetch Artefact
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                        disabled={actionBusy}
                                                        onClick={() => prefillHealthInfoFormFromArtefact(art)}
                                                    >
                                                        <FiActivity /> Request Health Info
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                        );
                                    })}
                                </div>
                            )}

                            <h5 style={{ margin: '12px 0 6px', fontSize: '0.84rem' }}>
                                Data Fetch History ({linkedHiReqs.length})
                            </h5>
                            {linkedHiReqs.length === 0 ? (
                                <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '4px 0 10px' }}>No Health Information transfer requests executed under this consent yet.</p>
                            ) : (
                                <div className="abdm-m3-table-wrap" style={{ marginBottom: 12 }}>
                                    <table className="abdm-m3-table">
                                        <thead>
                                            <tr><th>Transaction ID</th><th>Status</th><th>Pages / Receipt</th><th>Error</th><th>Timestamp</th></tr>
                                        </thead>
                                        <tbody>
                                            {linkedHiReqs.map((hr) => (
                                                <tr key={hr.transactionId || hr.requestId || hr._id}>
                                                    <td className="abdm-m3-mono">{hr.transactionId || hr.requestId || '—'}</td>
                                                    <td><span className={statusBadgeClass(hr.status)}>{hr.status}</span></td>
                                                    <td>{Array.isArray(hr.receivedPages) ? hr.receivedPages.length : (hr.receivedPages ?? 0)} / {hr.expectedPageCount ?? '?'} • {hr.receiptStatus || 'NOT_SENT'}</td>
                                                    <td style={{ color: '#b91c1c', fontSize: '0.73rem' }}>{hr.errorMessage || hr.receiptErrorCode || '—'}</td>
                                                    <td>{formatDateTime(hr.completedAt || hr.receiptSentAt || hr.createdAt)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}

                            <h5 style={{ margin: '12px 0 6px', fontSize: '0.84rem' }}>Lifecycle Timeline</h5>
                            {(consentDetail.timeline || []).length === 0 ? (
                                <p style={{ fontSize: '0.8rem', color: '#64748b' }}>No lifecycle events recorded yet.</p>
                            ) : (
                                <div className="abdm-m3-timeline">
                                    {consentDetail.timeline.map((ev, idx) => (
                                        <div key={ev._id || `${ev.action}-${idx}`} className="abdm-m3-timeline-item">
                                            <span className="abdm-m3-timeline-dot" />
                                            <div className="abdm-m3-row-between">
                                                <strong>{ev.action}</strong>
                                                <span className={statusBadgeClass(ev.outcome)}>{ev.outcome}</span>
                                            </div>
                                            <div style={{ color: '#475569', marginTop: 3 }}>{ev.reason || 'Recorded ABDM M3 lifecycle event'}</div>
                                            {(ev.consentId || ev.transactionId) && (
                                                <div className="abdm-m3-mono" style={{ color: '#64748b', fontSize: '0.7rem', marginTop: 2 }}>
                                                    {ev.consentId ? `Consent: ${ev.consentId}` : ''}
                                                    {ev.consentId && ev.transactionId ? ' • ' : ''}
                                                    {ev.transactionId ? `Txn: ${ev.transactionId}` : ''}
                                                </div>
                                            )}
                                            <div style={{ color: '#64748b', fontSize: '0.72rem', marginTop: 3 }}>
                                                <FiClock style={{ verticalAlign: 'middle' }} /> {formatDateTime(ev.occurredAt || ev.createdAt)}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                        );
                    })()}
                </div>
            </div>
        </div>
    );
};

export default AbdmHiuConsentsPanel;
