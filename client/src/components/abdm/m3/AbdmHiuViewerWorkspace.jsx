import React, { useState, useMemo } from 'react';
import {
    FiLock,
    FiShield,
    FiFileText,
    FiClock,
    FiDownload,
    FiEye,
    FiPrinter,
    FiMaximize2,
    FiAlertTriangle,
    FiUser,
    FiFolder,
} from 'react-icons/fi';
import {
    parseFhirBundleForViewer,
    buildClinicalTimeline,
    stripForbiddenUiFields,
    canDownloadRecord,
    buildSafeAttachmentHref,
} from '../../../utils/m3FhirViewer';

const AbdmHiuViewerWorkspace = ({
    records = [],
    viewerDetail = null,
    viewerLoading = false,
    viewerError = '',
    viewerDownloading = false,
    artefactByConsentId,
    canDecrypt = false,
    fideliusReady = false,
    formatDateTime,
    handleOpenRecordViewer,
    handleOpenModalViewer,
    handleDownloadRecordJson,
    onNavigateTab,
}) => {
    const [viewTab, setViewTab] = useState('summary');
    const [inlinePreviewKey, setInlinePreviewKey] = useState(null);

    const accessibleRecords = useMemo(
        () => (Array.isArray(records) ? records : []).filter(
            (r) => Boolean(r?.accessible && !r?.expired && r?.consentValid !== false && !r?.purgedAt)
        ),
        [records]
    );

    const record = viewerDetail?.record || null;
    const rawBundle = viewerDetail?.fhirBundle || null;
    const governingArtefact = record?.consentId && artefactByConsentId
        ? artefactByConsentId.get(String(record.consentId)) || null
        : null;

    const recordInaccessible = Boolean(
        record && (record.accessible === false || record.expired || record.consentValid === false || record.purgedAt)
    );

    const downloadCheck = useMemo(
        () => canDownloadRecord(record, governingArtefact, { canDecrypt, fideliusReady }),
        [record, governingArtefact, canDecrypt, fideliusReady]
    );

    const parsedFhir = useMemo(() => {
        if (!rawBundle || !canDecrypt || recordInaccessible) return null;
        return parseFhirBundleForViewer(rawBundle, {
            hiType: record?.hiType,
            consentedHiTypes: governingArtefact?.hiTypes || null,
        });
    }, [rawBundle, canDecrypt, recordInaccessible, record?.hiType, governingArtefact?.hiTypes]);

    const timeline = useMemo(
        () => buildClinicalTimeline(parsedFhir),
        [parsedFhir]
    );

    return (
        <div className="abdm-m3-list" data-testid="abdm-hiu-viewer-workspace">
            <div className="abdm-m3-card abdm-m3-card-muted abdm-m3-no-print">
                <div className="abdm-m3-row-between">
                    <div>
                        <strong style={{ fontSize: '0.92rem' }}>Clinical FHIR R4 Health Information Viewer</strong>
                        <div style={{ fontSize: '0.75rem', color: '#64748b' }}>
                            Displays decrypted FHIR R4 clinical documents, structured sections, timelines, and authorized JSON strictly within consent boundaries.
                        </div>
                    </div>
                    <button
                        type="button"
                        className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                        onClick={() => onNavigateTab?.('records')}
                    >
                        <FiFolder /> Received Records Inbox
                    </button>
                </div>

                {canDecrypt && accessibleRecords.length > 0 && (
                    <div className="abdm-m3-filter-bar" style={{ marginTop: 10, marginBottom: 0 }}>
                        <select
                            className="abdm-m3-select-sm"
                            style={{ flex: 1, minWidth: 260 }}
                            aria-label="Select accessible health record to inspect"
                            value={record?._id || record?.id || ''}
                            onChange={(e) => {
                                const target = accessibleRecords.find((r) => String(r._id || r.id) === e.target.value);
                                if (target) handleOpenRecordViewer?.(target, { inlineOnly: true });
                            }}
                        >
                            <option value="">Select an accessible FHIR record to load inline...</option>
                            {accessibleRecords.map((r) => (
                                <option key={r._id || r.id} value={r._id || r.id}>
                                    {r.summary?.title || r.hiType} — {r.sourceHipName || r.sourceHipId || 'HIP'} ({formatDateTime?.(r.receivedAt || r.createdAt)})
                                </option>
                            ))}
                        </select>
                        {record && !recordInaccessible && rawBundle && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                    disabled={!downloadCheck.allowed}
                                    title={downloadCheck.allowed ? 'Print clinical record' : downloadCheck.reason}
                                    onClick={() => typeof window !== 'undefined' && window.print?.()}
                                >
                                    <FiPrinter /> Print
                                </button>
                                <button
                                    type="button"
                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                    disabled={!downloadCheck.allowed || viewerDownloading}
                                    title={downloadCheck.allowed ? 'Download verified FHIR JSON' : downloadCheck.reason}
                                    onClick={() => handleDownloadRecordJson?.(record._id || record.id)}
                                >
                                    <FiDownload /> Export JSON
                                </button>
                                {handleOpenModalViewer && (
                                    <button
                                        type="button"
                                        className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                        onClick={() => handleOpenModalViewer?.()}
                                    >
                                        <FiMaximize2 /> Fullscreen Viewer
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {!canDecrypt && (
                <div className="abdm-m3-banner abdm-m3-banner-error">
                    <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                    <div>
                        <strong>Clinical Decryption Restricted:</strong> Governance admins and non-clinical roles do not possess `DECRYPT_FHIR` permission. Clinical FHIR payloads remain inaccessible.
                    </div>
                </div>
            )}

            {viewerLoading && (
                <div className="abdm-m3-empty">Decrypting and validating FHIR R4 record against active consent...</div>
            )}

            {!viewerLoading && viewerError && (
                <div className="abdm-m3-banner abdm-m3-banner-error">
                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>{viewerError}</span>
                </div>
            )}

            {!viewerLoading && !viewerError && canDecrypt && recordInaccessible && (
                <div className="abdm-m3-banner abdm-m3-banner-warn">
                    <FiLock style={{ marginTop: 2, flexShrink: 0 }} />
                    <span>Consent revoked, expired, or retention elapsed. Clinical summary and FHIR content cleared.</span>
                </div>
            )}

            {!viewerLoading && !viewerError && canDecrypt && !record && (
                <div className="abdm-m3-empty">
                    {accessibleRecords.length === 0
                        ? 'No accessible decrypted FHIR records are available in this context yet.'
                        : 'Select an accessible record above or click "View FHIR" in Received Health Records.'}
                </div>
            )}

            {!viewerLoading && !viewerError && canDecrypt && !recordInaccessible && parsedFhir && parsedFhir.valid && (
                <div className="abdm-m3-card">
                    <div className="abdm-m3-row-between" style={{ marginBottom: 10 }}>
                        <div>
                            <h4 style={{ margin: 0, fontSize: '0.96rem' }}>{parsedFhir.composition?.title || record.summary?.title || record.hiType}</h4>
                            <span style={{ fontSize: '0.75rem', color: '#64748b' }}>
                                {record.hiType} • HIP: {record.sourceHipName || record.sourceHipId || '—'} • Clinical Date: {formatDateTime?.(record.clinicalDate || record.createdAt)}
                            </span>
                        </div>
                        <div className="abdm-m3-filter-pills abdm-m3-no-print">
                            {[
                                { id: 'summary', label: 'Clinical Sections' },
                                { id: 'timeline', label: `Timeline (${timeline.events.length})` },
                                { id: 'json', label: 'Raw FHIR JSON' },
                            ].map((t) => (
                                <button
                                    key={t.id}
                                    type="button"
                                    className={`abdm-m3-pill-btn ${viewTab === t.id ? 'active' : ''}`}
                                    onClick={() => setViewTab(t.id)}
                                >
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    </div>

                    {governingArtefact?.permission?.accessMode === 'VIEW' && (
                        <div className="abdm-m3-banner abdm-m3-banner-info">
                            <FiShield style={{ marginTop: 2, flexShrink: 0 }} />
                            <span>
                                <strong>VIEW-Only Consent:</strong> Export and offline download are blocked by patient consent until {formatDateTime?.(record.dataEraseAt)}.
                            </span>
                        </div>
                    )}

                    {viewTab === 'summary' && (
                        <div className="abdm-m3-list">
                            <div className="abdm-m3-card abdm-m3-card-muted">
                                <div className="abdm-m3-viewer-section-title">
                                    <FiUser /> Patient &amp; Encounter Context
                                </div>
                                <div className="abdm-m3-meta-grid">
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Patient Name</span>
                                        <span className="abdm-m3-meta-val">{parsedFhir.context.patient?.name || 'Not present in bundle'}</span>
                                    </div>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Encounter</span>
                                        <span className="abdm-m3-meta-val">{[parsedFhir.context.encounter?.classText, parsedFhir.context.encounter?.status].filter(Boolean).join(' • ') || '—'}</span>
                                    </div>
                                    <div className="abdm-m3-meta-cell">
                                        <span className="abdm-m3-meta-label">Authors / Facility</span>
                                        <span className="abdm-m3-meta-val">{[...(parsedFhir.composition?.authors || []), ...parsedFhir.context.practitioners, parsedFhir.context.organization?.name].filter(Boolean).join(', ') || '—'}</span>
                                    </div>
                                </div>
                            </div>

                            {parsedFhir.composition && (
                                <div className="abdm-m3-card abdm-m3-card-muted">
                                    <div className="abdm-m3-viewer-section-title">
                                        <FiFileText /> Composition Sections ({parsedFhir.composition.sections.length})
                                    </div>
                                    <div className="abdm-m3-list">
                                        {parsedFhir.composition.sections.map((sec) => (
                                            <div key={sec.index} className="abdm-m3-card" style={{ padding: 10 }}>
                                                <strong style={{ fontSize: '0.84rem' }}>{sec.title}</strong>
                                                {sec.narrativeText && (
                                                    <pre className="abdm-m3-fhir-narrative" style={{ marginTop: 6 }}>{sec.narrativeText}</pre>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            <div className="abdm-m3-meta-grid">
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Diagnostics &amp; Imaging</span>
                                    <span className="abdm-m3-meta-val">{parsedFhir.diagnosticReports.length + parsedFhir.imagingStudies.length} item(s)</span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Medications</span>
                                    <span className="abdm-m3-meta-val">{parsedFhir.medications.length} item(s)</span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Procedures, Plans &amp; Conditions</span>
                                    <span className="abdm-m3-meta-val">{parsedFhir.procedures.length + parsedFhir.conditions.length + (parsedFhir.carePlans || []).length} item(s)</span>
                                </div>
                                <div className="abdm-m3-meta-cell">
                                    <span className="abdm-m3-meta-label">Allergies / Immunizations / Docs / Bills</span>
                                    <span className="abdm-m3-meta-val">{parsedFhir.allergies.length + parsedFhir.immunizations.length + parsedFhir.documents.length + (parsedFhir.invoices || []).length} item(s)</span>
                                </div>
                            </div>

                            {parsedFhir.diagnosticReports.length > 0 && (
                                <div className="abdm-m3-card abdm-m3-card-muted">
                                    <div className="abdm-m3-viewer-section-title">Diagnostics &amp; Lab Results ({parsedFhir.diagnosticReports.length})</div>
                                    <div className="abdm-m3-list">
                                        {parsedFhir.diagnosticReports.map((dr, idx) => (
                                            <div key={dr.id || idx} className="abdm-m3-card" style={{ padding: 10 }}>
                                                <div className="abdm-m3-row-between">
                                                    <strong style={{ fontSize: '0.84rem' }}>{dr.title}</strong>
                                                    <span className="abdm-m3-chip">{dr.status || 'final'}</span>
                                                </div>
                                                {dr.conclusion && <div style={{ fontSize: '0.78rem', color: '#334155', marginTop: 4 }}>{dr.conclusion}</div>}
                                                {(dr.observations || []).length > 0 && (
                                                    <div className="abdm-m3-table-wrap" style={{ marginTop: 6 }}>
                                                        <table className="abdm-m3-table">
                                                            <thead><tr><th>Parameter</th><th>Value</th><th>Range</th></tr></thead>
                                                            <tbody>
                                                                {dr.observations.map((o, oIdx) => (
                                                                    <tr key={o.id || oIdx}>
                                                                        <td>{o.name}</td>
                                                                        <td><strong>{o.value || '—'}</strong></td>
                                                                        <td>{o.referenceRange || '—'}</td>
                                                                    </tr>
                                                                ))}
                                                            </tbody>
                                                        </table>
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {parsedFhir.medications.length > 0 && (
                                <div className="abdm-m3-card abdm-m3-card-muted">
                                    <div className="abdm-m3-viewer-section-title">Medications &amp; Prescriptions ({parsedFhir.medications.length})</div>
                                    <div className="abdm-m3-table-wrap">
                                        <table className="abdm-m3-table">
                                            <thead><tr><th>Medication</th><th>Dosage</th><th>Status</th><th>Authored</th></tr></thead>
                                            <tbody>
                                                {parsedFhir.medications.map((m, idx) => (
                                                    <tr key={m.id || idx}>
                                                        <td><strong>{m.medication}</strong></td>
                                                        <td>{m.dosage || '—'}</td>
                                                        <td>{m.status || '—'}</td>
                                                        <td>{formatDateTime?.(m.date)}</td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}

                            {parsedFhir.documents.length > 0 && (
                                <div className="abdm-m3-card abdm-m3-card-muted">
                                    <div className="abdm-m3-viewer-section-title">Unstructured Clinical Documents &amp; Attachments ({parsedFhir.documents.length})</div>
                                    <div className="abdm-m3-table-wrap">
                                        <table className="abdm-m3-table">
                                            <thead><tr><th>Title</th><th>Type</th><th>Format</th><th>Attachment Action</th></tr></thead>
                                            <tbody>
                                                {parsedFhir.documents.map((doc, idx) => {
                                                    const docKey = doc.id || `ws-doc-${idx}`;
                                                    const safeLink = buildSafeAttachmentHref(doc);
                                                    const canPreview = Boolean(
                                                        safeLink && !safeLink.external &&
                                                        (safeLink.contentType.startsWith('image/') ||
                                                         safeLink.contentType === 'application/pdf' ||
                                                         safeLink.contentType === 'text/plain')
                                                    );
                                                    const isOpen = inlinePreviewKey === docKey;
                                                    return (
                                                        <React.Fragment key={docKey}>
                                                            <tr>
                                                                <td><strong>{doc.title}</strong></td>
                                                                <td className="abdm-m3-mono">{doc.resourceType}</td>
                                                                <td className="abdm-m3-mono">{doc.contentType || '—'}</td>
                                                                <td>
                                                                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                                                                        {canPreview && (
                                                                            <button
                                                                                type="button"
                                                                                className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                                onClick={() => setInlinePreviewKey(isOpen ? null : docKey)}
                                                                            >
                                                                                <FiEye /> {isOpen ? 'Hide' : 'Preview'}
                                                                            </button>
                                                                        )}
                                                                        {safeLink ? (
                                                                            downloadCheck.allowed ? (
                                                                                <a
                                                                                    href={safeLink.href}
                                                                                    download={safeLink.external ? undefined : `${doc.title || 'attachment'}.${safeLink.contentType.includes('pdf') ? 'pdf' : 'bin'}`}
                                                                                    target={safeLink.external ? '_blank' : undefined}
                                                                                    rel={safeLink.external ? 'noopener noreferrer' : undefined}
                                                                                    className="abdm-m3-btn abdm-m3-btn-outline abdm-m3-btn-sm"
                                                                                >
                                                                                    <FiDownload /> Download
                                                                                </a>
                                                                            ) : (
                                                                                <span style={{ fontSize: '0.73rem', color: '#64748b' }}>VIEW-only</span>
                                                                            )
                                                                        ) : '—'}
                                                                    </div>
                                                                </td>
                                                            </tr>
                                                            {isOpen && canPreview && (
                                                                <tr>
                                                                    <td colSpan={4} style={{ background: '#f8fafc', padding: 10 }}>
                                                                        {safeLink.contentType.startsWith('image/') ? (
                                                                            <img
                                                                                src={safeLink.href}
                                                                                alt={doc.title || 'Attachment'}
                                                                                style={{ maxWidth: '100%', maxHeight: 320, borderRadius: 6 }}
                                                                            />
                                                                        ) : (
                                                                            <iframe
                                                                                title={doc.title || 'Attachment'}
                                                                                src={safeLink.href}
                                                                                sandbox=""
                                                                                style={{ width: '100%', height: 300, border: '1px solid #cbd5e1', borderRadius: 6 }}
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

                            {parsedFhir.unsupportedEntries.length > 0 && (
                                <div className="abdm-m3-banner abdm-m3-banner-warn">
                                    <FiAlertTriangle style={{ marginTop: 2, flexShrink: 0 }} />
                                    <span>
                                        {parsedFhir.unsupportedEntries.length} entry(ies) marked unsupported/unmapped in strict consent-boundary parser ({parsedFhir.unsupportedEntries.map((u) => u.resourceType).join(', ')}).
                                    </span>
                                </div>
                            )}

                            {handleOpenModalViewer && (
                                <div style={{ display: 'flex', justifyContent: 'flex-end' }} className="abdm-m3-no-print">
                                    <button
                                        type="button"
                                        className="abdm-m3-btn abdm-m3-btn-primary abdm-m3-btn-sm"
                                        onClick={() => handleOpenModalViewer?.()}
                                    >
                                        <FiMaximize2 /> Open Detailed Fullscreen Clinical View
                                    </button>
                                </div>
                            )}
                        </div>
                    )}

                    {viewTab === 'timeline' && (
                        <div>
                            <div className="abdm-m3-viewer-section-title">
                                <FiClock /> Chronological Clinical Events
                            </div>
                            {timeline.events.length === 0 ? (
                                <div className="abdm-m3-empty">No dated clinical events present inside this FHIR bundle.</div>
                            ) : (
                                <div className="abdm-m3-timeline">
                                    {timeline.events.map((ev, idx) => (
                                        <div key={ev.id || idx} className="abdm-m3-timeline-item">
                                            <span className="abdm-m3-timeline-dot" />
                                            <div className="abdm-m3-row-between">
                                                <strong>{ev.title}</strong>
                                                <span className="abdm-m3-chip">{ev.category}</span>
                                            </div>
                                            {ev.subtitle && <div style={{ color: '#475569', marginTop: 3 }}>{ev.subtitle}</div>}
                                            <div style={{ color: '#64748b', fontSize: '0.72rem', marginTop: 3 }}>
                                                {formatDateTime?.(ev.timestamp)}{ev.status ? ` • ${ev.status}` : ''}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    {viewTab === 'json' && (
                        <div>
                            <div className="abdm-m3-row-between" style={{ marginBottom: 8 }}>
                                <strong style={{ fontSize: '0.84rem' }}>Authorized Sanitized FHIR R4 Bundle JSON</strong>
                                <span className="abdm-m3-badge abdm-m3-badge-granted">Staging &amp; Crypto Fields Stripped</span>
                            </div>
                            <pre className="abdm-m3-json-pre">
                                {JSON.stringify(stripForbiddenUiFields(rawBundle), null, 2)}
                            </pre>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default AbdmHiuViewerWorkspace;
