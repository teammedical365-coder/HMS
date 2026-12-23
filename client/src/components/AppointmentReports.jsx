import React, { useState, useEffect, useRef } from 'react';
import ReactDOM from 'react-dom';
import toast from 'react-hot-toast';
import apiClient, { reportAPI } from '../utils/api';

const resolveDocumentUrl = (rawUrl) => {
    const val = String(rawUrl || '').trim();
    if (!val) return '';
    if (/^(https?:|blob:|data:)/i.test(val)) return val;
    const rawApi = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
    const apiOrigin = rawApi.endsWith('/api') ? rawApi.slice(0, -4) : rawApi;
    const base = apiOrigin || (typeof window !== 'undefined' && window.location.hostname.includes('localhost') ? 'http://localhost:3000' : '');
    if (!base) return val;
    return `${base}${val.startsWith('/') ? '' : '/'}${val}`;
};

const AppointmentReports = ({ appointmentId, prescriptions = [] }) => {
    const [reports, setReports] = useState([]);
    const [loading, setLoading] = useState(false);
    const [uploadFile, setUploadFile] = useState(null);
    const [uploading, setUploading] = useState(false);
    const [previewFile, setPreviewFile] = useState(null);
    const [previewBlobUrl, setPreviewBlobUrl] = useState('');
    const [previewMimeType, setPreviewMimeType] = useState('');
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewLoadError, setPreviewLoadError] = useState(false);
    const activeBlobUrlRef = useRef('');

    const revokeActiveBlob = () => {
        if (activeBlobUrlRef.current) {
            try { URL.revokeObjectURL(activeBlobUrlRef.current); } catch (_) {}
            activeBlobUrlRef.current = '';
        }
    };

    const closePreview = () => {
        revokeActiveBlob();
        setPreviewBlobUrl('');
        setPreviewMimeType('');
        setPreviewLoading(false);
        setPreviewLoadError(false);
        setPreviewFile(null);
    };

    useEffect(() => {
        if (!appointmentId) return;
        
        setLoading(true);
        reportAPI.getReportsByAppointment(appointmentId)
            .then(res => {
                if (res.success) {
                    setReports(res.reports || []);
                }
            })
            .catch(err => console.error("Error fetching appointment reports:", err))
            .finally(() => setLoading(false));
    }, [appointmentId]);

    useEffect(() => {
        return () => revokeActiveBlob();
    }, []);

    useEffect(() => {
        if (!previewFile) return undefined;
        const onKeyDown = (e) => {
            if (e.key === 'Escape') closePreview();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [previewFile]);

    const isPDF = (mimetype, url = '', name = '') =>
        mimetype === 'application/pdf' ||
        (typeof mimetype === 'string' && mimetype.toLowerCase().endsWith('pdf')) ||
        /\.pdf(\?|#|$)/i.test(String(url || '')) ||
        /\.pdf$/i.test(String(name || ''));

    const rawFiles = [
        ...prescriptions.map(p => ({ 
            ...p, 
            name: p.name || 'Prescription',
            source: 'prescription' 
        })),
        ...reports.map(r => ({
            name: r.fileName || 'Medical Report',
            url: r.url,
            uploadedAt: r.uploadedAt,
            mimetype: r.mimeType,
            uploadedByRole: r.uploadedByRole,
            source: 'report'
        }))
    ];

    const allFiles = Array.from(new Map(rawFiles.map(f => [f.url || f.name, f])).values());

    const handleUpload = async (e) => {
        e.preventDefault();
        if (!uploadFile || !appointmentId) return;
        setUploading(true);
        const formData = new FormData();
        formData.append('reportFile', uploadFile);
        formData.append('appointmentId', appointmentId);
        try {
            const res = await reportAPI.uploadReport(formData);
            if (res.success) {
                toast.success('Report uploaded successfully!');
                setUploadFile(null);
                // re-fetch reports
                const newRes = await reportAPI.getReportsByAppointment(appointmentId);
                if (newRes.success) {
                    setReports(newRes.reports || []);
                }
            } else {
                toast.error(res.message || 'Failed to upload report');
            }
        } catch (err) {
            console.error("Upload error:", err);
            toast.error("Upload failed.");
        } finally {
            setUploading(false);
        }
    };

    const isImageFile = (mimetype, url = '', name = '') =>
        (typeof mimetype === 'string' && mimetype.toLowerCase().startsWith('image/')) ||
        /\.(jpg|jpeg|png|webp|gif|bmp)(\?|#|$)/i.test(String(url || '')) ||
        /\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(String(name || ''));

    const handleOpenPreview = async (file) => {
        const resolvedUrl = resolveDocumentUrl(file?.url);
        if (!resolvedUrl) return;
        revokeActiveBlob();
        setPreviewBlobUrl('');
        setPreviewMimeType(file?.mimetype || '');
        setPreviewLoadError(false);
        setPreviewFile({ ...file, resolvedUrl });

        // Fetch backend-hosted files (e.g. api.medical365.in /api/files/view or /api/patients/reports)
        // as an authenticated Blob so inline img/iframe previews use same-origin blob: URLs and never trigger X-Frame-Options blocks.
        const isBackendApiOrLocal =
            resolvedUrl.startsWith('/') ||
            /\/api\//i.test(resolvedUrl) ||
            /\/uploads\//i.test(resolvedUrl) ||
            isPDF(file?.mimetype, resolvedUrl, file?.name);

        if (!isBackendApiOrLocal) {
            return;
        }

        setPreviewLoading(true);
        try {
            let fetchTarget = resolvedUrl;
            // For /api/files/view?key=..., request mode=stream when fetching blob directly
            if (/\/api\/files\/view\?/i.test(fetchTarget) && !/[?&]mode=/i.test(fetchTarget)) {
                fetchTarget += '&mode=stream';
            }

            const rawApi = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
            const apiOrigin = rawApi.endsWith('/api') ? rawApi.slice(0, -4) : rawApi;
            const isAppBackendUrl =
                fetchTarget.startsWith('/') ||
                (apiOrigin && fetchTarget.startsWith(apiOrigin)) ||
                (typeof window !== 'undefined' && fetchTarget.startsWith(window.location.origin));

            let blob;
            if (isAppBackendUrl) {
                const res = await apiClient.get(fetchTarget, { responseType: 'blob' });
                blob = res?.data;
            } else {
                const resp = await fetch(fetchTarget);
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                blob = await resp.blob();
            }

            if (blob && blob.size > 0) {
                const objectUrl = URL.createObjectURL(blob);
                activeBlobUrlRef.current = objectUrl;
                setPreviewBlobUrl(objectUrl);
                if (blob.type) setPreviewMimeType(blob.type);
            } else {
                setPreviewLoadError(true);
            }
        } catch (err) {
            console.warn('[AppointmentReports] Blob preview fallback failed:', err?.message);
            // Only fall back to direct URL for images on external hosts; iframes on api.medical365.in show download fallback if blocked
            if (!isImageFile(file?.mimetype, resolvedUrl, file?.name)) {
                setPreviewLoadError(true);
            }
        } finally {
            setPreviewLoading(false);
        }
    };

    return (
        <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                <h3 style={{ margin: 0, color: '#1e293b' }}>📁 Appointment Reports &amp; Files</h3>
            </div>
            
            <form onSubmit={handleUpload} style={{ display: 'flex', gap: '8px', marginBottom: '16px', alignItems: 'center', background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                <input 
                    type="file" 
                    onChange={e => setUploadFile(e.target.files[0])} 
                    style={{ flex: 1, fontSize: '13px' }}
                    required
                />
                <button type="submit" disabled={uploading || !uploadFile} style={{ padding: '6px 14px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: '6px', fontSize: '13px', cursor: 'pointer', opacity: (uploading || !uploadFile) ? 0.6 : 1 }}>
                    {uploading ? 'Uploading...' : 'Upload'}
                </button>
            </form>

            {loading && <p style={{ color: '#94a3b8', fontSize: '13px' }}>Loading reports…</p>}
            {!loading && allFiles.length === 0 && (
                <div style={{ textAlign: 'center', padding: '40px', color: '#94a3b8', border: '1px dashed #e2e8f0', borderRadius: '10px' }}>
                    <div style={{ fontSize: '2rem', marginBottom: '8px' }}>📂</div>
                    <p>No uploaded reports or files for this visit.</p>
                </div>
            )}
            {allFiles.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {allFiles.map((f, i) => (
                        <div key={i} style={{ display: 'flex', flexDirection: 'column', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', overflow: 'hidden' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 14px' }}>
                                <div style={{ fontSize: '1.4rem' }}>{isPDF(f.mimetype, f.url, f.name) ? '📄' : '🖼️'}</div>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <div style={{ fontWeight: 600, color: '#1e293b', fontSize: '14px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                        {f.name || 'Unnamed file'}
                                    </div>
                                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                                        {f.source === 'prescription' ? '📝 Prescription' : '📋 Report'}
                                        {f.uploadedByRole && ` (via ${f.uploadedByRole})`}
                                        {f.uploadedAt && ` · ${new Date(f.uploadedAt).toLocaleDateString('en-IN')}`}
                                    </div>
                                </div>
                                
                                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                    {f.url ? (
                                        <button
                                            type="button"
                                            onClick={() => handleOpenPreview(f)}
                                            style={{ background: '#3b82f6', color: '#fff', padding: '6px 14px', borderRadius: '6px', fontSize: '12px', fontWeight: 600, border: 'none', cursor: 'pointer', whiteSpace: 'nowrap' }}
                                        >
                                            View
                                        </button>
                                    ) : (
                                        <span style={{ color: '#94a3b8', fontSize: '12px' }}>No URL</span>
                                    )}
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {/* In-Page Document Preview Modal */}
            {previewFile && typeof document !== 'undefined' && ReactDOM.createPortal(
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={previewFile.name || 'Document Preview'}
                    onClick={closePreview}
                    style={{
                        position: 'fixed',
                        inset: 0,
                        zIndex: 99999,
                        background: 'rgba(15, 23, 42, 0.72)',
                        backdropFilter: 'blur(4px)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '16px'
                    }}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            background: '#ffffff',
                            borderRadius: '14px',
                            width: 'min(94vw, 960px)',
                            height: 'min(90vh, 820px)',
                            display: 'flex',
                            flexDirection: 'column',
                            overflow: 'hidden',
                            boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.35)'
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '12px',
                                padding: '14px 20px',
                                borderBottom: '1px solid #e2e8f0',
                                background: '#f8fafc'
                            }}
                        >
                            <div style={{ minWidth: 0 }}>
                                <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#0f172a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {isPDF(previewMimeType || previewFile.mimetype, previewFile.resolvedUrl, previewFile.name) ? '📄' : '🖼️'} {previewFile.name || 'Document Preview'}
                                </h4>
                                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                                    {previewFile.source === 'prescription' ? 'Prescription' : 'Report'}
                                    {previewFile.uploadedByRole ? ` (via ${previewFile.uploadedByRole})` : ''}
                                    {previewFile.uploadedAt ? ` · ${new Date(previewFile.uploadedAt).toLocaleDateString('en-IN')}` : ''}
                                </div>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                                <a
                                    href={previewBlobUrl || previewFile.resolvedUrl}
                                    download={previewFile.name || 'document'}
                                    style={{
                                        padding: '7px 14px',
                                        borderRadius: '8px',
                                        border: '1px solid #cbd5e1',
                                        background: '#ffffff',
                                        color: '#0f172a',
                                        fontSize: '12.5px',
                                        fontWeight: 600,
                                        textDecoration: 'none'
                                    }}
                                >
                                    Download
                                </a>
                                <button
                                    type="button"
                                    onClick={closePreview}
                                    style={{
                                        padding: '7px 14px',
                                        borderRadius: '8px',
                                        border: 'none',
                                        background: '#ef4444',
                                        color: '#ffffff',
                                        fontSize: '12.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer'
                                    }}
                                >
                                    Close ✕
                                </button>
                            </div>
                        </div>

                        <div
                            style={{
                                flex: 1,
                                minHeight: 0,
                                background: '#f1f5f9',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                overflow: 'auto',
                                padding: '16px'
                            }}
                        >
                            {(() => {
                                const effectiveSrc = previewBlobUrl || previewFile.resolvedUrl;
                                const effectiveMime = previewMimeType || previewFile.mimetype;
                                const treatAsImage = isImageFile(effectiveMime, previewFile.resolvedUrl, previewFile.name);
                                const treatAsPdf = !treatAsImage && isPDF(effectiveMime, previewFile.resolvedUrl, previewFile.name);

                                if (previewLoading) {
                                    return (
                                        <div style={{ color: '#475569', fontWeight: 600, fontSize: '14px' }}>
                                            Loading report preview...
                                        </div>
                                    );
                                }
                                if (previewLoadError) {
                                    return (
                                        <div style={{ textAlign: 'center', color: '#475569', padding: '24px' }}>
                                            <p style={{ margin: '0 0 12px', fontWeight: 600 }}>Unable to render inline preview for this file.</p>
                                            <a
                                                href={effectiveSrc}
                                                download={previewFile.name || 'document'}
                                                style={{
                                                    display: 'inline-block',
                                                    padding: '8px 16px',
                                                    borderRadius: '8px',
                                                    background: '#2563eb',
                                                    color: '#ffffff',
                                                    fontWeight: 600,
                                                    textDecoration: 'none'
                                                }}
                                            >
                                                Download File
                                            </a>
                                        </div>
                                    );
                                }
                                if (treatAsImage || (!treatAsPdf && previewBlobUrl && !String(effectiveMime || '').includes('pdf'))) {
                                    return (
                                        <img
                                            src={effectiveSrc}
                                            alt={previewFile.name || 'Uploaded Document'}
                                            onError={() => setPreviewLoadError(true)}
                                            style={{
                                                maxWidth: '100%',
                                                maxHeight: '100%',
                                                objectFit: 'contain',
                                                borderRadius: '8px',
                                                boxShadow: '0 4px 16px rgba(15, 23, 42, 0.12)',
                                                background: '#ffffff'
                                            }}
                                        />
                                    );
                                }
                                return (
                                    <iframe
                                        src={effectiveSrc}
                                        title={previewFile.name || 'PDF Preview'}
                                        style={{
                                            width: '100%',
                                            height: '100%',
                                            border: 'none',
                                            borderRadius: '8px',
                                            background: '#ffffff'
                                        }}
                                    />
                                );
                            })()}
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </div>
    );
};

export default AppointmentReports;
