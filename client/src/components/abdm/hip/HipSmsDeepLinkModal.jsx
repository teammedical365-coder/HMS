import React, { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import { FiMessageSquare, FiSend, FiX, FiClock } from 'react-icons/fi';
import { sendPatientSmsDeepLink } from '../../../utils/abdmHipApi';
import './AbdmHip.css';

const maskPhoneDisplay = (raw) => {
    const digits = String(raw || '').replace(/\D/g, '').slice(-10);
    if (!digits) return null;
    return `******${digits.slice(-4)}`;
};

const HipSmsDeepLinkModal = ({
    isOpen,
    onClose,
    patientId,
    patientModel = 'User',
    patient = null,
    defaultCareContextInfo = '',
    onSent,
}) => {
    const [careContextInfo, setCareContextInfo] = useState(
        defaultCareContextInfo || 'Medical Records Available'
    );
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState('');
    const [queuedResult, setQueuedResult] = useState(null);

    useEffect(() => {
        if (isOpen) {
            setCareContextInfo(defaultCareContextInfo || 'Medical Records Available');
            setError('');
            setQueuedResult(null);
        }
    }, [isOpen, defaultCareContextInfo]);

    if (!isOpen) return null;

    const patientName = patient?.name || patient?.fullName || 'Patient';
    const maskedMobile = maskPhoneDisplay(patient?.phone || patient?.mobile);

    const handleSubmit = async (e) => {
        e.preventDefault();
        const trimmed = String(careContextInfo || '').trim();
        if (!trimmed) {
            setError('Care context description is required for SMS invitation.');
            return;
        }
        setSubmitting(true);
        setError('');
        try {
            const res = await sendPatientSmsDeepLink(patientId, {
                patientModel,
                careContextInfo: trimmed,
            });
            setQueuedResult(res);
            toast.success('SMS deep-link queued — awaiting ABDM delivery callback');
            if (typeof onSent === 'function') {
                onSent(res);
            }
        } catch (err) {
            const msg = err?.response?.data?.message || err?.message || 'Failed to queue SMS deep-link';
            setError(msg);
            toast.error(msg);
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="abdm-hip-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="abdm-hip-sms-title">
            <div className="abdm-hip-modal">
                <div className="abdm-hip-modal-header">
                    <h4 id="abdm-hip-sms-title" className="abdm-hip-modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <FiMessageSquare size={16} />
                        Send ABHA SMS Deep-Link Invitation
                    </h4>
                    <button
                        type="button"
                        className="abdm-hip-btn abdm-hip-btn--ghost abdm-hip-btn--sm"
                        onClick={onClose}
                        aria-label="Close modal"
                    >
                        <FiX size={16} />
                    </button>
                </div>

                <form onSubmit={handleSubmit}>
                    <div className="abdm-hip-modal-body">
                        <div className="abdm-hip-banner">
                            <div className="abdm-hip-banner-info">
                                <span>
                                    <strong>Patient:</strong> {patientName}
                                </span>
                                {maskedMobile && (
                                    <span className="abdm-hip-mono">
                                        Mobile: {maskedMobile}
                                    </span>
                                )}
                            </div>
                        </div>

                        <p className="abdm-hip-subtitle">
                            Sends an official HIE-CM v3 SMS deep-link notification via ABDM Gateway so the patient can discover and link their care contexts in any PHR app.
                        </p>

                        <div className="abdm-hip-field">
                            <label htmlFor="abdm-hip-sms-info" className="abdm-hip-label">
                                Care Context Summary (max 120 chars)
                            </label>
                            <input
                                id="abdm-hip-sms-info"
                                type="text"
                                className="abdm-hip-input"
                                value={careContextInfo}
                                onChange={(e) => setCareContextInfo(e.target.value)}
                                maxLength={120}
                                placeholder="e.g., OPD Consultation & Lab Report - Dec 2026"
                                disabled={submitting}
                            />
                            <span className="abdm-hip-muted">
                                {careContextInfo.length}/120 characters
                            </span>
                        </div>

                        {error && <div className="abdm-hip-error-box">{error}</div>}

                        {queuedResult && (
                            <div className="abdm-hip-banner abdm-hip-banner--pending">
                                <div className="abdm-hip-stack" style={{ gap: 6, width: '100%' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                                        <span className="abdm-hip-pill abdm-hip-pill--amber">
                                            <FiClock size={12} />
                                            Queued / Pending Callback
                                        </span>
                                        {queuedResult.phoneNoMasked && (
                                            <span className="abdm-hip-mono">
                                                Target: {queuedResult.phoneNoMasked}
                                            </span>
                                        )}
                                    </div>
                                    <div className="abdm-hip-muted">
                                        Request ID: <span className="abdm-hip-mono">{queuedResult.requestId || '—'}</span>
                                    </div>
                                    <div className="abdm-hip-muted">
                                        Gateway accepted (HTTP 202). Final delivery status arrives asynchronously on <span className="abdm-hip-mono">/patients/sms/on-notify</span>.
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    <div className="abdm-hip-modal-footer">
                        <button
                            type="button"
                            className="abdm-hip-btn abdm-hip-btn--secondary"
                            onClick={onClose}
                        >
                            {queuedResult ? 'Close' : 'Cancel'}
                        </button>
                        <button
                            type="submit"
                            className="abdm-hip-btn abdm-hip-btn--primary"
                            disabled={submitting || !careContextInfo.trim()}
                        >
                            <FiSend size={14} />
                            {submitting ? 'Queuing SMS...' : 'Send Deep-Link SMS'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default HipSmsDeepLinkModal;
