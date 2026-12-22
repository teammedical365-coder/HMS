import React, { useState, useEffect, useCallback } from 'react';
import { vaccinationAPI } from '../../utils/api';
import toast from 'react-hot-toast';
import {
    FiShield, FiCheckCircle, FiClock, FiAlertCircle,
    FiPlus, FiCalendar, FiMail, FiX, FiArrowRight
} from 'react-icons/fi';
import './VaccinationTracker.css';

const formatVaxDate = (dateVal) => {
    if (!dateVal) return '—';
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const formatActorName = (actor, fallback = '') => {
    if (!actor) return fallback;
    if (typeof actor === 'string') return actor.trim() || fallback;
    return (typeof actor.name === 'string' ? actor.name.trim() : '') || fallback;
};

const toDateInputVal = (dateVal) => {
    if (!dateVal) return new Date().toISOString().split('T')[0];
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return new Date().toISOString().split('T')[0];
    return d.toISOString().split('T')[0];
};

const PatientVaccinationCard = ({
    patientId,
    patient = null,
    compact = false,
    onOpenFullTab = null,
    canEdit = true
}) => {
    const [loading, setLoading] = useState(true);
    const [records, setRecords] = useState([]);
    const [summary, setSummary] = useState({ total: 0, completed: 0, pending: 0, overdue: 0, nextDose: null });

    // Assign schedule / custom dose modal
    const [showAssignModal, setShowAssignModal] = useState(false);
    const [assignMode, setAssignMode] = useState('INDIA_UIP_POLIO');
    const [assignAnchorDate, setAssignAnchorDate] = useState(() => toDateInputVal(patient?.dob));
    const [assignParentEmail, setAssignParentEmail] = useState(() => patient?.email || '');
    const [customVaccineName, setCustomVaccineName] = useState('');
    const [customDoseNum, setCustomDoseNum] = useState(1);
    const [customDueDate, setCustomDueDate] = useState(() => new Date().toISOString().split('T')[0]);
    const [customNotes, setCustomNotes] = useState('');
    const [submittingAssign, setSubmittingAssign] = useState(false);

    // Complete dose modal
    const [completeModalDose, setCompleteModalDose] = useState(null);
    const [administeredDate, setAdministeredDate] = useState(() => new Date().toISOString().split('T')[0]);
    const [batchNumber, setBatchNumber] = useState('');
    const [doseNotes, setDoseNotes] = useState('');
    const [submittingComplete, setSubmittingComplete] = useState(false);

    const loadTimeline = useCallback(async () => {
        if (!patientId) return;
        try {
            const res = await vaccinationAPI.getPatientTimeline(patientId);
            if (res?.success) {
                setRecords(res.records || []);
                setSummary(res.summary || { total: 0, completed: 0, pending: 0, overdue: 0, nextDose: null });
            }
        } catch (err) {
            console.warn('Could not load patient vaccination timeline:', err?.message);
        } finally {
            setLoading(false);
        }
    }, [patientId]);

    useEffect(() => {
        let active = true;
        if (!patientId) return undefined;
        Promise.resolve().then(() => {
            if (active) loadTimeline();
        });
        return () => { active = false; };
    }, [patientId, loadTimeline]);

    const openAssignScheduleModal = () => {
        setAssignAnchorDate(toDateInputVal(patient?.dob));
        setAssignParentEmail(patient?.email || '');
        setShowAssignModal(true);
    };

    const handleAssignSubmit = async (e) => {
        e.preventDefault();
        setSubmittingAssign(true);
        try {
            const payload = assignMode === 'INDIA_UIP_POLIO'
                ? {
                    patientId,
                    startDate: assignAnchorDate,
                    scheduleType: 'INDIA_UIP_POLIO',
                    parentEmail: assignParentEmail
                }
                : {
                    patientId,
                    scheduleType: 'CUSTOM',
                    parentEmail: assignParentEmail,
                    vaccineName: customVaccineName,
                    doseNumber: Number(customDoseNum) || 1,
                    dueDate: customDueDate,
                    notes: customNotes
                };

            const res = await vaccinationAPI.assignSchedule(payload);
            if (res?.success) {
                toast.success(res.message || 'Vaccination schedule assigned.');
                setShowAssignModal(false);
                setCustomVaccineName('');
                setCustomNotes('');
                await loadTimeline();
            } else {
                toast.error(res?.message || 'Failed to assign schedule');
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Failed to assign vaccination schedule');
        } finally {
            setSubmittingAssign(false);
        }
    };

    const handleMarkGivenSubmit = async (e) => {
        e.preventDefault();
        if (!completeModalDose) return;
        setSubmittingComplete(true);
        try {
            const res = await vaccinationAPI.completeDose(completeModalDose._id, {
                administeredDate,
                batchNumber,
                notes: doseNotes,
                parentEmail: assignParentEmail || patient?.email || ''
            });
            if (res?.success) {
                const emailNote = res.emailStatus?.sent
                    ? ' Confirmation email sent to parent/patient.'
                    : '';
                toast.success(`${res.message || 'Dose marked completed.'}${emailNote}`);
                setCompleteModalDose(null);
                setBatchNumber('');
                setDoseNotes('');
                await loadTimeline();
            } else {
                toast.error(res?.message || 'Failed to mark dose given');
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Failed to complete dose');
        } finally {
            setSubmittingComplete(false);
        }
    };

    const nextDose = summary?.nextDose || records.find(r => r.status === 'pending') || null;
    const displayedRecords = compact ? records.slice(0, 5) : records;

    return (
        <div className="vax-profile-card">
            <div className="vax-profile-header">
                <h3 className="vax-profile-title">
                    <FiShield style={{ color: '#0ea5e9' }} />
                    <span>Child Immunization & Vaccination Card</span>
                </h3>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span className="vax-badge completed">
                        {summary.completed}/{summary.total} Done
                    </span>
                    {summary.overdue > 0 && (
                        <span className="vax-badge overdue">{summary.overdue} Overdue</span>
                    )}
                    {canEdit && (
                        <button
                            type="button"
                            className="vax-subtab-btn active"
                            style={{ padding: '5px 11px', fontSize: '12px' }}
                            onClick={openAssignScheduleModal}
                        >
                            <FiPlus size={13} /> Assign Polio / Add Vaccine
                        </button>
                    )}
                    {compact && onOpenFullTab && (
                        <button
                            type="button"
                            className="vax-subtab-btn"
                            style={{ padding: '5px 11px', fontSize: '12px' }}
                            onClick={onOpenFullTab}
                        >
                            Full Card <FiArrowRight size={12} />
                        </button>
                    )}
                </div>
            </div>

            {nextDose && (
                <div className="vax-next-callout">
                    <div>
                        <div style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', color: '#0369a1' }}>
                            Next Scheduled Dose
                        </div>
                        <div style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
                            {nextDose.vaccineName} (Dose #{nextDose.doseNumber}) — Due {formatVaxDate(nextDose.dueDate)}
                        </div>
                    </div>
                    {canEdit && (
                        <button
                            type="button"
                            className="vax-btn-give"
                            onClick={() => {
                                setAdministeredDate(new Date().toISOString().split('T')[0]);
                                setBatchNumber('');
                                setDoseNotes('');
                                setCompleteModalDose(nextDose);
                            }}
                        >
                            <FiCheckCircle size={13} /> Mark as Given
                        </button>
                    )}
                </div>
            )}

            {loading ? (
                <div style={{ padding: '16px', textAlign: 'center', fontSize: '13px', color: '#64748b' }}>
                    Loading vaccination timeline...
                </div>
            ) : records.length === 0 ? (
                <div style={{ padding: '16px', textAlign: 'center', background: '#f8fafc', borderRadius: '10px', border: '1px dashed #cbd5e1', fontSize: '13px', color: '#64748b' }}>
                    No vaccination schedule assigned yet.{canEdit ? ' Click "Assign Polio / Add Vaccine" above to start the India UIP Polio schedule.' : ''}
                </div>
            ) : (
                <div className="vax-timeline-list">
                    {displayedRecords.map((rec) => {
                        const rowStatus = rec.status === 'completed'
                            ? 'completed'
                            : (rec.isOverdue || rec.status === 'missed')
                                ? 'overdue'
                                : rec.isDueToday
                                    ? 'dueToday'
                                    : 'pending';

                        return (
                            <div key={rec._id} className={`vax-timeline-item ${rowStatus}`}>
                                <div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                        <strong style={{ fontSize: '13.5px', color: '#0f172a' }}>
                                            {rec.vaccineName}
                                        </strong>
                                        <span style={{ fontSize: '11.5px', color: '#64748b' }}>
                                            Dose #{rec.doseNumber}
                                        </span>
                                        <span className={`vax-badge ${rowStatus === 'pending' ? 'upcoming' : rowStatus}`}>
                                            {rowStatus === 'completed' ? <><FiCheckCircle size={11} /> Given</>
                                                : rowStatus === 'overdue' ? <><FiAlertCircle size={11} /> Overdue</>
                                                    : rowStatus === 'dueToday' ? <><FiClock size={11} /> Due Today</>
                                                        : <><FiCalendar size={11} /> Upcoming</>}
                                        </span>
                                    </div>
                                    <div style={{ fontSize: '12px', color: '#475569', marginTop: '3px' }}>
                                        {rec.status === 'completed'
                                            ? `Given on ${formatVaxDate(rec.administeredDate)}${rec.batchNumber ? ` • Batch: ${rec.batchNumber}` : ''}${formatActorName(rec.givenBy) ? ` • By ${formatActorName(rec.givenBy)}` : ''}`
                                            : `Due on ${formatVaxDate(rec.dueDate)}${formatActorName(rec.prescribedBy) ? ` • Prescribed by ${formatActorName(rec.prescribedBy)}` : ''}${rec.notes ? ` • ${rec.notes}` : ''}`}
                                    </div>
                                    {!compact && (rec.remindersSent?.confirmation || rec.remindersSent?.sevenDaysBefore || rec.remindersSent?.oneDayBefore || rec.remindersSent?.sameDay) && (
                                        <div className="vax-reminder-pills">
                                            {rec.remindersSent?.confirmation && <span className="vax-rem-pill"><FiMail size={9} /> Confirmation Sent</span>}
                                            {rec.remindersSent?.sevenDaysBefore && <span className="vax-rem-pill">7d Reminder Sent</span>}
                                            {rec.remindersSent?.oneDayBefore && <span className="vax-rem-pill">1d Reminder Sent</span>}
                                            {rec.remindersSent?.sameDay && <span className="vax-rem-pill">Same-Day Reminder Sent</span>}
                                        </div>
                                    )}
                                </div>
                                {canEdit && rec.status !== 'completed' && (
                                    <button
                                        type="button"
                                        className="vax-btn-give"
                                        onClick={() => {
                                            setAdministeredDate(new Date().toISOString().split('T')[0]);
                                            setBatchNumber('');
                                            setDoseNotes('');
                                            setCompleteModalDose(rec);
                                        }}
                                    >
                                        <FiCheckCircle size={13} /> Mark Given
                                    </button>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}

            {/* Assign Schedule / Custom Vaccine Modal */}
            {showAssignModal && (
                <div className="vax-modal-overlay" onClick={() => setShowAssignModal(false)}>
                    <div className="vax-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="vax-modal-header">
                            <h3>Assign Immunization Schedule</h3>
                            <button type="button" className="vax-modal-close" onClick={() => setShowAssignModal(false)}>
                                <FiX />
                            </button>
                        </div>
                        <form onSubmit={handleAssignSubmit}>
                            <div className="vax-modal-body">
                                <div className="vax-form-group">
                                    <label>Schedule Option</label>
                                    <select value={assignMode} onChange={(e) => setAssignMode(e.target.value)}>
                                        <option value="INDIA_UIP_POLIO">India UIP Polio Schedule (OPV-0, OPV-1, OPV-2, OPV-3, OPV Booster)</option>
                                        <option value="CUSTOM">Custom Vaccine / Individual Dose</option>
                                    </select>
                                </div>

                                <div className="vax-form-group">
                                    <label>Parent / Patient Reminder Email</label>
                                    <input
                                        type="email"
                                        placeholder="parent@example.com"
                                        value={assignParentEmail}
                                        onChange={(e) => setAssignParentEmail(e.target.value)}
                                    />
                                </div>

                                {assignMode === 'INDIA_UIP_POLIO' ? (
                                    <div className="vax-form-group">
                                        <label>Child DOB / Schedule Start Date *</label>
                                        <input
                                            type="date"
                                            required
                                            value={assignAnchorDate}
                                            onChange={(e) => setAssignAnchorDate(e.target.value)}
                                        />
                                        <span style={{ fontSize: '11.5px', color: '#64748b' }}>
                                            Generates OPV-0 (Birth), OPV-1 (6 wks), OPV-2 (10 wks), OPV-3 (14 wks), OPV Booster (16 mos).
                                        </span>
                                    </div>
                                ) : (
                                    <>
                                        <div className="vax-form-group">
                                            <label>Vaccine Name *</label>
                                            <input
                                                type="text"
                                                required
                                                placeholder="e.g. BCG, Pentavalent, MMR, IPV"
                                                value={customVaccineName}
                                                onChange={(e) => setCustomVaccineName(e.target.value)}
                                            />
                                        </div>
                                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                                            <div className="vax-form-group">
                                                <label>Dose Number *</label>
                                                <input
                                                    type="number"
                                                    min="1"
                                                    required
                                                    value={customDoseNum}
                                                    onChange={(e) => setCustomDoseNum(e.target.value)}
                                                />
                                            </div>
                                            <div className="vax-form-group">
                                                <label>Due Date *</label>
                                                <input
                                                    type="date"
                                                    required
                                                    value={customDueDate}
                                                    onChange={(e) => setCustomDueDate(e.target.value)}
                                                />
                                            </div>
                                        </div>
                                        <div className="vax-form-group">
                                            <label>Clinical Notes</label>
                                            <textarea
                                                rows={2}
                                                placeholder="Optional instructions..."
                                                value={customNotes}
                                                onChange={(e) => setCustomNotes(e.target.value)}
                                            />
                                        </div>
                                    </>
                                )}
                            </div>
                            <div className="vax-modal-footer">
                                <button type="button" className="vax-btn-cancel" onClick={() => setShowAssignModal(false)}>Cancel</button>
                                <button type="submit" className="vax-btn-submit" disabled={submittingAssign}>
                                    {submittingAssign ? 'Assigning...' : 'Save Schedule'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Mark Dose as Given Modal */}
            {completeModalDose && (
                <div className="vax-modal-overlay" onClick={() => setCompleteModalDose(null)}>
                    <div className="vax-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="vax-modal-header">
                            <h3>Mark Dose as Given — {completeModalDose.vaccineName}</h3>
                            <button type="button" className="vax-modal-close" onClick={() => setCompleteModalDose(null)}>
                                <FiX />
                            </button>
                        </div>
                        <form onSubmit={handleMarkGivenSubmit}>
                            <div className="vax-modal-body">
                                <div style={{ fontSize: '13px', color: '#475569', background: '#f8fafc', padding: '10px 12px', borderRadius: '8px' }}>
                                    <strong>Dose #{completeModalDose.doseNumber}</strong> • Originally due {formatVaxDate(completeModalDose.dueDate)}
                                </div>
                                <div className="vax-form-group">
                                    <label>Administered Date *</label>
                                    <input
                                        type="date"
                                        required
                                        value={administeredDate}
                                        onChange={(e) => setAdministeredDate(e.target.value)}
                                    />
                                </div>
                                <div className="vax-form-group">
                                    <label>Vaccine Batch / Lot Number</label>
                                    <input
                                        type="text"
                                        placeholder="e.g. OPV-2026-B42"
                                        value={batchNumber}
                                        onChange={(e) => setBatchNumber(e.target.value)}
                                    />
                                </div>
                                <div className="vax-form-group">
                                    <label>Notes / Observations</label>
                                    <textarea
                                        rows={2}
                                        placeholder="Optional site/tolerance notes..."
                                        value={doseNotes}
                                        onChange={(e) => setDoseNotes(e.target.value)}
                                    />
                                </div>
                            </div>
                            <div className="vax-modal-footer">
                                <button type="button" className="vax-btn-cancel" onClick={() => setCompleteModalDose(null)}>Cancel</button>
                                <button type="submit" className="vax-btn-submit" style={{ background: '#10b981' }} disabled={submittingComplete}>
                                    {submittingComplete ? 'Saving & Emailing...' : 'Confirm Given & Send Email'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
};

export default PatientVaccinationCard;
