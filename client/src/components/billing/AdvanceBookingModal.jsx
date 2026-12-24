import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import toast from 'react-hot-toast';
import { FiX, FiSearch, FiPrinter, FiCheckCircle, FiUser, FiCreditCard, FiDollarSign } from 'react-icons/fi';
import { billingAPI, patientAPI } from '../../utils/api';

const fmtINR = (n) => new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
}).format(Number(n) || 0);

const PAYMENT_MODES = ['Cash', 'UPI', 'Card', 'Bank Transfer'];
const BOOKING_PURPOSES = [
    'OPD Consultation',
    'IPD Admission',
    'Surgery / OT',
    'Lab / Package',
    'General Advance'
];
const QUICK_AMOUNTS = [1000, 2000, 5000, 10000];

const escapeHtml = (val) => String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const printAdvanceReceipt = (receipt) => {
    if (!receipt) return;
    const win = window.open('', '_blank', 'width=760,height=640');
    if (!win) {
        toast.error('Please allow pop-ups to print the advance receipt.');
        return;
    }

    const pat = receipt.patient || {};
    const dt = receipt.date ? new Date(receipt.date).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    }) : new Date().toLocaleString('en-IN');

    win.document.write(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<title>Advance Receipt - ${escapeHtml(receipt.receiptNumber || '')}</title>
<style>
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #0f172a; margin: 28px; }
  .card { max-width: 680px; margin: 0 auto; border: 1.5px solid #cbd5e1; border-radius: 12px; padding: 24px 28px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f766e; padding-bottom: 14px; margin-bottom: 18px; }
  .hosp { font-size: 20px; font-weight: 800; color: #0f172a; margin: 0 0 4px; }
  .sub { font-size: 12px; color: #475569; margin: 0; }
  .badge { background: #ccfbf1; color: #0f766e; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 20px; margin-bottom: 18px; font-size: 13px; }
  .row-lbl { color: #64748b; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; display: block; }
  .row-val { color: #0f172a; font-weight: 700; }
  .amount-box { background: #f0fdf4; border: 1.5px solid #bbf7d0; border-radius: 10px; padding: 14px 18px; display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; }
  .amount-lbl { font-size: 13px; font-weight: 700; color: #166534; }
  .amount-val { font-size: 24px; font-weight: 800; color: #15803d; }
  .footer { display: flex; justify-content: space-between; align-items: flex-end; border-top: 1px dashed #cbd5e1; padding-top: 14px; font-size: 12px; color: #475569; margin-top: 18px; }
  .sig { border-top: 1px solid #334155; padding-top: 4px; min-width: 170px; text-align: center; font-weight: 600; color: #0f172a; }
  @media print { body { margin: 10px; } .no-print { display: none; } }
</style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div>
        <h1 class="hosp">${escapeHtml(receipt.hospitalName || 'Medical365 Hospital')}</h1>
        ${receipt.hospitalAddress ? `<p class="sub">${escapeHtml(receipt.hospitalAddress)}</p>` : ''}
        ${receipt.hospitalPhone ? `<p class="sub">Tel: ${escapeHtml(receipt.hospitalPhone)}</p>` : ''}
      </div>
      <span class="badge">Advance Booking Receipt</span>
    </div>
    <div class="grid">
      <div><span class="row-lbl">Receipt No.</span><span class="row-val">${escapeHtml(receipt.receiptNumber || '—')}</span></div>
      <div><span class="row-lbl">Date & Time</span><span class="row-val">${escapeHtml(dt)}</span></div>
      <div><span class="row-lbl">Patient Name</span><span class="row-val">${escapeHtml(pat.name || '—')}</span></div>
      <div><span class="row-lbl">MRN / UHID &amp; Phone</span><span class="row-val">${escapeHtml(pat.mrn || pat.patientId || '—')} • ${escapeHtml(pat.phone || '—')}</span></div>
      <div><span class="row-lbl">Purpose / Booking Type</span><span class="row-val">${escapeHtml(receipt.purpose || 'General Advance')}</span></div>
      <div><span class="row-lbl">Payment Mode${receipt.referenceNumber ? ' &amp; Ref' : ''}</span><span class="row-val">${escapeHtml(receipt.paymentMode || 'Cash')}${receipt.referenceNumber ? ` (${escapeHtml(receipt.referenceNumber)})` : ''}</span></div>
      ${receipt.remarks ? `<div style="grid-column: 1 / -1;"><span class="row-lbl">Remarks</span><span class="row-val">${escapeHtml(receipt.remarks)}</span></div>` : ''}
    </div>
    <div class="amount-box">
      <div>
        <div class="amount-lbl">Advance Deposit Received</div>
        <div style="font-size: 12px; color: #166534; margin-top: 2px;">Updated Available Advance Balance: <strong>${escapeHtml(fmtINR(receipt.balanceAfter))}</strong></div>
      </div>
      <div class="amount-val">${escapeHtml(fmtINR(receipt.amount))}</div>
    </div>
    <div class="footer">
      <div>Collected by: <strong>${escapeHtml(receipt.collectedBy || 'Billing Desk')}</strong><br/>Computer-generated advance deposit receipt.</div>
      <div class="sig">Authorized Signature</div>
    </div>
  </div>
  <script>window.onload = function() { window.print(); };</script>
</body>
</html>`);
    win.document.close();
};

const AdvanceBookingModal = ({
    open,
    onClose,
    initialPatient = null,
    onSuccess,
    onViewPatientBilling
}) => {
    const [selectedPatient, setSelectedPatient] = useState(null);
    const [availableBalance, setAvailableBalance] = useState(0);
    const [loadingBalance, setLoadingBalance] = useState(false);

    const [patientQuery, setPatientQuery] = useState('');
    const [searchResults, setSearchResults] = useState([]);
    const [searching, setSearching] = useState(false);
    const [defaultPatients, setDefaultPatients] = useState([]);
    const searchTimerRef = useRef(null);

    const [amount, setAmount] = useState('');
    const [paymentMode, setPaymentMode] = useState('Cash');
    const [purpose, setPurpose] = useState('OPD Consultation');
    const [referenceNumber, setReferenceNumber] = useState('');
    const [remarks, setRemarks] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [receiptData, setReceiptData] = useState(null);

    // Initialize / reset modal state on open
    useEffect(() => {
        if (!open) return;
        setReceiptData(null);
        setAmount('');
        setPaymentMode('Cash');
        setPurpose('OPD Consultation');
        setReferenceNumber('');
        setRemarks('');
        setPatientQuery('');
        setSearchResults([]);

        if (initialPatient && initialPatient._id) {
            setSelectedPatient(initialPatient);
            setAvailableBalance(Number(initialPatient.advanceBalance) || 0);
        } else {
            setSelectedPatient(null);
            setAvailableBalance(0);
            billingAPI.getPatients()
                .then((res) => {
                    if (res?.success && Array.isArray(res.patients)) {
                        setDefaultPatients(res.patients.slice(0, 12));
                    }
                })
                .catch(() => {});
        }
    }, [open, initialPatient]);

    // Fetch live advance balance when a patient is chosen
    useEffect(() => {
        if (!open || !selectedPatient?._id) return;
        let cancelled = false;
        setLoadingBalance(true);
        billingAPI.getPatientAdvances(selectedPatient._id)
            .then((res) => {
                if (!cancelled && res?.success) {
                    setAvailableBalance(Number(res.availableAdvanceBalance) || 0);
                }
            })
            .catch(() => {})
            .finally(() => {
                if (!cancelled) setLoadingBalance(false);
            });
        return () => { cancelled = true; };
    }, [open, selectedPatient?._id]);

    // Escape key closes modal
    useEffect(() => {
        if (!open) return;
        const onKey = (e) => {
            if (e.key === 'Escape' && !submitting) onClose?.();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [open, submitting, onClose]);

    const handleSearchInput = (val) => {
        setPatientQuery(val);
        if (searchTimerRef.current) clearTimeout(searchTimerRef.current);

        if (!val.trim()) {
            setSearchResults([]);
            setSearching(false);
            return;
        }

        if (val.trim().length < 2) {
            const q = val.trim().toLowerCase();
            setSearchResults(
                defaultPatients.filter((p) =>
                    (p.name || '').toLowerCase().includes(q) ||
                    (p.mrn || '').toLowerCase().includes(q) ||
                    (p.patientId || '').toLowerCase().includes(q) ||
                    (p.phone || '').includes(q)
                )
            );
            return;
        }

        setSearching(true);
        searchTimerRef.current = setTimeout(async () => {
            try {
                const res = await patientAPI.search(val.trim());
                if (res?.success) {
                    setSearchResults(Array.isArray(res.data) ? res.data : (res.patients || []));
                }
            } catch {
                // Local fallback filter from loaded billing patients
                const q = val.trim().toLowerCase();
                setSearchResults(
                    defaultPatients.filter((p) =>
                        (p.name || '').toLowerCase().includes(q) ||
                        (p.mrn || '').toLowerCase().includes(q) ||
                        (p.patientId || '').toLowerCase().includes(q) ||
                        (p.phone || '').includes(q)
                    )
                );
            } finally {
                setSearching(false);
            }
        }, 250);
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!selectedPatient?._id) {
            toast.error('Please search and select a patient first.');
            return;
        }
        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
            toast.error('Please enter a valid positive advance amount.');
            return;
        }

        setSubmitting(true);
        try {
            const res = await billingAPI.collectAdvance({
                patientId: selectedPatient._id,
                amount: numericAmount,
                paymentMode,
                purpose,
                referenceNumber: referenceNumber.trim(),
                remarks: remarks.trim()
            });

            if (res?.success) {
                toast.success(res.message || `Advance deposit of ${fmtINR(numericAmount)} collected!`);
                setAvailableBalance(Number(res.availableAdvanceBalance) || 0);
                setReceiptData(res.receipt || null);
                onSuccess?.(res);
            } else {
                toast.error(res?.message || 'Failed to collect advance booking deposit.');
            }
        } catch (err) {
            toast.error(err?.response?.data?.message || 'Failed to record advance booking deposit.');
        } finally {
            setSubmitting(false);
        }
    };

    if (!open) return null;

    const displayedCandidates = patientQuery.trim() ? searchResults : defaultPatients;

    return createPortal(
        <div
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 10050,
                background: 'rgba(15, 23, 42, 0.55)',
                backdropFilter: 'blur(4px)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '16px'
            }}
            onClick={() => { if (!submitting) onClose?.(); }}
        >
            <div
                style={{
                    width: '100%',
                    maxWidth: '580px',
                    maxHeight: 'calc(100vh - 32px)',
                    background: '#ffffff',
                    borderRadius: '16px',
                    boxShadow: '0 24px 60px rgba(15, 23, 42, 0.25)',
                    border: '1px solid #e2e8f0',
                    display: 'flex',
                    flexDirection: 'column',
                    overflow: 'hidden',
                    fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif"
                }}
                onClick={(e) => e.stopPropagation()}
            >
                {/* Modal Header */}
                <div
                    style={{
                        background: 'linear-gradient(135deg, #0f766e 0%, #0d9488 100%)',
                        color: '#ffffff',
                        padding: '16px 20px',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '12px'
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <div style={{
                            width: '36px',
                            height: '36px',
                            borderRadius: '10px',
                            background: 'rgba(255,255,255,0.18)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center'
                        }}>
                            <FiDollarSign size={19} />
                        </div>
                        <div>
                            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>
                                {receiptData ? 'Advance Deposit Receipt' : 'Collect Advance Booking / Deposit'}
                            </h3>
                            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', opacity: 0.9 }}>
                                {receiptData
                                    ? 'Recorded in payment ledger & patient advance wallet'
                                    : 'Record advance payment against a patient account for upcoming services'}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => { if (!submitting) onClose?.(); }}
                        style={{
                            width: '32px',
                            height: '32px',
                            borderRadius: '8px',
                            border: 'none',
                            background: 'rgba(255,255,255,0.18)',
                            color: '#ffffff',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            flexShrink: 0
                        }}
                        aria-label="Close modal"
                    >
                        <FiX size={18} />
                    </button>
                </div>

                {/* Modal Body */}
                <div style={{ padding: '20px', overflowY: 'auto', flex: 1 }}>
                    {receiptData ? (
                        <div>
                            <div style={{
                                background: '#f0fdf4',
                                border: '1.5px solid #bbf7d0',
                                borderRadius: '12px',
                                padding: '16px',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '12px',
                                marginBottom: '16px'
                            }}>
                                <FiCheckCircle size={28} color="#16a34a" style={{ flexShrink: 0 }} />
                                <div>
                                    <div style={{ fontWeight: 800, color: '#14532d', fontSize: '0.98rem' }}>
                                        Advance of {fmtINR(receiptData.amount)} Collected!
                                    </div>
                                    <div style={{ fontSize: '0.8rem', color: '#166534', marginTop: '2px' }}>
                                        Receipt No: <strong>{receiptData.receiptNumber}</strong> • Mode: <strong>{receiptData.paymentMode}</strong>
                                    </div>
                                </div>
                            </div>

                            <div style={{
                                background: '#f8fafc',
                                border: '1px solid #e2e8f0',
                                borderRadius: '12px',
                                padding: '14px 16px',
                                display: 'grid',
                                gridTemplateColumns: '1fr 1fr',
                                gap: '10px 16px',
                                fontSize: '0.84rem',
                                marginBottom: '18px'
                            }}>
                                <div>
                                    <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 600 }}>Patient</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{receiptData.patient?.name}</div>
                                    <div style={{ color: '#475569', fontSize: '0.76rem' }}>
                                        {receiptData.patient?.mrn || '—'} • {receiptData.patient?.phone || '—'}
                                    </div>
                                </div>
                                <div>
                                    <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 600 }}>Purpose</div>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{receiptData.purpose}</div>
                                    {receiptData.referenceNumber && (
                                        <div style={{ color: '#475569', fontSize: '0.76rem' }}>Ref: {receiptData.referenceNumber}</div>
                                    )}
                                </div>
                                <div>
                                    <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 600 }}>Previous Balance</div>
                                    <div style={{ fontWeight: 700, color: '#475569' }}>{fmtINR(receiptData.previousBalance)}</div>
                                </div>
                                <div>
                                    <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 600 }}>Available Advance Balance</div>
                                    <div style={{ fontWeight: 800, color: '#0f766e', fontSize: '1rem' }}>{fmtINR(receiptData.balanceAfter)}</div>
                                </div>
                            </div>

                            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                <button
                                    type="button"
                                    onClick={() => printAdvanceReceipt(receiptData)}
                                    style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                        padding: '9px 16px',
                                        borderRadius: '9px',
                                        border: 'none',
                                        background: '#0284c7',
                                        color: '#ffffff',
                                        fontWeight: 700,
                                        fontSize: '0.86rem',
                                        cursor: 'pointer'
                                    }}
                                >
                                    <FiPrinter size={15} /> Print Receipt
                                </button>
                                {onViewPatientBilling && receiptData.patient?._id && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const patId = receiptData.patient?.mrn || receiptData.patient?._id;
                                            onClose?.();
                                            onViewPatientBilling(patId);
                                        }}
                                        style={{
                                            padding: '9px 15px',
                                            borderRadius: '9px',
                                            border: '1.5px solid #cbd5e1',
                                            background: '#ffffff',
                                            color: '#0f172a',
                                            fontWeight: 600,
                                            fontSize: '0.86rem',
                                            cursor: 'pointer'
                                        }}
                                    >
                                        Open Billing Profile
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => onClose?.()}
                                    style={{
                                        padding: '9px 18px',
                                        borderRadius: '9px',
                                        border: 'none',
                                        background: '#0f766e',
                                        color: '#ffffff',
                                        fontWeight: 700,
                                        fontSize: '0.86rem',
                                        cursor: 'pointer'
                                    }}
                                >
                                    Done
                                </button>
                            </div>
                        </div>
                    ) : (
                        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                            {/* 1. Patient Selector */}
                            <div>
                                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                    Patient (Name, UHID / MRN, or Phone) <span style={{ color: '#ef4444' }}>*</span>
                                </label>

                                {selectedPatient ? (
                                    <div style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: '12px',
                                        padding: '10px 14px',
                                        borderRadius: '10px',
                                        border: '1.5px solid #99f6e4',
                                        background: '#f0fdfa'
                                    }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                                            <div style={{
                                                width: '34px',
                                                height: '34px',
                                                borderRadius: '50%',
                                                background: '#0f766e',
                                                color: '#ffffff',
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                                fontWeight: 800,
                                                flexShrink: 0
                                            }}>
                                                {(selectedPatient.name || 'P').charAt(0).toUpperCase()}
                                            </div>
                                            <div style={{ minWidth: 0 }}>
                                                <div style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.9rem' }}>
                                                    {selectedPatient.name}
                                                </div>
                                                <div style={{ fontSize: '0.76rem', color: '#475569' }}>
                                                    {selectedPatient.mrn || selectedPatient.patientId || '—'} • {selectedPatient.phone || '—'}
                                                </div>
                                            </div>
                                        </div>
                                        <div style={{ textAlign: 'right', flexShrink: 0 }}>
                                            <div style={{ fontSize: '0.7rem', color: '#0f766e', fontWeight: 700 }}>
                                                Available Advance
                                            </div>
                                            <div style={{ fontSize: '0.9rem', fontWeight: 800, color: '#0f766e' }}>
                                                {loadingBalance ? '...' : fmtINR(availableBalance)}
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setSelectedPatient(null);
                                                    setAvailableBalance(0);
                                                    setPatientQuery('');
                                                }}
                                                style={{
                                                    marginTop: '2px',
                                                    background: 'none',
                                                    border: 'none',
                                                    padding: 0,
                                                    color: '#0284c7',
                                                    fontSize: '0.72rem',
                                                    fontWeight: 700,
                                                    cursor: 'pointer',
                                                    textDecoration: 'underline'
                                                }}
                                            >
                                                Change patient
                                            </button>
                                        </div>
                                    </div>
                                ) : (
                                    <div>
                                        <div style={{ position: 'relative' }}>
                                            <FiSearch style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
                                            <input
                                                type="text"
                                                value={patientQuery}
                                                onChange={(e) => handleSearchInput(e.target.value)}
                                                placeholder="Type patient name, UHID / MRN, or 10-digit mobile..."
                                                style={{
                                                    width: '100%',
                                                    padding: '10px 12px 10px 36px',
                                                    borderRadius: '9px',
                                                    border: '1.5px solid #cbd5e1',
                                                    fontSize: '0.88rem',
                                                    outline: 'none',
                                                    boxSizing: 'border-box'
                                                }}
                                            />
                                        </div>
                                        <div style={{
                                            marginTop: '6px',
                                            border: '1px solid #e2e8f0',
                                            borderRadius: '9px',
                                            maxHeight: '148px',
                                            overflowY: 'auto',
                                            background: '#ffffff'
                                        }}>
                                            {searching ? (
                                                <div style={{ padding: '10px 12px', fontSize: '0.82rem', color: '#64748b' }}>Searching patients...</div>
                                            ) : displayedCandidates.length === 0 ? (
                                                <div style={{ padding: '10px 12px', fontSize: '0.82rem', color: '#64748b' }}>
                                                    {patientQuery.trim() ? 'No matching patients found.' : 'Type at least 2 characters to search patients.'}
                                                </div>
                                            ) : (
                                                displayedCandidates.map((p) => (
                                                    <button
                                                        key={p._id}
                                                        type="button"
                                                        onClick={() => setSelectedPatient(p)}
                                                        style={{
                                                            width: '100%',
                                                            textAlign: 'left',
                                                            padding: '8px 12px',
                                                            border: 'none',
                                                            borderBottom: '1px solid #f1f5f9',
                                                            background: '#ffffff',
                                                            cursor: 'pointer',
                                                            display: 'flex',
                                                            alignItems: 'center',
                                                            justifyContent: 'space-between',
                                                            gap: '8px'
                                                        }}
                                                    >
                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                                                            <FiUser size={14} color="#64748b" />
                                                            <div>
                                                                <div style={{ fontWeight: 600, fontSize: '0.84rem', color: '#0f172a' }}>{p.name}</div>
                                                                <div style={{ fontSize: '0.74rem', color: '#64748b' }}>
                                                                    {p.mrn || p.patientId || p.uhid || '—'} • {p.phone || '—'}
                                                                </div>
                                                            </div>
                                                        </div>
                                                        <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#0f766e', flexShrink: 0 }}>
                                                            {Number(p.advanceBalance) > 0 ? `Adv: ${fmtINR(p.advanceBalance)}` : 'Select →'}
                                                        </span>
                                                    </button>
                                                ))
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* 2. Amount + Purpose Row */}
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                                <div>
                                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                        Advance Amount (₹) <span style={{ color: '#ef4444' }}>*</span>
                                    </label>
                                    <input
                                        type="number"
                                        min="1"
                                        step="any"
                                        required
                                        value={amount}
                                        onChange={(e) => setAmount(e.target.value)}
                                        placeholder="Enter amount (₹)"
                                        style={{
                                            width: '100%',
                                            padding: '9px 12px',
                                            borderRadius: '9px',
                                            border: '1.5px solid #cbd5e1',
                                            fontSize: '0.92rem',
                                            fontWeight: 700,
                                            outline: 'none',
                                            boxSizing: 'border-box'
                                        }}
                                    />
                                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                                        {QUICK_AMOUNTS.map((qAmt) => (
                                            <button
                                                key={qAmt}
                                                type="button"
                                                onClick={() => setAmount(String(qAmt))}
                                                style={{
                                                    padding: '3px 8px',
                                                    borderRadius: '6px',
                                                    border: Number(amount) === qAmt ? '1px solid #0f766e' : '1px solid #cbd5e1',
                                                    background: Number(amount) === qAmt ? '#ccfbf1' : '#f8fafc',
                                                    color: Number(amount) === qAmt ? '#0f766e' : '#475569',
                                                    fontSize: '0.72rem',
                                                    fontWeight: 700,
                                                    cursor: 'pointer'
                                                }}
                                            >
                                                +₹{qAmt.toLocaleString('en-IN')}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <div>
                                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                        Purpose / Booking Type
                                    </label>
                                    <select
                                        value={purpose}
                                        onChange={(e) => setPurpose(e.target.value)}
                                        style={{
                                            width: '100%',
                                            padding: '9px 12px',
                                            borderRadius: '9px',
                                            border: '1.5px solid #cbd5e1',
                                            fontSize: '0.88rem',
                                            fontWeight: 600,
                                            background: '#ffffff',
                                            color: '#0f172a',
                                            outline: 'none',
                                            boxSizing: 'border-box'
                                        }}
                                    >
                                        {BOOKING_PURPOSES.map((p) => (
                                            <option key={p} value={p}>{p}</option>
                                        ))}
                                    </select>
                                </div>
                            </div>

                            {/* 3. Payment Mode */}
                            <div>
                                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                    Payment Mode <span style={{ color: '#ef4444' }}>*</span>
                                </label>
                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                                    {PAYMENT_MODES.map((mode) => {
                                        const active = paymentMode === mode;
                                        return (
                                            <button
                                                key={mode}
                                                type="button"
                                                onClick={() => setPaymentMode(mode)}
                                                style={{
                                                    padding: '8px 6px',
                                                    borderRadius: '8px',
                                                    border: active ? '2px solid #0f766e' : '1.5px solid #cbd5e1',
                                                    background: active ? '#f0fdfa' : '#ffffff',
                                                    color: active ? '#0f766e' : '#334155',
                                                    fontWeight: 700,
                                                    fontSize: '0.8rem',
                                                    cursor: 'pointer',
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                    gap: '5px'
                                                }}
                                            >
                                                <FiCreditCard size={13} /> {mode}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* 4. Reference No. & Remarks */}
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                                <div>
                                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                        Reference / Transaction No. (Optional)
                                    </label>
                                    <input
                                        type="text"
                                        value={referenceNumber}
                                        onChange={(e) => setReferenceNumber(e.target.value)}
                                        placeholder={paymentMode === 'Cash' ? 'Voucher / Slip No.' : 'UTR / Card / Bank Ref No.'}
                                        style={{
                                            width: '100%',
                                            padding: '9px 12px',
                                            borderRadius: '9px',
                                            border: '1.5px solid #cbd5e1',
                                            fontSize: '0.86rem',
                                            outline: 'none',
                                            boxSizing: 'border-box'
                                        }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                        Remarks (Optional)
                                    </label>
                                    <input
                                        type="text"
                                        value={remarks}
                                        onChange={(e) => setRemarks(e.target.value)}
                                        placeholder="Notes for advance booking..."
                                        style={{
                                            width: '100%',
                                            padding: '9px 12px',
                                            borderRadius: '9px',
                                            border: '1.5px solid #cbd5e1',
                                            fontSize: '0.86rem',
                                            outline: 'none',
                                            boxSizing: 'border-box'
                                        }}
                                    />
                                </div>
                            </div>

                            {/* Submit Footer */}
                            <div style={{
                                display: 'flex',
                                justifyContent: 'flex-end',
                                gap: '10px',
                                paddingTop: '10px',
                                borderTop: '1px solid #f1f5f9'
                            }}>
                                <button
                                    type="button"
                                    disabled={submitting}
                                    onClick={() => onClose?.()}
                                    style={{
                                        padding: '9px 16px',
                                        borderRadius: '9px',
                                        border: '1.5px solid #cbd5e1',
                                        background: '#ffffff',
                                        color: '#475569',
                                        fontWeight: 600,
                                        fontSize: '0.86rem',
                                        cursor: 'pointer'
                                    }}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={submitting || !selectedPatient || !(Number(amount) > 0)}
                                    style={{
                                        padding: '9px 20px',
                                        borderRadius: '9px',
                                        border: 'none',
                                        background: (submitting || !selectedPatient || !(Number(amount) > 0)) ? '#94a3b8' : '#0f766e',
                                        color: '#ffffff',
                                        fontWeight: 700,
                                        fontSize: '0.86rem',
                                        cursor: (submitting || !selectedPatient || !(Number(amount) > 0)) ? 'not-allowed' : 'pointer'
                                    }}
                                >
                                    {submitting ? 'Recording...' : `Collect ${Number(amount) > 0 ? fmtINR(amount) : 'Advance'}`}
                                </button>
                            </div>
                        </form>
                    )}
                </div>
            </div>
        </div>,
        document.body
    );
};

export default AdvanceBookingModal;
