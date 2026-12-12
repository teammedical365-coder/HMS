import React from 'react';
import {
    FiSearch,
    FiTrash2,
    FiEye,
    FiDownload,
    FiLock,
} from 'react-icons/fi';

const AbdmHiuRecordsPanel = ({
    patient = null,
    canDecrypt = false,
    canPurge = false,
    fideliusReady = false,
    actionBusy = false,
    viewerDownloading = false,
    loading = false,
    ALL_HI_TYPE_FILTERS = [],
    recordSearch = '',
    setRecordSearch,
    recordHiTypeFilter = 'ALL',
    setRecordHiTypeFilter,
    recordValidationFilter = 'ALL',
    setRecordValidationFilter,
    recordHipFilter = '',
    setRecordHipFilter,
    recordAccessFilter = 'ALL',
    setRecordAccessFilter,
    recordTxnFilter = '',
    setRecordTxnFilter,
    recordPage = 1,
    setRecordPage,
    recordTotalPages = 1,
    pagedRecords = [],
    artefactByConsentId,
    consentMaskedAbhaByPatientId,
    canDownloadRecord,
    handlePurgeExpiredRecords,
    handleOpenRecordViewer,
    handleDownloadRecordJson,
    formatDateTime,
    statusBadgeClass,
}) => {
    return (
        <div data-testid="abdm-hiu-records-tab">
            <div className="abdm-m3-filter-bar">
                <div className="abdm-m3-search-wrap">
                    <FiSearch className="abdm-m3-search-icon" />
                    <input
                        type="text"
                        value={recordSearch}
                        onChange={(e) => { setRecordSearch(e.target.value); setRecordPage(1); }}
                        placeholder="Search title, doctor, encounter, HIP, care context..."
                        className="abdm-m3-search-input"
                    />
                </div>
                <div className="abdm-m3-filter-controls">
                    <input
                        type="text"
                        value={recordHipFilter}
                        onChange={(e) => { setRecordHipFilter?.(e.target.value); setRecordPage(1); }}
                        placeholder="Filter HIP ID..."
                        className="abdm-m3-select-sm"
                        style={{ maxWidth: 140 }}
                        aria-label="Filter by Source HIP"
                    />
                    <select
                        value={recordHiTypeFilter}
                        onChange={(e) => { setRecordHiTypeFilter(e.target.value); setRecordPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Filter by HI Type"
                    >
                        <option value="ALL">All HI Types</option>
                        {ALL_HI_TYPE_FILTERS.map((t) => (
                            <option key={t} value={t}>{t}</option>
                        ))}
                    </select>
                    <select
                        value={recordValidationFilter}
                        onChange={(e) => { setRecordValidationFilter?.(e.target.value); setRecordPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Filter by Validation Status"
                    >
                        <option value="ALL">All Validations</option>
                        <option value="VALID">Valid FHIR</option>
                        <option value="PARTIAL">Partial</option>
                        <option value="INVALID">Invalid</option>
                    </select>
                    <select
                        value={recordAccessFilter}
                        onChange={(e) => { setRecordAccessFilter(e.target.value); setRecordPage(1); }}
                        className="abdm-m3-select-sm"
                        aria-label="Filter by Access State"
                    >
                        <option value="ALL">All Records</option>
                        <option value="ACCESSIBLE">Accessible Only</option>
                        <option value="REDACTED">Redacted / Expired</option>
                    </select>
                    {canPurge && (
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                            disabled={actionBusy}
                            onClick={handlePurgeExpiredRecords}
                        >
                            <FiTrash2 /> Purge Expired
                        </button>
                    )}
                </div>
            </div>

            {recordTxnFilter && (
                <div className="abdm-m3-banner abdm-m3-banner-info" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>
                        Filtered by Transaction ID: <span className="abdm-m3-mono">{recordTxnFilter}</span>
                    </span>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm"
                        onClick={() => setRecordTxnFilter('')}
                    >
                        Clear Filter
                    </button>
                </div>
            )}

            {pagedRecords.length === 0 ? (
                <div className="abdm-m3-empty">
                    {loading ? 'Loading retrieved records...' : 'No retrieved ABDM clinical records found for the current filters.'}
                </div>
            ) : (
                <>
                    <div className="abdm-m3-table-wrap">
                        <table className="abdm-m3-table" data-testid="abdm-hiu-records-table">
                            <thead>
                                <tr>
                                    <th>Record / Source HIP</th>
                                    <th>Patient</th>
                                    <th>HI Type</th>
                                    <th>Author / Encounter</th>
                                    <th>Received / Clinical Date</th>
                                    <th>Consent &amp; Expiry</th>
                                    <th>Validation / Access</th>
                                    <th>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {pagedRecords.map((rec) => {
                                    const recId = rec._id || rec.id;
                                    const accessible = Boolean(rec.accessible);
                                    const art = rec.consentId ? artefactByConsentId?.get(String(rec.consentId)) : null;
                                    const dlGate = canDownloadRecord(rec, art, { canDecrypt, fideliusReady });
                                    const patientLabel = rec.patientSummary?.name
                                        || patient?.name
                                        || (consentMaskedAbhaByPatientId?.get(String(rec.patientId || '')) || (rec.patientId ? `Patient …${String(rec.patientId).slice(-6)}` : '—'));

                                    return (
                                        <tr key={recId}>
                                            <td>
                                                <div style={{ fontWeight: 700, color: accessible ? '#0f172a' : '#991b1b' }}>
                                                    {accessible ? (rec.summary?.title || `${rec.hiType} Bundle`) : 'Redacted / Inaccessible Record'}
                                                </div>
                                                <div style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                                    HIP: {rec.sourceHipName || rec.sourceHipId || '—'} • Ctx:{' '}
                                                    <span className="abdm-m3-mono">{accessible ? (rec.careContextReference || '—') : 'REDACTED'}</span>
                                                </div>
                                            </td>
                                            <td>{accessible ? patientLabel : 'Redacted'}</td>
                                            <td><span className="abdm-m3-chip">{rec.hiType}</span></td>
                                            <td>
                                                {accessible ? (
                                                    <div>
                                                        <div>{rec.summary?.authorName || '—'}</div>
                                                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                                            {rec.summary?.encounterType || 'Clinical Encounter'}
                                                            {rec.summary?.resourceCount ? ` • ${rec.summary.resourceCount} entries` : ''}
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <span style={{ color: '#991b1b', fontSize: '0.76rem' }}>Hidden (Consent / Retention)</span>
                                                )}
                                            </td>
                                            <td>{formatDateTime(rec.clinicalDate || rec.receivedAt || rec.createdAt)}</td>
                                            <td>
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                                    <span className={statusBadgeClass(rec.consentValid === false ? 'REVOKED' : 'GRANTED')}>
                                                        {rec.consentValid === false ? 'Consent Invalid' : 'Consent Valid'}
                                                    </span>
                                                    <span style={{ fontSize: '0.72rem', color: rec.expired ? '#b91c1c' : '#64748b' }}>
                                                        Erase: {formatDateTime(rec.dataEraseAt)}
                                                    </span>
                                                </div>
                                            </td>
                                            <td>
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                                    <span className={statusBadgeClass(accessible ? 'ACCESSIBLE' : 'REDACTED')}>
                                                        {accessible ? 'Accessible' : (rec.purgedAt ? 'Purged' : 'Redacted')}
                                                    </span>
                                                    {accessible && rec.validationStatus && (
                                                        <span className="abdm-m3-badge abdm-m3-badge-neutral">
                                                            {rec.validationStatus}
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                            <td>
                                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                    {!accessible ? (
                                                        <span className="abdm-m3-badge abdm-m3-badge-danger">
                                                            <FiLock /> Unavailable
                                                        </span>
                                                    ) : !canDecrypt ? (
                                                        <span className="abdm-m3-badge abdm-m3-badge-neutral" title="FHIR decryption restricted to clinical roles">
                                                            <FiLock /> Clinical Only
                                                        </span>
                                                    ) : (
                                                        <>
                                                            <button
                                                                type="button"
                                                                className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                                                onClick={() => handleOpenRecordViewer(rec)}
                                                            >
                                                                <FiEye /> View FHIR
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                disabled={!dlGate.allowed || viewerDownloading}
                                                                title={dlGate.allowed ? 'Download verified FHIR JSON' : dlGate.reason}
                                                                onClick={() => handleDownloadRecordJson(recId)}
                                                            >
                                                                <FiDownload />
                                                            </button>
                                                        </>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                    {recordTotalPages > 1 && (
                        <div className="abdm-m3-pagination">
                            <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={recordPage <= 1} onClick={() => setRecordPage((p) => p - 1)}>Prev</button>
                            <span>Page {recordPage} / {recordTotalPages}</span>
                            <button type="button" className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm" disabled={recordPage >= recordTotalPages} onClick={() => setRecordPage((p) => p + 1)}>Next</button>
                        </div>
                    )}
                </>
            )}
        </div>
    );
};

export default AbdmHiuRecordsPanel;
