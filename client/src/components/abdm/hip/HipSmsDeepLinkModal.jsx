import React, { useState, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { FiMessageSquare, FiSend, FiX, FiClock, FiAlertTriangle } from 'react-icons/fi';
import { sendPatientSmsDeepLink, formatHipApiError } from '../../../utils/abdmHipApi';
import './AbdmHip.css';

const extractPhone10 = (raw) => {
    let digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
        digits = digits.slice(2);
    } else if (digits.length === 11 && digits.startsWith('0')) {
        digits = digits.slice(1);
    }
    return digits.slice(0, 10);
};

const maskPhoneDisplay = (raw) => {
    const digits = extractPhone10(raw);
    if (!digits) return null;
    return `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
};

const INDIAN_MOBILE_RE = /^[6-9]\d{9}$/;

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
    const [phoneNo, setPhoneNo] = useState(() =>
        extractPhone10(patient?.phone || patient?.mobile || patient?.abdm?.abhaMobile || '')
    );
    const [submitting, setSubmitting] = useState(false);
    const submittingRef = useRef(false);
    const [error, setError] = useState('');
    const [queuedResult, setQueuedResult] = useState(null);

    useEffect(() => {
        if (isOpen) {
            setCareContextInfo(defaultCareContextInfo || 'Medical Records Available');
            setPhoneNo(extractPhone10(patient?.phone || patient?.mobile || patient?.abdm?.abhaMobile || ''));
            setError('');
            setQueuedResult(null);
        }
    }, [isOpen, defaultCareContextInfo, patient]);

    if (!isOpen) return null;

    const patientName = patient?.name || patient?.fullName || 'Patient';
    const maskedMobile = maskPhoneDisplay(phoneNo || patient?.phone || patient?.mobile || patient?.abdm?.abhaMobile);
    const isPhoneValid = INDIAN_MOBILE_RE.test(String(phoneNo || '').trim());

    const handlePhoneChange = (e) => {
        setPhoneNo(extractPhone10(e.target.value));
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (submitting || submittingRef.current) return;
        const trimmed = String(careContextInfo || '').trim();
        if (!trimmed) {
            setError('Care context description is required for SMS invitation.');
            return;
        }
        const cleanPhone = String(phoneNo || '').replace(/\D/g, '');
        if (!INDIAN_MOBILE_RE.test(cleanPhone)) {
            setError('Please enter a valid 10-digit Indian mobile number starting with 6-9.');
            return;
        }
        submittingRef.current = true;
        setSubmitting(true);
        setError('');
        try {
            const res = await sendPatientSmsDeepLink(patientId, {
                patientModel,
                careContextInfo: trimmed,
                phoneNo: cleanPhone,
            });
            const isMockResult = Boolean(
                res?.mocked ||
                res?.deliveryMode === 'LOCAL_MOCK' ||
                res?.responseStatus === 'MOCK_QUEUED'
            );
            setQueuedResult(res);
            if (isMockResult) {
                toast(res?.message || 'Local Mock Mode active — SMS deep-link simulated locally (no SMS sent)', { icon: '⚠️' });
            } else {
                toast.success(res?.message || 'SMS deep-link queued with ABDM Gateway — awaiting delivery callback');
            }
            if (typeof onSent === 'function') {
                onSent(res);
            }
        } catch (err) {
            const fullMsg = formatHipApiError(err, 'Failed to queue SMS deep-link');
            setError(fullMsg);
            toast.error(fullMsg);
        } finally {
            submittingRef.current = false;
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
                            <label htmlFor="abdm-hip-sms-phone" className="abdm-hip-label">
                                Patient Mobile Number (+91, 10 digits)
                            </label>
                            <input
                                id="abdm-hip-sms-phone"
                                type="tel"
                                inputMode="numeric"
                                className="abdm-hip-input abdm-hip-mono"
                                value={phoneNo}
                                onChange={handlePhoneChange}
                                placeholder="e.g., 9876543210"
                                disabled={submitting}
                            />
                            <span className="abdm-hip-muted">
                                {isPhoneValid
                                    ? `Will send +91${phoneNo} to ABDM Gateway`
                                    : 'Enter a valid 10-digit Indian mobile number starting with 6-9'}
                            </span>
                        </div>

                        <div className="abdm-hip-field">
                            <label htmlFor="abdm-hip-sms-info" className="abdm-hip-label">
                                Care Context Summary (local audit note, max 120 chars)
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
                                {careContextInfo.length}/120 characters (recorded in facility audit log)
                            </span>
                        </div>

                        {error && <div className="abdm-hip-error-box">{error}</div>}

                        {queuedResult && (() => {
                            const isMockResult = Boolean(
                                queuedResult.mocked ||
                                queuedResult.deliveryMode === 'LOCAL_MOCK' ||
                                queuedResult.responseStatus === 'MOCK_QUEUED'
                            );
                            return (
                                <div className="abdm-hip-banner abdm-hip-banner--pending">
                                    <div className="abdm-hip-stack" style={{ gap: 6, width: '100%' }}>
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                                            {isMockResult ? (
                                                <span className="abdm-hip-pill abdm-hip-pill--slate">
                                                    <FiAlertTriangle size={12} />
                                                    Mock Simulation Only (No SMS Sent)
                                                </span>
                                            ) : (
                                                <span className="abdm-hip-pill abdm-hip-pill--amber">
                                                    <FiClock size={12} />
                                                    Queued at ABDM Gateway (Awaiting Callback)
                                                </span>
                                            )}
                                            {queuedResult.phoneNoMasked && (
                                                <span className="abdm-hip-mono">
                                                    Target: {queuedResult.phoneNoMasked}
                                                </span>
                                            )}
                                        </div>
                                        <div className="abdm-hip-muted">
                                            Request ID: <span className="abdm-hip-mono">{queuedResult.requestId || '—'}</span>
                                            {queuedResult.responseStatus && (
                                                <>
                                                    {' · '}Status: <span className="abdm-hip-mono">{queuedResult.responseStatus}</span>
                                                </>
                                            )}
                                        </div>
                                        <div className="abdm-hip-muted">
                                            {isMockResult
                                                ? (queuedResult.message || 'Local Mock Mode is enabled. NO request was sent to ABDM Gateway or patient mobile.')
                                                : <>Gateway accepted (HTTP 202). Final delivery confirmation arrives asynchronously on <span className="abdm-hip-mono">/patients/sms/on-notify</span>.</>}
                                        </div>
                                    </div>
                                </div>
                            );
                        })()}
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
                            disabled={submitting || !careContextInfo.trim() || !isPhoneValid}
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
