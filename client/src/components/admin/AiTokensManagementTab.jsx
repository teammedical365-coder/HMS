import React, { useState, useEffect } from 'react';
import { superAdminAiTokensAPI } from '../../utils/api';

const formatNum = (val) => Math.max(0, Math.round(Number(val) || 0)).toLocaleString('en-IN');

const AiTokensManagementTab = () => {
    const [hospitals, setHospitals] = useState([]);
    const [loading, setLoading] = useState(true);
    const [searchQuery, setSearchQuery] = useState('');
    const [feedback, setFeedback] = useState(null);

    // Support contact state
    const [supportContact, setSupportContact] = useState({ phone: '7255990532', email: 'support@medical365.in' });
    const [editingContact, setEditingContact] = useState(false);
    const [contactForm, setContactForm] = useState({ phone: '7255990532', email: 'support@medical365.in' });
    const [savingContact, setSavingContact] = useState(false);

    // Add Tokens modal state
    const [topupHospital, setTopupHospital] = useState(null);
    const [topupAmount, setTopupAmount] = useState('50000');
    const [topupNote, setTopupNote] = useState('');
    const [submittingTopup, setSubmittingTopup] = useState(false);

    // Doctor Usage modal state
    const [usageModalHospital, setUsageModalHospital] = useState(null);
    const [usageData, setUsageData] = useState(null);
    const [loadingUsage, setLoadingUsage] = useState(false);

    const fetchData = async () => {
        setLoading(true);
        try {
            const res = await superAdminAiTokensAPI.getHospitals();
            if (res?.success) {
                setHospitals(res.hospitals || []);
                if (res.supportContact) {
                    setSupportContact(res.supportContact);
                    setContactForm(res.supportContact);
                }
            }
        } catch (err) {
            setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to load AI Tokens overview.' });
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        let active = true;
        superAdminAiTokensAPI.getHospitals()
            .then((res) => {
                if (!active) return;
                if (res?.success) {
                    setHospitals(res.hospitals || []);
                    if (res.supportContact) {
                        setSupportContact(res.supportContact);
                        setContactForm(res.supportContact);
                    }
                }
            })
            .catch((err) => {
                if (!active) return;
                setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to load AI Tokens overview.' });
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => { active = false; };
    }, []);

    const handleSaveContact = async (e) => {
        e.preventDefault();
        setSavingContact(true);
        setFeedback(null);
        try {
            const res = await superAdminAiTokensAPI.updateSupportContact(contactForm);
            if (res?.success && res.supportContact) {
                setSupportContact(res.supportContact);
                setContactForm(res.supportContact);
                setEditingContact(false);
                setFeedback({ type: 'success', text: 'Platform support contact updated for Hospital Admins.' });
            }
        } catch (err) {
            setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to update support contact.' });
        } finally {
            setSavingContact(false);
        }
    };

    const handleAddTokens = async (e) => {
        e.preventDefault();
        if (!topupHospital) return;
        const parsed = Math.round(Number(topupAmount) || 0);
        if (parsed <= 0) {
            setFeedback({ type: 'error', text: 'Enter a positive token amount to add.' });
            return;
        }
        setSubmittingTopup(true);
        setFeedback(null);
        try {
            const res = await superAdminAiTokensAPI.addTokens(topupHospital.hospitalId, {
                amount: parsed,
                note: topupNote
            });
            if (res?.success) {
                setFeedback({
                    type: 'success',
                    text: res.message || `Added ${formatNum(parsed)} AI Tokens to ${topupHospital.hospitalName}.`
                });
                setTopupHospital(null);
                setTopupNote('');
                await fetchData();
            }
        } catch (err) {
            setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to add AI tokens.' });
        } finally {
            setSubmittingTopup(false);
        }
    };

    const handleToggleActive = async (hospital) => {
        const nextActive = !hospital.isActive;
        setFeedback(null);
        try {
            const res = await superAdminAiTokensAPI.addTokens(hospital.hospitalId, {
                amount: 0,
                isActive: nextActive,
                note: nextActive ? 'Activated by Super Admin' : 'Deactivated by Super Admin'
            });
            if (res?.success) {
                setFeedback({
                    type: 'success',
                    text: `${hospital.hospitalName}: AI Tokens ${nextActive ? 'Activated' : 'Deactivated'}.`
                });
                await fetchData();
            }
        } catch (err) {
            setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to update active status.' });
        }
    };

    const handleOpenUsage = async (hospital) => {
        setUsageModalHospital(hospital);
        setUsageData(null);
        setLoadingUsage(true);
        try {
            const res = await superAdminAiTokensAPI.getHospitalUsage(hospital.hospitalId);
            if (res?.success) {
                setUsageData(res);
            }
        } catch (err) {
            setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to fetch hospital doctor usage.' });
        } finally {
            setLoadingUsage(false);
        }
    };

    const filteredHospitals = (hospitals || []).filter((h) => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return true;
        return (
            (h.hospitalName || '').toLowerCase().includes(q) ||
            (h.hospitalCode || '').toLowerCase().includes(q) ||
            (h.city || '').toLowerCase().includes(q)
        );
    });

    const totalRemainingAll = filteredHospitals.reduce((acc, h) => acc + (Number(h.remaining) || 0), 0);
    const totalUsedAll = filteredHospitals.reduce((acc, h) => acc + (Number(h.used) || 0), 0);
    const activeCount = filteredHospitals.filter((h) => h.isActive).length;

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            {/* Top Header & KPI Strip */}
            <div style={{ background: '#ffffff', borderRadius: '14px', border: '1px solid #e2e8f0', padding: '20px', boxShadow: '0 2px 10px rgba(15,23,42,0.04)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
                    <div>
                        <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 700, color: '#0f172a' }}>AI Tokens Management</h2>
                        <p style={{ margin: '4px 0 0', fontSize: '13px', color: '#64748b' }}>
                            Manage hospital-level 1,00,000 AI Token allocations, top-ups, active status, doctor-wise consumption & Hospital Admin support contact.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={fetchData}
                        disabled={loading}
                        style={{ padding: '9px 16px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#f8fafc', color: '#0f172a', fontWeight: 600, fontSize: '13px', cursor: 'pointer' }}
                    >
                        {loading ? 'Refreshing...' : 'Refresh Quotas'}
                    </button>
                </div>

                {feedback && (
                    <div
                        style={{
                            marginBottom: '14px',
                            padding: '10px 14px',
                            borderRadius: '8px',
                            fontSize: '13px',
                            fontWeight: 500,
                            background: feedback.type === 'error' ? '#fef2f2' : '#ecfdf5',
                            color: feedback.type === 'error' ? '#b91c1c' : '#047857',
                            border: `1px solid ${feedback.type === 'error' ? '#fecaca' : '#a7f3d0'}`,
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center'
                        }}
                    >
                        <span>{feedback.text}</span>
                        <button type="button" onClick={() => setFeedback(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: 700, color: 'inherit' }}>✕</button>
                    </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' }}>
                    <div style={{ padding: '14px 16px', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0' }}>
                        <div style={{ fontSize: '12px', color: '#64748b', fontWeight: 600 }}>Hospitals Listed</div>
                        <div style={{ fontSize: '22px', fontWeight: 700, color: '#0f172a', marginTop: '4px' }}>{filteredHospitals.length}</div>
                        <div style={{ fontSize: '12px', color: '#16a34a', marginTop: '2px' }}>{activeCount} active AI quotas</div>
                    </div>
                    <div style={{ padding: '14px 16px', borderRadius: '10px', background: '#eef2ff', border: '1px solid #c7d2fe' }}>
                        <div style={{ fontSize: '12px', color: '#4338ca', fontWeight: 600 }}>Remaining Tokens Pool</div>
                        <div style={{ fontSize: '22px', fontWeight: 700, color: '#312e81', marginTop: '4px' }}>{formatNum(totalRemainingAll)}</div>
                        <div style={{ fontSize: '12px', color: '#4f46e5', marginTop: '2px' }}>Tokens available</div>
                    </div>
                    <div style={{ padding: '14px 16px', borderRadius: '10px', background: '#fff7ed', border: '1px solid #fed7aa' }}>
                        <div style={{ fontSize: '12px', color: '#c2410c', fontWeight: 600 }}>Total Tokens Consumed</div>
                        <div style={{ fontSize: '22px', fontWeight: 700, color: '#9a3412', marginTop: '4px' }}>{formatNum(totalUsedAll)}</div>
                        <div style={{ fontSize: '12px', color: '#ea580c', marginTop: '2px' }}>Across all doctors</div>
                    </div>
                    <div style={{ padding: '14px 16px', borderRadius: '10px', background: '#f0fdf4', border: '1px solid #bbf7d0' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: '12px', color: '#15803d', fontWeight: 600 }}>Hospital Admin Support Contact</span>
                            <button
                                type="button"
                                onClick={() => setEditingContact((v) => !v)}
                                style={{ background: 'none', border: 'none', color: '#0f766e', fontWeight: 600, fontSize: '12px', cursor: 'pointer', textDecoration: 'underline' }}
                            >
                                {editingContact ? 'Cancel' : 'Edit'}
                            </button>
                        </div>
                        {!editingContact ? (
                            <div style={{ marginTop: '6px', fontSize: '13px', color: '#0f172a' }}>
                                <div><strong>Phone:</strong> {supportContact.phone}</div>
                                <div style={{ wordBreak: 'break-all' }}><strong>Email:</strong> {supportContact.email}</div>
                            </div>
                        ) : (
                            <form onSubmit={handleSaveContact} style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <input
                                    type="text"
                                    value={contactForm.phone}
                                    onChange={(e) => setContactForm((p) => ({ ...p, phone: e.target.value }))}
                                    placeholder="Support Phone"
                                    required
                                    style={{ padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                                />
                                <input
                                    type="email"
                                    value={contactForm.email}
                                    onChange={(e) => setContactForm((p) => ({ ...p, email: e.target.value }))}
                                    placeholder="Support Email"
                                    required
                                    style={{ padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '12px' }}
                                />
                                <button
                                    type="submit"
                                    disabled={savingContact}
                                    style={{ padding: '6px 10px', borderRadius: '6px', border: 'none', background: '#0f766e', color: '#fff', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                                >
                                    {savingContact ? 'Saving...' : 'Save Contact'}
                                </button>
                            </form>
                        )}
                    </div>
                </div>
            </div>

            {/* Hospital Search & Table */}
            <div style={{ background: '#ffffff', borderRadius: '14px', border: '1px solid #e2e8f0', padding: '20px', boxShadow: '0 2px 10px rgba(15,23,42,0.04)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '14px' }}>
                    <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: '#0f172a' }}>Hospital AI Token Allocations</h3>
                    <input
                        type="text"
                        placeholder="Search by hospital name, code or city..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        style={{ minWidth: '260px', padding: '8px 12px', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '13px' }}
                    />
                </div>

                {loading ? (
                    <div style={{ padding: '32px', textAlign: 'center', color: '#64748b' }}>Loading hospitals...</div>
                ) : filteredHospitals.length === 0 ? (
                    <div style={{ padding: '32px', textAlign: 'center', color: '#64748b' }}>No hospitals match your search.</div>
                ) : (
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                            <thead>
                                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                                    <th style={{ padding: '10px 12px' }}>Hospital</th>
                                    <th style={{ padding: '10px 12px' }}>Doctors</th>
                                    <th style={{ padding: '10px 12px' }}>Total Tokens</th>
                                    <th style={{ padding: '10px 12px' }}>Used Tokens</th>
                                    <th style={{ padding: '10px 12px' }}>Remaining Tokens</th>
                                    <th style={{ padding: '10px 12px' }}>Status</th>
                                    <th style={{ padding: '10px 12px', textAlign: 'right' }}>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filteredHospitals.map((h) => {
                                    const pct = h.total > 0 ? Math.min(100, Math.round((h.remaining / h.total) * 100)) : 0;
                                    return (
                                        <tr key={h.hospitalId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                            <td style={{ padding: '12px' }}>
                                                <div style={{ fontWeight: 700, color: '#0f172a' }}>{h.hospitalName}</div>
                                                <div style={{ fontSize: '11px', color: '#64748b' }}>
                                                    {h.hospitalCode || 'HSP'}{h.city ? ` • ${h.city}` : ''}
                                                </div>
                                            </td>
                                            <td style={{ padding: '12px', fontWeight: 600, color: '#334155' }}>
                                                {h.doctorCount || 0}
                                            </td>
                                            <td style={{ padding: '12px', fontWeight: 600, color: '#0f172a' }}>
                                                {formatNum(h.total)}
                                            </td>
                                            <td style={{ padding: '12px', color: '#c2410c', fontWeight: 600 }}>
                                                {formatNum(h.used)}
                                            </td>
                                            <td style={{ padding: '12px' }}>
                                                <div style={{ fontWeight: 700, color: h.remaining <= 0 ? '#dc2626' : '#047857' }}>
                                                    {formatNum(h.remaining)} ({pct}%)
                                                </div>
                                                <div style={{ width: '110px', height: '5px', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden', marginTop: '4px' }}>
                                                    <div style={{ width: `${pct}%`, height: '100%', background: h.remaining <= 0 ? '#dc2626' : '#10b981' }} />
                                                </div>
                                            </td>
                                            <td style={{ padding: '12px' }}>
                                                <span
                                                    style={{
                                                        display: 'inline-block',
                                                        padding: '3px 9px',
                                                        borderRadius: '999px',
                                                        fontSize: '11px',
                                                        fontWeight: 700,
                                                        background: !h.isActive ? '#fee2e2' : h.remaining <= 0 ? '#ffedd5' : '#dcfce7',
                                                        color: !h.isActive ? '#b91c1c' : h.remaining <= 0 ? '#c2410c' : '#15803d'
                                                    }}
                                                >
                                                    {!h.isActive ? 'Deactivated' : h.remaining <= 0 ? 'Exhausted' : 'Active'}
                                                </span>
                                            </td>
                                            <td style={{ padding: '12px', textAlign: 'right' }}>
                                                <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                                    <button
                                                        type="button"
                                                        onClick={() => { setTopupHospital(h); setTopupAmount('50000'); setTopupNote(''); }}
                                                        style={{ padding: '6px 10px', borderRadius: '6px', border: 'none', background: '#4f46e5', color: '#fff', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                                                    >
                                                        + Add Tokens
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleToggleActive(h)}
                                                        style={{
                                                            padding: '6px 10px',
                                                            borderRadius: '6px',
                                                            border: '1px solid #cbd5e1',
                                                            background: h.isActive ? '#fff1f2' : '#ecfdf5',
                                                            color: h.isActive ? '#be123c' : '#047857',
                                                            fontSize: '12px',
                                                            fontWeight: 600,
                                                            cursor: 'pointer'
                                                        }}
                                                    >
                                                        {h.isActive ? 'Deactivate' : 'Activate'}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleOpenUsage(h)}
                                                        style={{ padding: '6px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc', color: '#0f172a', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}
                                                    >
                                                        Doctor Usage
                                                    </button>
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {/* Add Tokens Modal */}
            {topupHospital && (
                <div className="modal-overlay" onClick={() => setTopupHospital(null)}>
                    <div className="modal-content" style={{ maxWidth: '460px' }} onClick={(e) => e.stopPropagation()}>
                        <h3 style={{ marginTop: 0 }}>Add AI Tokens — {topupHospital.hospitalName}</h3>
                        <p style={{ fontSize: '13px', color: '#64748b' }}>
                            Current Balance: <strong>{formatNum(topupHospital.remaining)}</strong> / {formatNum(topupHospital.total)} Tokens
                        </p>
                        <form onSubmit={handleAddTokens} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                {[50000, 100000, 250000].map((preset) => (
                                    <button
                                        key={preset}
                                        type="button"
                                        onClick={() => setTopupAmount(String(preset))}
                                        style={{
                                            padding: '6px 12px',
                                            borderRadius: '6px',
                                            border: Number(topupAmount) === preset ? '1.5px solid #4f46e5' : '1px solid #cbd5e1',
                                            background: Number(topupAmount) === preset ? '#eef2ff' : '#fff',
                                            color: '#1e1b4b',
                                            fontWeight: 600,
                                            fontSize: '12px',
                                            cursor: 'pointer'
                                        }}
                                    >
                                        +{formatNum(preset)} Tokens
                                    </button>
                                ))}
                            </div>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Custom Token Amount *</label>
                                <input
                                    type="number"
                                    min="1"
                                    step="1"
                                    value={topupAmount}
                                    onChange={(e) => setTopupAmount(e.target.value)}
                                    required
                                    style={{ width: '100%', padding: '9px', borderRadius: '8px', border: '1px solid #cbd5e1', boxSizing: 'border-box' }}
                                />
                            </div>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>Note (optional)</label>
                                <input
                                    type="text"
                                    value={topupNote}
                                    onChange={(e) => setTopupNote(e.target.value)}
                                    placeholder="e.g., Top-up approved by Platform Admin"
                                    style={{ width: '100%', padding: '9px', borderRadius: '8px', border: '1px solid #cbd5e1', boxSizing: 'border-box' }}
                                />
                            </div>
                            <div className="modal-buttons">
                                <button type="button" className="btn-cancel" onClick={() => setTopupHospital(null)}>Cancel</button>
                                <button type="submit" disabled={submittingTopup} style={{ padding: '9px 16px', borderRadius: '8px', border: 'none', background: '#4f46e5', color: '#fff', fontWeight: 600, cursor: 'pointer' }}>
                                    {submittingTopup ? 'Adding...' : 'Confirm Add Tokens'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Doctor-wise Usage Modal */}
            {usageModalHospital && (
                <div className="modal-overlay" onClick={() => setUsageModalHospital(null)}>
                    <div className="modal-content" style={{ maxWidth: '720px', maxHeight: '82vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                            <div>
                                <h3 style={{ margin: 0 }}>{usageModalHospital.hospitalName} — Doctor-wise AI Token Usage</h3>
                                <span style={{ fontSize: '12px', color: '#64748b' }}>
                                    Remaining: {formatNum(usageData?.tokens?.remaining ?? usageModalHospital.remaining)} / {formatNum(usageData?.tokens?.total ?? usageModalHospital.total)} Tokens
                                </span>
                            </div>
                            <button type="button" className="btn-cancel" onClick={() => setUsageModalHospital(null)}>Close</button>
                        </div>

                        {loadingUsage ? (
                            <p style={{ color: '#64748b' }}>Loading doctor usage breakdown...</p>
                        ) : !usageData?.doctors?.length ? (
                            <p style={{ color: '#64748b' }}>No doctors or usage records found for this hospital.</p>
                        ) : (
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', marginBottom: '16px' }}>
                                <thead>
                                    <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                                        <th style={{ padding: '8px 10px' }}>Doctor</th>
                                        <th style={{ padding: '8px 10px' }}>Tokens Used</th>
                                        <th style={{ padding: '8px 10px' }}>Requests</th>
                                        <th style={{ padding: '8px 10px' }}>Last Active</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {usageData.doctors.map((d, idx) => (
                                        <tr key={d.doctorId || idx} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                            <td style={{ padding: '8px 10px', fontWeight: 600 }}>{d.doctorName}</td>
                                            <td style={{ padding: '8px 10px', color: '#4f46e5', fontWeight: 700 }}>{formatNum(d.totalTokensUsed)}</td>
                                            <td style={{ padding: '8px 10px' }}>{d.requestCount}</td>
                                            <td style={{ padding: '8px 10px', color: '#64748b' }}>
                                                {d.lastUsedAt ? new Date(d.lastUsedAt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' }) : '—'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};

export default AiTokensManagementTab;
