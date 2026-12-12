import React, { useMemo, useState } from 'react';
import {
    FiX,
    FiDownload,
    FiEye,
    FiAlertTriangle,
    FiLock,
    FiShield,
    FiUser,
    FiCalendar,
    FiActivity,
    FiFileText,
    FiPackage,
    FiCheckCircle,
    FiClock,
} from 'react-icons/fi';
import {
    canDownloadRecord,
    parseFhirBundleForViewer,
    buildClinicalTimeline,
    stripForbiddenUiFields,
    buildSafeAttachmentHref,
} from '../../../utils/m3FhirViewer';

const AbdmHiuFhirViewer = ({
    open = false,
    loading = false,
    downloading = false,
    error = '',
    detail = null,
    governingArtefact = null,
    canDecrypt = false,
    fideliusReady = false,
    formatDateTime,
    onClose,
    onDownloadJson,
}) => {
    const record = detail?.record || null;
    const accessType = detail?.accessType || 'VIEW';
    const rawBundle = detail?.fhirBundle || null;
    const currentViewKey = `${record?._id || record?.id || ''}|${open ? '1' : '0'}`;
    const [viewModeState, setViewModeState] = useState({ key: '', mode: 'summary' });
    const [previewDocKey, setPreviewDocKey] = useState(null);
    const viewMode = viewModeState.key === currentViewKey ? viewModeState.mode : 'summary';
    const setViewMode = (mode) => setViewModeState({ key: currentViewKey, mode });

    const recordInaccessible = Boolean(
        !record ||
        record.accessible === false ||
        record.expired === true ||
        record.consentValid === false ||
        record.purgedAt ||
        record.redacted === true
    );

    const parsedFhir = useMemo(() => {
        if (!open || !canDecrypt || recordInaccessible || !rawBundle) return null;
        return parseFhirBundleForViewer(rawBundle, {
            hiType: record?.hiType || '',
            consentedHiTypes: Array.isArray(governingArtefact?.hiTypes) ? governingArtefact.hiTypes : null,
        });
    }, [open, canDecrypt, recordInaccessible, rawBundle, record, governingArtefact]);

    const timeline = useMemo(
        () => buildClinicalTimeline(parsedFhir),
        [parsedFhir]
    );
    const { events: timelineEvents, undatedCount: undatedTimelineCount } = timeline;

    if (!open) return null;

    const downloadCheck = canDownloadRecord(record, governingArtefact, { canDecrypt, fideliusReady });
    const accessModeLabel = governingArtefact?.permission?.accessMode || (accessType === 'DOWNLOAD' ? 'STORE' : 'VIEW');

    return (
        <div
            className="abdm-modal-overlay abdm-m3-viewer-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="Clinical Health Information FHIR R4 Viewer"
            onClick={onClose}
        >
            <div
                className="abdm-m3-viewer-modal"
                data-lenis-prevent="true"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="abdm-m3-viewer-header">
                    <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <FiShield style={{ color: '#1d4ed8' }} />
                            <h3 style={{ margin: 0, fontSize: '1.02rem' }}>
                                {!canDecrypt
                                    ? 'Clinical FHIR Viewer — Restricted'
                                    : recordInaccessible
                                        ? 'Retrieved Record — Inaccessible'
                                        : (record?.summary?.title || parsedFhir?.composition?.title || `${record?.hiType || 'ABDM'} Clinical Record`)}
                            </h3>
                            {record?.hiType && (
                                <span className="abdm-m3-chip">{record.hiType}</span>
                            )}
                            {governingArtefact?.permission?.accessMode && (
                                <span className="abdm-m3-badge abdm-m3-badge-pending">
                                    Mode: {accessModeLabel}
                                </span>
                            )}
                        </div>
                        {record && (
                            <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 4 }}>
                                Source HIP: <strong>{record.sourceHipName || record.sourceHipId || 'External HIP'}</strong>
                                {' • '}
                                Care Context: <span className="abdm-m3-mono">{record.careContextReference || '—'}</span>
                                {' • '}
                                Retention Erase At: <strong>{formatDateTime(record.dataEraseAt)}</strong>
                            </div>
                        )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {canDecrypt && !recordInaccessible && rawBundle && (
                            <>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm abdm-m3-no-print"
                                    disabled={!downloadCheck.allowed}
                                    title={downloadCheck.allowed ? 'Print clinical record summary' : downloadCheck.reason}
                                    onClick={() => typeof window !== 'undefined' && window.print?.()}
                                >
                                    Print
                                </button>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm abdm-m3-no-print"
                                    disabled={!downloadCheck.allowed || downloading}
                                    title={downloadCheck.allowed ? 'Download verified FHIR R4 JSON via authorized DOWNLOAD endpoint' : downloadCheck.reason}
                                    onClick={() => onDownloadJson && onDownloadJson(record._id || record.id)}
                                >
                                    <FiDownload /> {downloading ? 'Preparing...' : 'Download FHIR JSON'}
                                </button>
                            </>
                        )}
                        <button
                            type="button"
                            className="abdm-m3-btn abdm-m3-btn-secondary abdm-m3-btn-sm abdm-m3-no-print"
                            onClick={onClose}
                            aria-label="Close Viewer"
                        >
                            <FiX /> Close
                        </button>
                    </div>
                </div>

                <div className="abdm-m3-viewer-body">
                    {loading && (
                        <div className="abdm-m3-empty" data-testid="fhir-viewer-loading">
                            Decrypting and validating retrieved FHIR R4 record against governing consent artefact...
                        </div>
                    )}

                    {!loading && !canDecrypt && (
                        <div className="abdm-m3-banner abdm-m3-banner-error" data-testid="fhir-viewer-restricted">
                            <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>Clinical Decryption Denied (Role Restriction):</strong>{' '}
                                Governance administrators and non-clinical staff are blocked from decrypting external FHIR clinical records (`DECRYPT_FHIR` requires an authorized doctor, resident, nurse, self-patient, or explicit clinical permission).
                            </div>
                        </div>
                    )}

                    {!loading && error && (
                        <div className="abdm-m3-banner abdm-m3-banner-error" data-testid="fhir-viewer-error">
                            <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>Unable to Display Clinical Content:</strong> {error}
                            </div>
                        </div>
                    )}

                    {!loading && !error && canDecrypt && recordInaccessible && (
                        <div className="abdm-m3-banner abdm-m3-banner-warn" data-testid="fhir-viewer-redacted">
                            <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>Record Redacted / Inaccessible:</strong>{' '}
                                The governing consent has been revoked/expired or retention (`dataEraseAt`) has elapsed. Clinical summaries and decrypted payloads are hidden.
                            </div>
                        </div>
                    )}

                    {!loading && !error && canDecrypt && !recordInaccessible && parsedFhir && !parsedFhir.valid && (
                        <div className="abdm-m3-banner abdm-m3-banner-error">
                            <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                            <div>
                                <strong>Invalid or Unsupported FHIR Payload:</strong> {parsedFhir.error}
                            </div>
                        </div>
                    )}

                    {!loading && !error && canDecrypt && !recordInaccessible && parsedFhir && parsedFhir.valid && (
                        <div className="abdm-m3-viewer-sections" data-testid="fhir-viewer-content">
                            {governingArtefact?.permission?.accessMode === 'VIEW' && (
                                <div className="abdm-m3-banner abdm-m3-banner-info">
                                    <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                                    <span>
                                        <strong>VIEW-Only Consent Enforced:</strong> Export and offline download are disabled by patient consent until `dataEraseAt` ({formatDateTime(record.dataEraseAt)}).
                                    </span>
                                </div>
                            )}

                            <div className="abdm-m3-filter-pills abdm-m3-no-print" role="tablist" aria-label="FHIR record view mode">
                                {[
                                    { id: 'summary', label: 'Clinical Summary' },
                                    { id: 'timeline', label: 'Chronological Timeline' },
                                    { id: 'json', label: 'Verified FHIR JSON' },
                                ].map((mode) => (
                                    <button
                                        key={mode.id}
                                        type="button"
                                        role="tab"
                                        aria-selected={viewMode === mode.id}
                                        className={`abdm-m3-pill-btn ${viewMode === mode.id ? 'active' : ''}`}
                                        onClick={() => setViewMode(mode.id)}
                                    >
                                        {mode.label}
                                    </button>
                                ))}
                            </div>

                            {viewMode === 'timeline' && (
                                <div className="abdm-m3-card" data-testid="fhir-viewer-timeline">
                                    <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                                        <h4 className="abdm-m3-viewer-section-title" style={{ marginBottom: 0 }}>
                                            <FiClock /> Chronological Clinical Timeline ({timelineEvents.length})
                                        </h4>
                                        {undatedTimelineCount > 0 && (
                                            <span style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                                {undatedTimelineCount} undated item(s) omitted
                                            </span>
                                        )}
                                    </div>
                                    {timelineEvents.length === 0 ? (
                                        <div className="abdm-m3-empty">
                                            No dated clinical events found in this FHIR R4 bundle.
                                        </div>
                                    ) : (
                                        <div className="abdm-m3-timeline">
                                            {timelineEvents.map((ev, idx) => (
                                                <div key={ev.id || idx} className="abdm-m3-timeline-item">
                                                    <span className="abdm-m3-timeline-dot" />
                                                    <div className="abdm-m3-row-between">
                                                        <strong>{ev.title}</strong>
                                                        <span className="abdm-m3-chip">{ev.category}</span>
                                                    </div>
                                                    {ev.subtitle && (
                                                        <div style={{ color: '#475569', marginTop: 3 }}>{ev.subtitle}</div>
                                                    )}
                                                    <div style={{ color: '#64748b', fontSize: '0.72rem', marginTop: 3 }}>
                                                        {formatDateTime(ev.timestamp)}{ev.status ? ` • ${ev.status}` : ''}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {viewMode === 'json' && (
                                <div className="abdm-m3-card" data-testid="fhir-viewer-json">
                                    <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                                        <h4 className="abdm-m3-viewer-section-title" style={{ marginBottom: 0 }}>
                                            Verified Decrypted FHIR R4 JSON (Sanitized)
                                        </h4>
                                        <span className="abdm-m3-badge abdm-m3-badge-granted">
                                            Secrets &amp; Staging Scrubbed
                                        </span>
                                    </div>
                                    <pre className="abdm-m3-json-pre">
                                        {JSON.stringify(stripForbiddenUiFields(rawBundle), null, 2)}
                                    </pre>
                                </div>
                            )}

                            {viewMode === 'summary' && (
                                <>

                            {/* Patient & Encounter Context */}
                            <div className="abdm-m3-card abdm-m3-card-muted">
                                <h4 className="abdm-m3-viewer-section-title">
                                    <FiUser /> Patient &amp; Encounter Context
                                </h4>
                                <div className="abdm-m3-meta-grid">
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Patient Name (FHIR)</span>
                                        <span className="abdm-m3-meta-val">{parsedFhir.context.patient?.name || 'Not present in bundle'}</span>
                                    </div>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Gender / DOB</span>
                                        <span className="abdm-m3-meta-val">
                                            {[parsedFhir.context.patient?.gender, parsedFhir.context.patient?.birthDate].filter(Boolean).join(' • ') || '—'}
                                        </span>
                                    </div>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Encounter Class / Status</span>
                                        <span className="abdm-m3-meta-val">
                                            {[parsedFhir.context.encounter?.classText, parsedFhir.context.encounter?.status].filter(Boolean).join(' • ') || '—'}
                                        </span>
                                    </div>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Clinical Author / Facility</span>
                                        <span className="abdm-m3-meta-val">
                                            {[...(parsedFhir.composition?.authors || []), ...parsedFhir.context.practitioners, parsedFhir.context.organization?.name].filter(Boolean).join(', ') || record.summary?.authorName || '—'}
                                        </span>
                                    </div>
                                </div>

                                {(parsedFhir.context.encounter?.periodStart || parsedFhir.context.encounter?.periodEnd || parsedFhir.context.encounter?.dischargeDisposition || parsedFhir.context.encounter?.reasonText) && (
                                    <div className="abdm-m3-meta-grid">
                                        <div className="abdm-m3-meta-cell">
                                            <span className="abdm-m3-meta-label">Encounter Period</span>
                                            <span className="abdm-m3-meta-val">
                                                {formatDateTime(parsedFhir.context.encounter?.periodStart)} → {formatDateTime(parsedFhir.context.encounter?.periodEnd)}
                                            </span>
                                        </div>
                                        {parsedFhir.context.encounter?.reasonText && (
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Encounter Reason</span>
                                                <span className="abdm-m3-meta-val">{parsedFhir.context.encounter.reasonText}</span>
                                            </div>
                                        )}
                                        {parsedFhir.context.encounter?.dischargeDisposition && (
                                            <div className="abdm-m3-meta-cell">
                                                <span className="abdm-m3-meta-label">Discharge Disposition</span>
                                                <span className="abdm-m3-meta-val">{parsedFhir.context.encounter.dischargeDisposition}</span>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* Discharge Summary Header Callout when HI Type is DischargeSummary */}
                            {record?.hiType === 'DischargeSummary' && (
                                <div className="abdm-m3-card">
                                    <h4 className="abdm-m3-viewer-section-title">
                                        <FiCalendar /> Discharge Summary Overview
                                    </h4>
                                    <div style={{ fontSize: '0.82rem', color: '#334155', lineHeight: 1.5 }}>
                                        <div><strong>Document Title:</strong> {parsedFhir.composition?.title || record.summary?.title || 'Discharge Summary'}</div>
                                        <div><strong>Clinical Date:</strong> {formatDateTime(parsedFhir.composition?.date || record.clinicalDate)}</div>
                                        {parsedFhir.context.encounter?.dischargeDisposition && (
                                            <div><strong>Disposition:</strong> {parsedFhir.context.encounter.dischargeDisposition}</div>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* Composition / Clinical Sections */}
                            {parsedFhir.composition && (
                                <div className="abdm-m3-card">
                                    <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                                        <h4 className="abdm-m3-viewer-section-title" style={{ marginBottom: 0 }}>
                                            <FiFileText /> Composition &amp; Clinical Sections ({parsedFhir.composition.sections.length})
                                        </h4>
                                        <span className="abdm-m3-badge abdm-m3-badge-granted">
                                            {parsedFhir.composition.status || 'final'} • {parsedFhir.bundleType}
                                        </span>
                                    </div>
                                    {parsedFhir.composition.narrativeText && (
                                        <pre className="abdm-m3-fhir-narrative">{parsedFhir.composition.narrativeText}</pre>
                                    )}
                                    {parsedFhir.composition.sections.length > 0 && (
                                        <div className="abdm-m3-list" style={{ marginTop: 8 }}>
                                            {parsedFhir.composition.sections.map((sec) => (
                                                <div key={sec.index} className="abdm-m3-card abdm-m3-card-muted" style={{ padding: 10 }}>
                                                    <div className="abdm-m3-row-between">
                                                        <strong style={{ fontSize: '0.84rem' }}>{sec.title}</strong>
                                                        {sec.codeText && <span className="abdm-m3-chip">{sec.codeText}</span>}
                                                    </div>
                                                    {sec.narrativeText && (
                                                        <pre className="abdm-m3-fhir-narrative" style={{ marginTop: 6 }}>{sec.narrativeText}</pre>
                                                    )}
                                                    {sec.emptyReason && (
                                                        <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: 4 }}>
                                                            Empty reason: {sec.emptyReason}
                                                        </div>
                                                    )}
                                                    {sec.linkedItems.length > 0 && (
                                                        <div className="abdm-m3-chips" style={{ marginTop: 6 }}>
                                                            {sec.linkedItems.map((it, idx) => (
                                                                <span key={`${it.resourceType}-${idx}`} className="abdm-m3-chip">
                                                                    {it.resourceType}: {it.label}{it.value ? ` (${it.value})` : ''}
                                                                </span>
                                                            ))}
                                                        </div>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Diagnostic Reports & Imaging Studies */}
                            {(parsedFhir.diagnosticReports.length > 0 || parsedFhir.imagingStudies.length > 0) && (
                                <div className="abdm-m3-card">
                                    <h4 className="abdm-m3-viewer-section-title">
                                        <FiActivity /> Diagnostic Reports &amp; Imaging ({parsedFhir.diagnosticReports.length + parsedFhir.imagingStudies.length})
                                    </h4>
                                    <div className="abdm-m3-list">
                                        {parsedFhir.diagnosticReports.map((dr, idx) => (
                                            <div key={dr.id || idx} className="abdm-m3-card abdm-m3-card-muted" style={{ padding: 10 }}>
                                                <div className="abdm-m3-row-between">
                                                    <strong style={{ fontSize: '0.84rem' }}>{dr.title}</strong>
                                                    <span className="abdm-m3-badge abdm-m3-badge-granted">{dr.status || 'final'}</span>
                                                </div>
                                                <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 4 }}>
                                                    {dr.category ? `Category: ${dr.category} • ` : ''}
                                                    Date: {formatDateTime(dr.date)}
                                                </div>
                                                {dr.conclusion && (
                                                    <div style={{ fontSize: '0.8rem', marginTop: 6, color: '#0f172a' }}>
                                                        <strong>Conclusion:</strong> {dr.conclusion}
                                                    </div>
                                                )}
                                                {dr.narrativeText && (
                                                    <pre className="abdm-m3-fhir-narrative" style={{ marginTop: 6 }}>{dr.narrativeText}</pre>
                                                )}
                                                {dr.observations.length > 0 && (
                                                    <div className="abdm-m3-table-wrap" style={{ marginTop: 8 }}>
                                                        <table className="abdm-m3-table">
                                                            <thead>
                                                                <tr>
                                                                    <th>Test / Observation</th>
                                                                    <th>Value</th>
                                                                    <th>Interpretation</th>
                                                                    <th>Status</th>
                                                                </tr>
                                                            </thead>
                                                            <tbody>
                                                                {dr.observations.map((obs, oIdx) => (
                                                                    <tr key={oIdx}>
                                                                        <td>{obs.code}</td>
                                                                        <td><strong>{obs.value || '—'}</strong></td>
                                                                        <td>{obs.interpretation || '—'}</td>
                                                                        <td>{obs.status || '—'}</td>
                                                                    </tr>
                                                                ))}
                                                            </tbody>
                                                        </table>
                                                    </div>
                                                )}
                                                {Array.isArray(dr.presentedForm) && dr.presentedForm.length > 0 && (
                                                    <div className="abdm-m3-chips" style={{ marginTop: 8 }}>
                                                        {dr.presentedForm.map((pf, pfIdx) => {
                                                            const safeLink = buildSafeAttachmentHref(pf);
                                                            if (!safeLink) {
                                                                return (
                                                                    <span key={pfIdx} className="abdm-m3-chip">
                                                                        {pf.title} ({pf.contentType})
                                                                    </span>
                                                                );
                                                            }
                                                            return downloadCheck.allowed ? (
                                                                <a
                                                                    key={pfIdx}
                                                                    href={safeLink.href}
                                                                    download={safeLink.external ? undefined : `${pf.title || 'report'}.${safeLink.contentType.includes('pdf') ? 'pdf' : 'bin'}`}
                                                                    target={safeLink.external ? '_blank' : undefined}
                                                                    rel={safeLink.external ? 'noopener noreferrer' : undefined}
                                                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                >
                                                                    <FiDownload /> {pf.title || 'Download Attachment'}
                                                                </a>
                                                            ) : (
                                                                <span key={pfIdx} className="abdm-m3-chip" title={downloadCheck.reason}>
                                                                    {pf.title} (VIEW-only: download blocked)
                                                                </span>
                                                            );
                                                        })}
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                        {parsedFhir.imagingStudies.map((img, idx) => (
                                            <div key={img.id || idx} className="abdm-m3-card abdm-m3-card-muted" style={{ padding: 10 }}>
                                                <div className="abdm-m3-row-between">
                                                    <strong>{img.description}</strong>
                                                    <span className="abdm-m3-badge abdm-m3-badge-pending">{img.status || 'available'}</span>
                                                </div>
                                                <div style={{ fontSize: '0.77rem', color: '#475569', marginTop: 4 }}>
                                                    Modality: {img.modality || '—'} • Started: {formatDateTime(img.started)}
                                                    {img.numberOfSeries !== null ? ` • Series: ${img.numberOfSeries}` : ''}
                                                    {img.numberOfInstances !== null ? ` • Instances: ${img.numberOfInstances}` : ''}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Medications / Prescriptions */}
                            {parsedFhir.medications.length > 0 && (
                                <div className="abdm-m3-card">
                                    <h4 className="abdm-m3-viewer-section-title">
                                        <FiPackage /> Medications &amp; Prescriptions ({parsedFhir.medications.length})
                                    </h4>
                                    <div className="abdm-m3-table-wrap">
                                        <table className="abdm-m3-table">
                                            <thead>
                                                <tr>
                                                    <th>Medication</th>
                                                    <th>Resource</th>
                                                    <th>Dosage / Instructions</th>
                                                    <th>Status</th>
                                                    <th>Date</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {parsedFhir.medications.map((m, idx) => (
                                                    <tr key={m.id || idx}>
                                                        <td><strong>{m.name}</strong>{m.reason ? <div style={{ fontSize: '0.73rem', color: '#64748b' }}>{m.reason}</div> : null}</td>
                                                        <td className="abdm-m3-mono">{m.resourceType}</td>
                                                        <td>{m.dosageText || '—'}</td>
                                                        <td>{m.status || '—'}</td>
                                                        <td>{formatDateTime(m.date)}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}

                            {/* Procedures */}
                            {parsedFhir.procedures.length > 0 && (
                                <div className="abdm-m3-card">
                                    <h4 className="abdm-m3-viewer-section-title">
                                        <FiCheckCircle /> Procedures ({parsedFhir.procedures.length})
                                    </h4>
                                    <div className="abdm-m3-table-wrap">
                                        <table className="abdm-m3-table">
                                            <thead>
                                                <tr>
                                                    <th>Procedure</th>
                                                    <th>Status</th>
                                                    <th>Performed</th>
                                                    <th>Body Site / Outcome</th>
                                                    <th>Notes</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {parsedFhir.procedures.map((p, idx) => (
                                                    <tr key={p.id || idx}>
                                                        <td><strong>{p.name}</strong></td>
                                                        <td>{p.status || '—'}</td>
                                                        <td>{formatDateTime(p.performed)}</td>
                                                        <td>{[p.bodySite, p.outcome].filter(Boolean).join(' • ') || '—'}</td>
                                                        <td>{p.note || '—'}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}

                            {/* Conditions, Observations, CarePlans, Allergies, Immunizations, Documents & Invoices */}
                            {(parsedFhir.conditions.length > 0 || parsedFhir.allergies.length > 0 || parsedFhir.immunizations.length > 0 || (parsedFhir.carePlans || []).length > 0 || parsedFhir.observations.length > 0 || parsedFhir.documents.length > 0 || parsedFhir.invoices.length > 0) && (
                                <div className="abdm-m3-card">
                                    <h4 className="abdm-m3-viewer-section-title">
                                        Additional Verified Clinical Resources
                                    </h4>
                                    <div className="abdm-m3-list">
                                        {parsedFhir.conditions.length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Conditions ({parsedFhir.conditions.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Condition</th><th>Clinical Status</th><th>Severity</th><th>Date</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.conditions.map((c, idx) => (
                                                                <tr key={c.id || idx}>
                                                                    <td><strong>{c.code}</strong></td>
                                                                    <td>{c.clinicalStatus || c.verificationStatus || '—'}</td>
                                                                    <td>{c.severity || '—'}</td>
                                                                    <td>{formatDateTime(c.recordedDate)}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}

                                        {parsedFhir.allergies.length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Allergies &amp; Intolerances ({parsedFhir.allergies.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Substance</th><th>Criticality</th><th>Reaction</th><th>Status</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.allergies.map((a, idx) => (
                                                                <tr key={a.id || idx}>
                                                                    <td><strong>{a.substance}</strong></td>
                                                                    <td>{a.criticality || '—'}</td>
                                                                    <td>{a.reaction || '—'}</td>
                                                                    <td>{a.clinicalStatus || '—'}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}

                                        {parsedFhir.immunizations.length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Immunizations ({parsedFhir.immunizations.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Vaccine</th><th>Status</th><th>Date</th><th>Route / Site / Lot</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.immunizations.map((im, idx) => (
                                                                <tr key={im.id || idx}>
                                                                    <td><strong>{im.vaccine}</strong></td>
                                                                    <td>{im.status || '—'}</td>
                                                                    <td>{formatDateTime(im.date)}</td>
                                                                    <td>{[im.route, im.site, im.lotNumber ? `Lot ${im.lotNumber}` : ''].filter(Boolean).join(' • ') || '—'}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}

                                        {parsedFhir.observations.length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Clinical Observations ({parsedFhir.observations.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Observation</th><th>Value</th><th>Ref. Range</th><th>Date</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.observations.map((ob, idx) => (
                                                                <tr key={ob.id || idx}>
                                                                    <td><strong>{ob.code}</strong></td>
                                                                    <td>{ob.value || '—'}</td>
                                                                    <td>{ob.referenceRange || '—'}</td>
                                                                    <td>{formatDateTime(ob.effectiveDateTime)}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}

                                        {parsedFhir.documents.length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Attached Clinical Documents ({parsedFhir.documents.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Title</th><th>Type</th><th>Content Type</th><th>Date</th><th>Attachment</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.documents.map((doc, idx) => {
                                                                const docKey = doc.id || `doc-${idx}`;
                                                                const safeLink = buildSafeAttachmentHref(doc);
                                                                const canInlinePreview = Boolean(
                                                                    safeLink && !safeLink.external &&
                                                                    (safeLink.contentType.startsWith('image/') ||
                                                                     safeLink.contentType === 'application/pdf' ||
                                                                     safeLink.contentType === 'text/plain')
                                                                );
                                                                const isPreviewOpen = previewDocKey === docKey;
                                                                return (
                                                                    <React.Fragment key={docKey}>
                                                                    <tr>
                                                                        <td><strong>{doc.title}</strong></td>
                                                                        <td className="abdm-m3-mono">{doc.resourceType}</td>
                                                                        <td className="abdm-m3-mono">{doc.contentType || '—'}</td>
                                                                        <td>{formatDateTime(doc.date)}</td>
                                                                        <td>
                                                                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                                                                                {canInlinePreview && (
                                                                                    <button
                                                                                        type="button"
                                                                                        className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                                        onClick={() => setPreviewDocKey(isPreviewOpen ? null : docKey)}
                                                                                    >
                                                                                        <FiEye /> {isPreviewOpen ? 'Hide Preview' : 'Preview'}
                                                                                    </button>
                                                                                )}
                                                                                {safeLink ? (
                                                                                    downloadCheck.allowed ? (
                                                                                        <a
                                                                                            href={safeLink.href}
                                                                                            download={safeLink.external ? undefined : `${doc.title || 'attachment'}.${safeLink.contentType.includes('pdf') ? 'pdf' : safeLink.contentType.startsWith('image/') ? safeLink.contentType.split('/')[1] : 'bin'}`}
                                                                                            target={safeLink.external ? '_blank' : undefined}
                                                                                            rel={safeLink.external ? 'noopener noreferrer' : undefined}
                                                                                            className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                                        >
                                                                                            <FiDownload /> Download
                                                                                        </a>
                                                                                    ) : (
                                                                                        <span style={{ fontSize: '0.73rem', color: '#64748b' }}>VIEW-only (download locked)</span>
                                                                                    )
                                                                                ) : '—'}
                                                                            </div>
                                                                        </td>
                                                                    </tr>
                                                                    {isPreviewOpen && canInlinePreview && (
                                                                        <tr>
                                                                            <td colSpan={5} style={{ background: '#f8fafc', padding: 10 }}>
                                                                                {safeLink.contentType.startsWith('image/') ? (
                                                                                    <img
                                                                                        src={safeLink.href}
                                                                                        alt={doc.title || 'Clinical attachment'}
                                                                                        style={{ maxWidth: '100%', maxHeight: 360, borderRadius: 6, border: '1px solid #cbd5e1' }}
                                                                                    />
                                                                                ) : (
                                                                                    <iframe
                                                                                        title={doc.title || 'Clinical PDF/Text Attachment'}
                                                                                        src={safeLink.href}
                                                                                        sandbox=""
                                                                                        style={{ width: '100%', height: 340, border: '1px solid #cbd5e1', borderRadius: 6, background: '#fff' }}
                                                                                    />
                                                                                )}
                                                                            </td>
                                                                        </tr>
                                                                    )}
                                                                    </React.Fragment>
                                                                );
                                                            })}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}

                                        {(parsedFhir.carePlans || []).length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Care Plans &amp; Follow-Up ({parsedFhir.carePlans.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Title</th><th>Status / Intent</th><th>Description / Activities</th><th>Period</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.carePlans.map((cp, idx) => (
                                                                <tr key={cp.id || idx}>
                                                                    <td><strong>{cp.title}</strong></td>
                                                                    <td>{[cp.status, cp.intent].filter(Boolean).join(' • ') || '—'}</td>
                                                                    <td>{[cp.description, ...(cp.activities || [])].filter(Boolean).join(' • ') || '—'}</td>
                                                                    <td>{[cp.periodStart ? formatDateTime(cp.periodStart) : null, cp.periodEnd ? formatDateTime(cp.periodEnd) : null].filter(Boolean).join(' → ') || '—'}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}

                                        {parsedFhir.invoices.length > 0 && (
                                            <div>
                                                <strong style={{ fontSize: '0.8rem', color: '#334155' }}>Billing / Invoice Records ({parsedFhir.invoices.length})</strong>
                                                <div className="abdm-m3-table-wrap" style={{ marginTop: 4 }}>
                                                    <table className="abdm-m3-table">
                                                        <thead>
                                                            <tr><th>Resource</th><th>Code</th><th>Net / Gross Total</th><th>Line Items</th><th>Status</th><th>Date</th></tr>
                                                        </thead>
                                                        <tbody>
                                                            {parsedFhir.invoices.map((inv, idx) => (
                                                                <tr key={inv.id || idx}>
                                                                    <td className="abdm-m3-mono">{inv.resourceType}</td>
                                                                    <td>{inv.code || '—'}</td>
                                                                    <td><strong>{[inv.totalNet ? `Net: ${inv.totalNet}` : null, inv.totalGross ? `Gross: ${inv.totalGross}` : null].filter(Boolean).join(' • ') || '—'}</strong></td>
                                                                    <td>{Array.isArray(inv.lineItems) && inv.lineItems.length > 0 ? inv.lineItems.map((li) => `${li.description}${li.amount ? ` (${li.amount})` : ''}`).join(', ') : '—'}</td>
                                                                    <td>{inv.status || '—'}</td>
                                                                    <td>{formatDateTime(inv.date)}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* Unsupported / Unmapped FHIR Resources Callout */}
                            {parsedFhir.unsupportedEntries.length > 0 && (
                                <div className="abdm-m3-banner abdm-m3-banner-warn" data-testid="fhir-viewer-unsupported">
                                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                    <div>
                                        <strong>Unsupported or Unmapped FHIR Resources ({parsedFhir.unsupportedEntries.length}):</strong>
                                        <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                                            {parsedFhir.unsupportedEntries.map((item, idx) => (
                                                <li key={`${item.resourceType}-${idx}`} style={{ marginBottom: 4 }}>
                                                    <span className="abdm-m3-mono">{item.resourceType}</span>{' '}
                                                    {item.id ? `(${item.id}) ` : ''}
                                                    — {item.message}
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                </div>
                            )}
                                </>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default AbdmHiuFhirViewer;
