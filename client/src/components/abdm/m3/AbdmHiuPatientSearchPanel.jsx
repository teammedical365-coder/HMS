import React, { useState, useEffect, useCallback } from 'react';
import {
    FiSearch,
    FiUserCheck,
    FiFilePlus,
    FiActivity,
    FiShield,
    FiAlertTriangle,
    FiRefreshCw,
} from 'react-icons/fi';
import { abdmM3API } from '../../../utils/abdmApi';

const AbdmHiuPatientSearchPanel = ({
    hospitalIdOverride = '',
    apiRequestOptions = {},
    canInitiate = false,
    onSelectPatientForConsent,
    onSelectPatientForHiRequest,
    statusBadgeClass,
    initialSelectedPatient = null,
}) => {
    const [searchText, setSearchText] = useState('');
    const [appliedSearch, setAppliedSearch] = useState('');
    const [sourceFilter, setSourceFilter] = useState('ALL');
    const [linkedFilter, setLinkedFilter] = useState('ALL');
    const [page, setPage] = useState(1);

    const [refreshNonce, setRefreshNonce] = useState(0);

    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [items, setItems] = useState([]);
    const [pagination, setPagination] = useState({ total: 0, page: 1, limit: 12, hasMore: false });

    const fetchPatients = useCallback(async (targetPage, q) => {
        setLoading(true);
        setError('');
        try {
            const params = {
                page: targetPage,
                limit: 12,
                patientModel: sourceFilter,
                abhaFilter: linkedFilter,
            };
            if (String(q || '').trim()) {
                params.q = String(q).trim();
                params.search = String(q).trim();
            }
            if (hospitalIdOverride) {
                params.hospitalId = hospitalIdOverride;
            }
            const res = await abdmM3API.searchPatients(params, apiRequestOptions);
            const data = res?.data || {};
            const list = Array.isArray(data.patients)
                ? data.patients
                : (Array.isArray(data.items) ? data.items : []);
            setItems(list);
            setPagination(data.pagination || { total: 0, page: targetPage, limit: 12, hasMore: false });
        } catch (err) {
            setItems([]);
            setError(err?.response?.data?.message || err?.message || 'Could not query tenant patient directory.');
        } finally {
            setLoading(false);
        }
    }, [sourceFilter, linkedFilter, hospitalIdOverride, apiRequestOptions]);

    useEffect(() => {
        let cancelled = false;
        const timer = setTimeout(() => {
            if (!cancelled) {
                fetchPatients(page, appliedSearch);
            }
        }, 0);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [fetchPatients, page, appliedSearch, refreshNonce]);

    const handleSubmitSearch = (e) => {
        e.preventDefault();
        setPage(1);
        setAppliedSearch(searchText.trim());
    };

    return (
        <div className="abdm-m3-list" data-testid="abdm-hiu-patient-search">
            <div className="abdm-m3-banner abdm-m3-banner-info">
                <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                <span>
                    <strong>Tenant-Scoped Patient Discovery:</strong> Searches verified hospital and clinic patients inside the authorized tenant boundary. Sensitive ABHA and mobile values stay masked.
                </span>
            </div>

            {initialSelectedPatient?._id && (
                <div className="abdm-m3-banner abdm-m3-banner-success">
                    <FiUserCheck style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>
                        Active Profile Context: <strong>{initialSelectedPatient.name || initialSelectedPatient._id}</strong>
                    </span>
                </div>
            )}

            <form onSubmit={handleSubmitSearch} className="abdm-m3-filter-bar">
                <div className="abdm-m3-search-wrap">
                    <FiSearch className="abdm-m3-search-icon" />
                    <input
                        type="text"
                        value={searchText}
                        onChange={(e) => setSearchText(e.target.value)}
                        placeholder="Search patient name, MRN, or ABHA address..."
                        className="abdm-m3-search-input"
                        aria-label="Search tenant patients"
                    />
                </div>
                <div className="abdm-m3-filter-controls">
                    <select
                        value={sourceFilter}
                        onChange={(e) => { setSourceFilter(e.target.value); setPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Filter patient directory source"
                    >
                        <option value="ALL">All Patient Models</option>
                        <option value="User">Hospital Patients</option>
                        <option value="ClinicPatient">Clinic Patients</option>
                    </select>
                    <select
                        value={linkedFilter}
                        onChange={(e) => { setLinkedFilter(e.target.value); setPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Filter ABHA link state"
                    >
                        <option value="ALL">All ABHA States</option>
                        <option value="LINKED">ABHA Linked Only</option>
                        <option value="UNLINKED">Unlinked Only</option>
                    </select>
                    <button type="submit" className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm" disabled={loading}>
                        <FiSearch /> Search
                    </button>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                        disabled={loading}
                        onClick={() => setRefreshNonce((n) => n + 1)}
                    >
                        <FiRefreshCw />
                    </button>
                </div>
            </form>

            {error && (
                <div className="abdm-m3-banner abdm-m3-banner-error" role="alert">
                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>{error}</span>
                </div>
            )}

            {loading && items.length === 0 ? (
                <div className="abdm-m3-empty">Searching tenant patient directory...</div>
            ) : items.length === 0 ? (
                <div className="abdm-m3-empty">No patients matched your search criteria inside this facility tenant.</div>
            ) : (
                <div className="abdm-m3-patient-grid">
                    {items.map((pat) => {
                        const summary = pat.m3Summary || {};
                        const fullId = String(pat._id || '');
                        return (
                            <div key={`${pat.patientModel}-${fullId}`} className="abdm-m3-patient-card" data-testid="m3-patient-search-card">
                                <div className="abdm-m3-row-between">
                                    <div>
                                        <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#0f172a' }}>
                                            {pat.name || 'Unnamed Patient'}
                                        </div>
                                        <div style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                            {pat.patientModel || 'User'} • MRN: <span className="abdm-m3-mono">{pat.mrn || fullId.slice(-6)}</span>
                                        </div>
                                    </div>
                                    <span className={`abdm-m3-badge ${(pat.abhaLinked || pat.hasAbhaAddress || pat.abhaVerified) ? 'abdm-m3-badge-granted' : 'abdm-m3-badge-neutral'}`}>
                                        {pat.abhaVerified ? 'ABHA Verified' : (pat.abhaLinked || pat.hasAbhaAddress) ? 'ABHA Linked' : (pat.abhaStatus || 'Unlinked')}
                                    </span>
                                </div>

                                <div className="abdm-m3-meta-grid" style={{ margin: 0 }}>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">ABHA Address (Masked)</span>
                                        <span className="abdm-m3-meta-val abdm-m3-mono">{pat.abhaAddressMasked || 'Not Linked'}</span>
                                    </div>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Phone / Status</span>
                                        <span className="abdm-m3-meta-val abdm-m3-mono">
                                            {pat.abhaNumberMasked || pat.phoneMasked || pat.abhaStatus || '—'}
                                        </span>
                                    </div>
                                </div>

                                <div className="abdm-m3-chips">
                                    <span className="abdm-m3-chip">Consents: {summary.consentRequestCount ?? 0}</span>
                                    <span className="abdm-m3-chip">Active: {summary.grantedConsentCount ?? 0}</span>
                                    <span className="abdm-m3-chip">Care Ctx: {summary.linkedCareContextCount ?? 0}</span>
                                    <span className="abdm-m3-chip">Records: {summary.retrievedRecordCount ?? 0}</span>
                                    {summary.latestConsentStatus && statusBadgeClass && (
                                        <span className={statusBadgeClass(summary.latestConsentStatus)}>
                                            Latest: {summary.latestConsentStatus}
                                        </span>
                                    )}
                                </div>

                                <div className="abdm-m3-row-between" style={{ paddingTop: 4, borderTop: '1px solid #f1f5f9' }}>
                                    {canInitiate ? (
                                        <>
                                            <button
                                                type="button"
                                                className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                onClick={() => onSelectPatientForConsent?.(pat)}
                                            >
                                                <FiFilePlus /> New Consent
                                            </button>
                                            <button
                                                type="button"
                                                className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                onClick={() => onSelectPatientForHiRequest?.(pat)}
                                            >
                                                <FiActivity /> Guided HI Request
                                            </button>
                                        </>
                                    ) : (
                                        <span style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                            Read-only role (consent initiation restricted to clinical/authorized staff)
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {(pagination.page > 1 || pagination.hasMore) && (
                <div className="abdm-m3-pagination">
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                        disabled={page <= 1 || loading}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                    >
                        Prev
                    </button>
                    <span>
                        Page {pagination.page} {pagination.total ? `of ${Math.max(1, Math.ceil(pagination.total / (pagination.limit || 12)))}` : ''}
                    </span>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                        disabled={!pagination.hasMore || loading}
                        onClick={() => setPage((p) => p + 1)}
                    >
                        Next
                    </button>
                </div>
            )}
        </div>
    );
};

export default AbdmHiuPatientSearchPanel;
