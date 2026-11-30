import React from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { FiCalendar, FiPlus, FiX, FiDollarSign } from 'react-icons/fi';
import IPDWristbandModal from '../../components/ipd/IPDWristbandModal';

export const ANESTHESIA_TYPES = [
    'General Anesthesia (GA)',
    'Spinal Anesthesia',
    'Epidural Anesthesia',
    'Local Anesthesia',
    'Regional Anesthesia',
    'Sedation',
    'Other'
];

export const ASA_CLASSIFICATIONS = ['ASA I', 'ASA II', 'ASA III', 'ASA IV', 'ASA V', 'ASA VI'];

export const getStatusStyle = (status) => {
    switch (status) {
        case 'PLANNED':
            return { label: 'PLANNED', bg: '#fef3c7', color: '#b45309', border: '#fde68a', stepIndex: -1 };
        case 'SCHEDULED':
            return { label: 'SCHEDULED', bg: '#e0e7ff', color: '#3730a3', border: '#c7d2fe', stepIndex: 0 };
        case 'ADMITTED':
            return { label: 'ADMITTED', bg: '#eff6ff', color: '#1d4ed8', border: '#bfdbfe', stepIndex: 1 };
        case 'PRE_OP':
            return { label: 'PRE-OP', bg: '#fef3c7', color: '#b45309', border: '#fde68a', stepIndex: 2 };
        case 'READY_FOR_OT':
            return { label: 'READY FOR OT', bg: '#f3e8ff', color: '#6b21a8', border: '#e9d5ff', stepIndex: 3 };
        case 'IN_OT':
            return { label: '🔴 IN OT', bg: '#fee2e2', color: '#b91c1c', border: '#fca5a5', stepIndex: 4, isPulse: true };
        case 'SURGERY_COMPLETED':
            return { label: 'SURGERY DONE', bg: '#ccfbf1', color: '#0f766e', border: '#99f6e4', stepIndex: 5 };
        case 'POST_OP':
            return { label: 'POST-OP', bg: '#ecfeff', color: '#0e7490', border: '#a5f3fc', stepIndex: 6 };
        case 'COMPLETED':
            return { label: '✓ COMPLETED', bg: '#dcfce7', color: '#15803d', border: '#bbf7d0', stepIndex: 6 };
        case 'CANCELLED':
            return { label: 'CANCELLED', bg: '#f1f5f9', color: '#64748b', border: '#cbd5e1', stepIndex: -1 };
        default:
            return { label: status, bg: '#f1f5f9', color: '#475569', border: '#e2e8f0', stepIndex: 0 };
    }
};

export const getElapsedTime = (startTime) => {
    if (!startTime) return null;
    const start = new Date(startTime);
    const now = new Date();
    const diffMs = now - start;
    if (diffMs < 0) return '0m';
    const mins = Math.floor(diffMs / 60000);
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hrs > 0) return `${hrs}h ${remMins}m`;
    return `${mins}m`;
};

export const checkIfDelayed = (surgery) => {
    if (!surgery || !surgery.startTime || surgery.status !== 'SCHEDULED') return false;
    const today = new Date().toISOString().split('T')[0];
    const surgeryDate = surgery.surgeryDate ? new Date(surgery.surgeryDate).toISOString().split('T')[0] : today;
    if (surgeryDate !== today) return false;

    const now = new Date();
    const currentTimeVal = now.getHours() * 60 + now.getMinutes();

    const match = String(surgery.startTime).match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
    if (!match) return false;
    let h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const mer = match[3];
    if (mer) {
        if (mer.toUpperCase() === 'PM' && h < 12) h += 12;
        if (mer.toUpperCase() === 'AM' && h === 12) h = 0;
    }
    return currentTimeVal > (h * 60 + m);
};

// ==========================================
// 1. SURGERY VIEW DETAILS MODAL
// ==========================================
export const SurgeryDetailsModal = ({ open, surgery, onClose, onOpenScheduleModal }) => {
    if (!open || !surgery) return null;
    const s = surgery;
    const statusInfo = getStatusStyle(s.status);
    const sElapsed = s.status === 'IN_OT' ? getElapsedTime(s.actualStartTime) : null;
    const surgeonName = (s.surgeonId?.name || 'Surgeon').replace(/^Dr\.?\s*/i, '');
    const consultingDoctorName = s.doctorId?.name ? (s.doctorId?.name).replace(/^Dr\.?\s*/i, '') : null;
    const referringDoctorName = s.referringDoctorId?.name ? (s.referringDoctorId?.name).replace(/^Dr\.?\s*/i, '') : null;
    const assistants = s.assistantSurgeonIds || [];
    const cost = Number(s.surgeryCost) || 0;
    const paid = Number(s.paidAmount) || 0;
    const remaining = Math.max(0, cost - paid);

    const an = s.anesthesia || {};
    const anesthesiologistDisplay = (an.anesthesiologist?.name || an.anesthesiologistName || '').replace(/^Dr\.?\s*/i, '');
    const preAss = an.preAnesthesiaAssessment || {};
    const assessedByDisplay = (preAss.assessedByUser?.name || preAss.assessedByName || '').replace(/^Dr\.?\s*/i, '');
    const canEditSchedule = ['SCHEDULED', 'ADMITTED', 'PRE_OP', 'READY_FOR_OT'].includes(s.status);

    return (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.6)', backdropFilter: 'blur(3px)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
            <div style={{ background: '#fff', width: '100%', maxWidth: '640px', borderRadius: '14px', overflow: 'hidden', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)', maxHeight: '90vh', overflowY: 'auto' }}>
                <div style={{ padding: '18px 24px', borderBottom: '1px solid #e2e8f0', background: '#f8fafc', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <h3 style={{ margin: 0, color: '#0f172a', fontSize: '1.2rem', fontWeight: 800 }}>📋 Surgery Details</h3>
                            {s.planId && (
                                <span style={{ fontSize: '0.75rem', fontWeight: 800, background: '#e0e7ff', color: '#3730a3', padding: '2px 8px', borderRadius: '4px' }}>
                                    {s.planId}
                                </span>
                            )}
                        </div>
                        <span style={{ fontSize: '0.82rem', color: '#64748b' }}>
                            {s.surgeryDate
                                ? `Scheduled for ${new Date(s.surgeryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`
                                : `Planned Preferred Date: ${new Date(s.preferredDate || s.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`}
                        </span>
                    </div>
                    <button onClick={onClose} style={{ background: '#f1f5f9', border: 'none', width: '32px', height: '32px', borderRadius: '50%', fontSize: '16px', cursor: 'pointer', color: '#64748b' }}>×</button>
                </div>

                <div style={{ padding: '24px' }}>
                    <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', padding: '14px 16px', borderRadius: '10px', marginBottom: '20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                            <div style={{ fontSize: '0.78rem', color: '#166534', fontWeight: 700, textTransform: 'uppercase' }}>Procedure</div>
                            <div style={{ fontSize: '1.1rem', fontWeight: 800, color: '#14532d' }}>{s.surgery}</div>
                        </div>
                        <span style={{ padding: '5px 12px', borderRadius: '16px', fontSize: '0.8rem', fontWeight: 800, background: statusInfo.bg, color: statusInfo.color, border: `1px solid ${statusInfo.border}` }}>
                            {statusInfo.label}
                        </span>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '18px', fontSize: '0.88rem' }}>
                        <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                            <div style={{ color: '#64748b', fontSize: '0.75rem', fontWeight: 600, marginBottom: '2px' }}>PATIENT</div>
                            <div style={{ fontWeight: 700, color: '#0f172a' }}>{s.patientId?.name || 'Patient'}</div>
                            <div style={{ color: '#475569', fontSize: '0.8rem' }}>MRN: {s.patientId?.mrn || s.patientId?.patientId || '-'}</div>
                            {s.patientId?.phone && <div style={{ color: '#64748b', fontSize: '0.8rem' }}>📞 {s.patientId.phone}</div>}
                        </div>

                        <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                            <div style={{ color: '#64748b', fontSize: '0.75rem', fontWeight: 600, marginBottom: '2px' }}>OPERATING SURGEON (PRIMARY)</div>
                            <div style={{ fontWeight: 700, color: '#0f172a' }}>Dr. {surgeonName}</div>
                            {(referringDoctorName || consultingDoctorName) && (referringDoctorName !== surgeonName && consultingDoctorName !== surgeonName) && (
                                <div style={{ color: '#64748b', fontSize: '0.78rem', marginTop: '2px' }}>
                                    Ref: Dr. {referringDoctorName || consultingDoctorName}
                                </div>
                            )}
                            {s.surgeonId?.specialization && <div style={{ color: '#64748b', fontSize: '0.8rem' }}>Spec: {s.surgeonId.specialization}</div>}
                        </div>

                        <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0', gridColumn: 'span 2' }}>
                            <div style={{ color: '#64748b', fontSize: '0.75rem', fontWeight: 600, marginBottom: '4px' }}>SURGICAL ASSISTANTS</div>
                            {assistants.length > 0 ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                    {assistants.map((ast, idx) => {
                                        const astName = typeof ast === 'object' && ast.name ? ast.name.replace(/^Dr\.?\s*/i, '') : 'Doctor';
                                        const spec = typeof ast === 'object' && ast.specialization ? ` (${ast.specialization})` : '';
                                        return (
                                            <div key={idx} style={{ color: '#0f172a', fontWeight: 600, fontSize: '0.85rem' }}>
                                                • Dr. {astName}{spec}
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <div style={{ color: '#64748b', fontStyle: 'italic', fontSize: '0.85rem' }}>None assigned</div>
                            )}
                        </div>

                        <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                            <div style={{ color: '#64748b', fontSize: '0.75rem', fontWeight: 600, marginBottom: '2px' }}>OT ROOM & TIMING</div>
                            {s.otRoomId?.name ? (
                                <>
                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>
                                        🚪 {s.otRoomId.name} {s.otRoomId.roomNumber ? `(${s.otRoomId.roomNumber})` : ''}
                                    </div>
                                    <div style={{ color: '#334155', fontWeight: 600, fontSize: '0.82rem', marginTop: '2px' }}>
                                        ⏰ {s.startTime || '--:--'} {s.endTime ? `- ${s.endTime}` : ''}
                                        {s.estimatedDurationMinutes ? ` (${s.estimatedDurationMinutes} mins)` : ''}
                                    </div>
                                </>
                            ) : (
                                <span style={{ color: '#b45309', fontWeight: 700, fontSize: '0.85rem' }}>⏳ OT scheduling pending</span>
                            )}
                        </div>

                        <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                            <div style={{ color: '#64748b', fontSize: '0.75rem', fontWeight: 600, marginBottom: '2px' }}>CLINICAL CONTEXT</div>
                            <div style={{ color: '#0f172a' }}><strong>Diagnosis:</strong> {s.diagnosis || 'N/A'}</div>
                            <div style={{ color: '#475569', fontSize: '0.8rem', marginTop: '2px' }}>
                                <strong>Priority:</strong> {s.priority || 'Normal'} | <strong>Admission Req:</strong> {s.admissionRequired ? 'Yes' : 'No'}
                            </div>
                        </div>
                    </div>

                    {/* Anesthesia Details Summary */}
                    {(an.anesthesiaType || anesthesiologistDisplay || an.asaClassification || preAss.notes || an.anesthesiaNotes || an.specialInstructions) && (
                        <div style={{ background: '#f5f3ff', border: '1px solid #ddd6fe', padding: '14px 16px', borderRadius: '10px', marginBottom: '18px', fontSize: '0.86rem' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                                <div style={{ fontSize: '0.8rem', fontWeight: 800, color: '#5b21b6', textTransform: 'uppercase' }}>
                                    💉 Anesthesia & Pre-Anesthesia Assessment
                                </div>
                                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                    {an.asaClassification && (
                                        <span style={{ padding: '2px 8px', borderRadius: '10px', fontSize: '0.74rem', fontWeight: 800, background: '#ede9fe', color: '#4c1d95', border: '1px solid #c4b5fd' }}>
                                            {an.asaClassification}
                                        </span>
                                    )}
                                    <span style={{
                                        padding: '2px 8px',
                                        borderRadius: '10px',
                                        fontSize: '0.74rem',
                                        fontWeight: 800,
                                        background: preAss.status === 'Completed' ? '#dcfce7' : '#fef3c7',
                                        color: preAss.status === 'Completed' ? '#15803d' : '#b45309',
                                        border: `1px solid ${preAss.status === 'Completed' ? '#86efac' : '#fde68a'}`
                                    }}>
                                        Pre-Anesthesia: {preAss.status || 'Pending'}
                                    </span>
                                </div>
                            </div>

                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', color: '#1e293b' }}>
                                <div>
                                    <span style={{ color: '#64748b', fontSize: '0.75rem', display: 'block' }}>ANESTHESIA TYPE</span>
                                    <strong>{an.anesthesiaType || 'Not specified'}</strong>
                                </div>
                                <div>
                                    <span style={{ color: '#64748b', fontSize: '0.75rem', display: 'block' }}>ANESTHESIOLOGIST</span>
                                    <strong>{anesthesiologistDisplay ? `Dr. ${anesthesiologistDisplay}` : 'Not assigned'}</strong>
                                </div>
                            </div>

                            {(preAss.assessedAt || assessedByDisplay || preAss.notes) && (
                                <div style={{ marginTop: '10px', paddingTop: '8px', borderTop: '1px dashed #ddd6fe', fontSize: '0.82rem', color: '#334155' }}>
                                    <div>
                                        <strong>Pre-Anesthesia Assessment:</strong>{' '}
                                        {assessedByDisplay ? `by Dr. ${assessedByDisplay} ` : ''}
                                        {preAss.assessedAt ? `on ${new Date(preAss.assessedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}
                                    </div>
                                    {preAss.notes && <div style={{ marginTop: '3px', color: '#475569' }}>{preAss.notes}</div>}
                                </div>
                            )}

                            {an.anesthesiaNotes && (
                                <div style={{ marginTop: '8px', fontSize: '0.82rem', color: '#334155' }}>
                                    <strong>Anesthesia Notes:</strong> {an.anesthesiaNotes}
                                </div>
                            )}
                            {an.specialInstructions && (
                                <div style={{ marginTop: '6px', fontSize: '0.82rem', color: '#334155' }}>
                                    <strong>Special Instructions:</strong> {an.specialInstructions}
                                </div>
                            )}
                        </div>
                    )}

                    {cost > 0 && (
                        <div style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', padding: '14px 16px', borderRadius: '10px', marginBottom: '18px' }}>
                            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569', textTransform: 'uppercase', marginBottom: '6px' }}>
                                💳 Financial & Billing Status (Collected by Reception)
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                                <div style={{ fontSize: '0.9rem', color: '#1e293b' }}>
                                    Total Surgery Fee: <strong>₹{cost.toLocaleString('en-IN')}</strong> | Paid: <strong style={{ color: '#16a34a' }}>₹{paid.toLocaleString('en-IN')}</strong> | Remaining: <strong style={{ color: remaining > 0 ? '#dc2626' : '#16a34a' }}>₹{remaining.toLocaleString('en-IN')}</strong>
                                </div>
                                <span style={{
                                    padding: '4px 10px',
                                    borderRadius: '12px',
                                    fontSize: '0.75rem',
                                    fontWeight: 800,
                                    background: s.paymentStatus === 'PAID' ? '#dcfce7' : (s.paymentStatus === 'PARTIALLY PAID' ? '#fef3c7' : '#fee2e2'),
                                    color: s.paymentStatus === 'PAID' ? '#15803d' : (s.paymentStatus === 'PARTIALLY PAID' ? '#b45309' : '#b91c1c'),
                                    border: `1px solid ${s.paymentStatus === 'PAID' ? '#86efac' : (s.paymentStatus === 'PARTIALLY PAID' ? '#fde68a' : '#fca5a5')}`
                                }}>
                                    {s.paymentStatus || 'UNPAID'}
                                </span>
                            </div>
                        </div>
                    )}

                    {(s.actualStartTime || s.actualEndTime) && (
                        <div style={{ background: '#fdf2f8', border: '1px solid #fbcfe8', padding: '12px 14px', borderRadius: '8px', marginBottom: '16px', fontSize: '0.85rem' }}>
                            <div style={{ fontWeight: 700, color: '#9d174d', marginBottom: '4px' }}>⏱️ Real-time Surgery Timestamps:</div>
                            {s.actualStartTime && <div>• Started at: <strong>{new Date(s.actualStartTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong> {sElapsed ? `(${sElapsed} elapsed)` : ''}</div>}
                            {s.actualEndTime && <div>• Completed at: <strong>{new Date(s.actualEndTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong></div>}
                        </div>
                    )}

                    {s.notes && (
                        <div style={{ marginBottom: '20px' }}>
                            <div style={{ color: '#475569', fontSize: '0.82rem', fontWeight: 600, marginBottom: '4px' }}>Clinical / OT Notes:</div>
                            <div style={{ padding: '10px 12px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0', fontSize: '0.85rem', color: '#334155' }}>
                                {s.notes}
                            </div>
                        </div>
                    )}

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '12px', borderTop: '1px solid #f1f5f9' }}>
                        <button onClick={onClose} style={{ padding: '9px 18px', background: '#f1f5f9', border: '1px solid #cbd5e1', borderRadius: '8px', cursor: 'pointer', fontWeight: 600, color: '#475569' }}>
                            Close
                        </button>
                        {(s.status === 'PLANNED' || canEditSchedule) && onOpenScheduleModal && (
                            <button
                                onClick={() => {
                                    onClose();
                                    onOpenScheduleModal(s);
                                }}
                                style={{ padding: '9px 18px', background: '#7c3aed', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                            >
                                {s.status === 'PLANNED' ? '📅 Schedule Surgery Now' : '✏️ Edit Schedule & Anesthesia'}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

// ==========================================
// 2. SCHEDULE SURGERY MODAL (WITH LIVE OT ROOM AVAILABILITY + ANESTHESIA SECTION)
// ==========================================
const to24HourMinutes = (t) => {
    if (!t) return null;
    const m = String(t).match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
};

const minutesToHHMM = (mins) => {
    const clamped = Math.min(23 * 60 + 59, Math.max(0, mins));
    const h = String(Math.floor(clamped / 60)).padStart(2, '0');
    const m = String(clamped % 60).padStart(2, '0');
    return `${h}:${m}`;
};

const formatDateTimeLocal = (dt) => {
    if (!dt) return '';
    const d = new Date(dt);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// Doctor records from /api/doctor have userId populated as an object -> always resolve to a string User ID
export const getDoctorUserId = (doc) => String(doc?.userId?._id || doc?.userId || doc?._id || '');

// Wrapper keeps hooks order stable (early return lives outside the hook-using component)
export const ScheduleSurgeryModal = (props) => {
    if (!props.open || !props.activePlan) return null;
    return <ScheduleSurgeryModalInner key={props.activePlan._id} {...props} />;
};

const ScheduleSurgeryModalInner = ({
    open,
    activePlan,
    onClose,
    doctorsList = [],
    otRoomsList = [],
    onSuccess
}) => {
    const isEditingScheduled = activePlan.status && activePlan.status !== 'PLANNED';

    const initialSurgeonId = activePlan.surgeonId
        ? (typeof activePlan.surgeonId === 'object' ? (activePlan.surgeonId._id || '') : activePlan.surgeonId)
        : (activePlan.doctorId ? (typeof activePlan.doctorId === 'object' ? (activePlan.doctorId._id || '') : activePlan.doctorId) : '');

    const initialAssistants = Array.isArray(activePlan.assistantSurgeonIds)
        ? activePlan.assistantSurgeonIds.map(as => typeof as === 'object' ? as._id : as).filter(Boolean)
        : [];

    const existingAn = activePlan.anesthesia || {};
    const existingPre = existingAn.preAnesthesiaAssessment || {};

    const initialDateObj = activePlan.surgeryDate || activePlan.preferredDate;
    const initialDateStr = initialDateObj
        ? new Date(initialDateObj).toISOString().split('T')[0]
        : new Date().toISOString().split('T')[0];

    const initStart = activePlan.startTime && /^\d{2}:\d{2}$/.test(activePlan.startTime) ? activePlan.startTime : '10:00';
    const initEnd = activePlan.endTime && /^\d{2}:\d{2}$/.test(activePlan.endTime) ? activePlan.endTime : '12:00';
    const initDur = activePlan.estimatedDurationMinutes || Math.max(30, (to24HourMinutes(initEnd) || 720) - (to24HourMinutes(initStart) || 600));

    const [selectedAssistantToAdd, setSelectedAssistantToAdd] = React.useState('');
    const [scheduling, setScheduling] = React.useState(false);
    const [scheduleError, setScheduleError] = React.useState('');
    const [slotRooms, setSlotRooms] = React.useState(otRoomsList);
    const [checkingRooms, setCheckingRooms] = React.useState(false);
    const [anesthesiologistsList, setAnesthesiologistsList] = React.useState([]);
    const [freshDoctorsList, setFreshDoctorsList] = React.useState([]);

    const resolvedDoctorsList = React.useMemo(() => {
        const byId = new Map();
        [...doctorsList, ...freshDoctorsList].forEach(d => {
            const id = getDoctorUserId(d);
            if (id) byId.set(id, d);
        });
        return Array.from(byId.values());
    }, [doctorsList, freshDoctorsList]);

    const mergedAnesthesiologists = React.useMemo(() => {
        const anesthRx = /anesth|anaesth/i;
        const byId = new Map();
        const addEntry = (entry) => {
            const id = String(entry?._id || '');
            if (!id) return;
            if (!byId.has(id)) byId.set(id, entry);
        };

        (anesthesiologistsList || []).forEach(a => addEntry({
            _id: String(a._id),
            name: a.name || 'Anesthesiologist',
            specialization: a.specialization || 'Anesthesiology'
        }));

        (resolvedDoctorsList || []).forEach(doc => {
            const spec = String(doc.specialty || doc.specialization || '');
            const depts = Array.isArray(doc.departments) ? doc.departments.join(' ') : String(doc.departments || '');
            const roleStr = typeof doc.userId?.role === 'string' ? doc.userId.role : '';
            if (anesthRx.test(spec) || anesthRx.test(depts) || anesthRx.test(roleStr)) {
                const dId = getDoctorUserId(doc);
                const dName = doc.name || doc.userId?.name || `${doc.firstName || ''} ${doc.lastName || ''}`.trim() || 'Anesthesiologist';
                addEntry({
                    _id: dId,
                    name: dName,
                    specialization: doc.specialty || doc.specialization || (Array.isArray(doc.departments) && doc.departments[0]) || 'Anesthesiology'
                });
            }
        });

        return Array.from(byId.values()).sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    }, [anesthesiologistsList, resolvedDoctorsList]);

    const [form, setForm] = React.useState({
        otRoomId: activePlan.otRoomId ? (typeof activePlan.otRoomId === 'object' ? activePlan.otRoomId._id : activePlan.otRoomId) : '',
        surgeryDate: initialDateStr,
        startTime: initStart,
        endTime: initEnd,
        estimatedDurationMinutes: initDur,
        surgeonId: initialSurgeonId,
        assistantSurgeonIds: initialAssistants,
        surgeryCost: activePlan.surgeryCost || 0,
        priority: activePlan.priority || 'Normal',
        notes: activePlan.notes || '',
        anesthesia: {
            anesthesiaType: existingAn.anesthesiaType || '',
            anesthesiologistId: existingAn.anesthesiologistId
                ? (typeof existingAn.anesthesiologistId === 'object' ? existingAn.anesthesiologistId._id : existingAn.anesthesiologistId)
                : '',
            anesthesiaNotes: existingAn.anesthesiaNotes || '',
            asaClassification: existingAn.asaClassification || '',
            specialInstructions: existingAn.specialInstructions || '',
            preAnesthesiaAssessment: {
                status: existingPre.status === 'Completed' ? 'Completed' : 'Pending',
                notes: existingPre.notes || '',
                assessedAt: formatDateTimeLocal(existingPre.assessedAt),
                assessedBy: existingPre.assessedBy
                    ? (typeof existingPre.assessedBy === 'object' ? existingPre.assessedBy._id : existingPre.assessedBy)
                    : ''
            }
        }
    });

    React.useEffect(() => {
        let mounted = true;
        import('../../utils/api').then(({ otAPI, doctorAPI }) => {
            otAPI.getAnesthesiologists()
                .then(res => {
                    if (mounted && res?.success) {
                        setAnesthesiologistsList(res.anesthesiologists || []);
                    }
                })
                .catch(err => console.warn('getAnesthesiologists fallback to doctorsList:', err?.message));

            doctorAPI.getDoctors()
                .then(res => {
                    if (mounted && Array.isArray(res?.doctors)) {
                        setFreshDoctorsList(res.doctors);
                    }
                })
                .catch(() => {});
        });
        return () => { mounted = false; };
    }, []);

    React.useEffect(() => {
        let cancelled = false;
        const loadSlotRooms = async () => {
            if (!form.surgeryDate) return;
            setCheckingRooms(true);
            try {
                const { otAPI } = await import('../../utils/api');
                const res = await otAPI.getRooms({
                    date: form.surgeryDate,
                    startTime: form.startTime,
                    endTime: form.endTime,
                    durationMinutes: form.estimatedDurationMinutes,
                    excludePlanId: activePlan._id
                });
                if (!cancelled && res?.success) {
                    const fetched = res.rooms || [];
                    setSlotRooms(fetched);
                    if (form.otRoomId) {
                        const chosen = fetched.find(r => String(r._id) === String(form.otRoomId));
                        if (chosen && chosen.slotAvailable === false) {
                            setForm(prev => ({ ...prev, otRoomId: '' }));
                            setScheduleError(`${chosen.name} is unavailable for ${form.startTime}–${form.endTime} (${chosen.slotStatus}). Please select an available OT Room.`);
                        }
                    }
                }
            } catch (err) {
                console.error('Error checking OT room availability:', err);
            } finally {
                if (!cancelled) setCheckingRooms(false);
            }
        };
        loadSlotRooms();
        return () => { cancelled = true; };
    }, [form.surgeryDate, form.startTime, form.endTime, activePlan._id]);

    const handleStartTimeChange = (newStart) => {
        const startM = to24HourMinutes(newStart);
        const dur = Number(form.estimatedDurationMinutes) || 120;
        const computedEnd = startM !== null ? minutesToHHMM(startM + dur) : form.endTime;
        setForm(prev => ({ ...prev, startTime: newStart, endTime: computedEnd }));
    };

    const handleDurationChange = (newDurRaw) => {
        const dur = Math.max(15, parseInt(newDurRaw, 10) || 0);
        const startM = to24HourMinutes(form.startTime);
        const computedEnd = startM !== null && dur >= 15 ? minutesToHHMM(startM + dur) : form.endTime;
        setForm(prev => ({ ...prev, estimatedDurationMinutes: newDurRaw, endTime: computedEnd }));
    };

    const handleEndTimeChange = (newEnd) => {
        const sM = to24HourMinutes(form.startTime);
        const eM = to24HourMinutes(newEnd);
        const newDur = (sM !== null && eM !== null && eM > sM) ? (eM - sM) : form.estimatedDurationMinutes;
        setForm(prev => ({ ...prev, endTime: newEnd, estimatedDurationMinutes: newDur }));
    };

    const handleAddAssistant = () => {
        if (!selectedAssistantToAdd) return;
        if (String(selectedAssistantToAdd) === String(form.surgeonId)) {
            setScheduleError('The Operating Surgeon cannot also be added as an Assistant.');
            return;
        }
        if (form.assistantSurgeonIds.includes(selectedAssistantToAdd)) {
            setScheduleError('This assistant doctor is already added.');
            return;
        }
        setScheduleError('');
        setForm(prev => ({
            ...prev,
            assistantSurgeonIds: [...prev.assistantSurgeonIds, selectedAssistantToAdd]
        }));
        setSelectedAssistantToAdd('');
    };

    const handleRemoveAssistant = (docId) => {
        setForm(prev => ({
            ...prev,
            assistantSurgeonIds: prev.assistantSurgeonIds.filter(id => id !== docId)
        }));
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!form.otRoomId || !form.surgeryDate || !form.startTime || !form.endTime || !form.surgeonId) {
            setScheduleError('Please fill all required fields (OT Room, Date, Start/End Time, Operating Surgeon)');
            return;
        }
        if (!form.anesthesia.anesthesiaType) {
            setScheduleError('Please select the required Anesthesia Type in Anesthesia Details');
            return;
        }
        const sM = to24HourMinutes(form.startTime);
        const eM = to24HourMinutes(form.endTime);
        if (sM === null || eM === null || sM >= eM) {
            setScheduleError('End time must be after start time');
            return;
        }
        const selectedRoomObj = slotRooms.find(r => String(r._id) === String(form.otRoomId));
        if (selectedRoomObj && selectedRoomObj.slotAvailable === false) {
            setScheduleError(`Selected OT Room (${selectedRoomObj.name}) is not available during this time slot.`);
            return;
        }

        setScheduling(true);
        setScheduleError('');
        try {
            const { otAPI } = await import('../../utils/api');
            const selectedAnesDoc = mergedAnesthesiologists.find(a => String(a._id) === String(form.anesthesia.anesthesiologistId));
            const selectedAssessedDoc = mergedAnesthesiologists.find(a => String(a._id) === String(form.anesthesia.preAnesthesiaAssessment.assessedBy));

            const payload = {
                ...form,
                estimatedDurationMinutes: Number(form.estimatedDurationMinutes) || (eM - sM),
                anesthesia: {
                    ...form.anesthesia,
                    anesthesiologistName: selectedAnesDoc?.name || existingAn.anesthesiologistName || '',
                    preAnesthesiaAssessment: {
                        ...form.anesthesia.preAnesthesiaAssessment,
                        assessedAt: form.anesthesia.preAnesthesiaAssessment.assessedAt || null,
                        assessedByName: selectedAssessedDoc?.name || existingPre.assessedByName || ''
                    }
                }
            };

            const res = isEditingScheduled
                ? await otAPI.updateScheduledSurgery(activePlan._id, payload)
                : await otAPI.scheduleSurgery(activePlan._id, payload);

            if (res.success) {
                toast.success(isEditingScheduled ? 'Surgery schedule & anesthesia updated' : 'Surgery scheduled successfully');
                onClose();
                if (onSuccess) onSuccess();
            }
        } catch (err) {
            console.error('Scheduling error:', err);
            setScheduleError(err.response?.data?.message || 'Failed to schedule surgery');
        } finally {
            setScheduling(false);
        }
    };

    const activeConfiguredRooms = slotRooms.filter(r => r.isActive !== false);
    const availableSlotRoomsCount = activeConfiguredRooms.filter(r => r.slotAvailable !== false).length;

    return (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.7)', backdropFilter: 'blur(3px)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
            <div style={{ background: '#fff', width: '100%', maxWidth: '660px', borderRadius: '14px', overflow: 'hidden', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)', maxHeight: '92vh', overflowY: 'auto' }}>
                <div style={{ padding: '18px 24px', borderBottom: '1px solid #e2e8f0', background: '#f8fafc', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                        <h3 style={{ margin: 0, color: '#0f172a', fontSize: '1.2rem', fontWeight: 800 }}>
                            {isEditingScheduled ? '✏️ Edit OT Surgery Schedule & Anesthesia' : '📅 Schedule OT Surgery'}
                        </h3>
                        <span style={{ fontSize: '0.82rem', color: '#64748b' }}>
                            Plan: {activePlan.planId || activePlan._id}
                        </span>
                    </div>
                    <button onClick={onClose} style={{ background: '#f1f5f9', border: 'none', width: '32px', height: '32px', borderRadius: '50%', fontSize: '16px', cursor: 'pointer', color: '#64748b' }}>×</button>
                </div>

                <form onSubmit={handleSubmit} style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    {scheduleError && (
                        <div style={{ padding: '10px 14px', background: '#fee2e2', border: '1px solid #fca5a5', borderRadius: '8px', color: '#b91c1c', fontSize: '0.85rem', fontWeight: 600 }}>
                            ⚠️ {scheduleError}
                        </div>
                    )}

                    <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '10px', padding: '14px 16px' }}>
                        <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#1d4ed8', textTransform: 'uppercase', marginBottom: '2px' }}>
                            PROCEDURE & PATIENT (AUTO-CARRIED)
                        </div>
                        <div style={{ fontSize: '1.05rem', fontWeight: 800, color: '#1e3a8a' }}>
                            {activePlan.surgery}
                        </div>
                        <div style={{ fontSize: '0.85rem', color: '#334155', marginTop: '3px' }}>
                            👤 <strong>{activePlan.patientId?.name || 'Patient'}</strong> [MRN: {activePlan.patientId?.mrn || activePlan.patientId?.patientId || '-'}]
                        </div>
                        {activePlan.diagnosis && (
                            <div style={{ fontSize: '0.8rem', color: '#475569', marginTop: '2px' }}>
                                Diagnosis: {activePlan.diagnosis}
                            </div>
                        )}
                    </div>

                    <div>
                        <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                            Operating Surgeon (Primary) *
                        </label>
                        <select
                            required
                            value={form.surgeonId}
                            onChange={e => {
                                const newSurgeonId = e.target.value;
                                setForm(prev => ({
                                    ...prev,
                                    surgeonId: newSurgeonId,
                                    assistantSurgeonIds: prev.assistantSurgeonIds.filter(id => String(id) !== String(newSurgeonId))
                                }));
                            }}
                            style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.9rem', color: '#0f172a', background: '#fff' }}
                        >
                            <option value="">-- Select Primary Operating Surgeon --</option>
                            {resolvedDoctorsList.map(doc => {
                                const dId = getDoctorUserId(doc);
                                return (
                                    <option key={doc._id} value={dId}>
                                        👨‍⚕️ Dr. {(doc.name || `${doc.firstName || ''} ${doc.lastName || ''}` || 'Doctor').replace(/^Dr\.?\s*/i, '')} {doc.specialization || doc.specialty ? `(${doc.specialization || doc.specialty})` : ''}
                                    </option>
                                );
                            })}
                        </select>
                    </div>

                    <div style={{ background: '#f8fafc', padding: '14px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                        <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 700, color: '#334155', marginBottom: '2px' }}>
                            Surgical Assistants
                        </label>
                        <div style={{ fontSize: '0.78rem', color: '#64748b', marginBottom: '10px' }}>
                            Add assistant doctors supporting the primary surgeon in OT
                        </div>

                        <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
                            <select
                                value={selectedAssistantToAdd}
                                onChange={e => setSelectedAssistantToAdd(e.target.value)}
                                style={{ flex: 1, padding: '9px 12px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', background: '#fff' }}
                            >
                                <option value="">-- Select Assistant Doctor --</option>
                                {resolvedDoctorsList
                                    .filter(doc => {
                                        const dId = getDoctorUserId(doc);
                                        return dId !== String(form.surgeonId) && !form.assistantSurgeonIds.map(String).includes(dId);
                                    })
                                    .map(doc => {
                                        const dId = getDoctorUserId(doc);
                                        return (
                                            <option key={doc._id} value={dId}>
                                                👨‍⚕️ Dr. {(doc.name || `${doc.firstName || ''} ${doc.lastName || ''}` || 'Doctor').replace(/^Dr\.?\s*/i, '')} {doc.specialization || doc.specialty ? `(${doc.specialization || doc.specialty})` : ''}
                                            </option>
                                        );
                                    })}
                            </select>
                            <button
                                type="button"
                                onClick={handleAddAssistant}
                                disabled={!selectedAssistantToAdd}
                                style={{ padding: '9px 14px', background: selectedAssistantToAdd ? '#2563eb' : '#94a3b8', color: '#fff', border: 'none', borderRadius: '8px', fontSize: '0.85rem', fontWeight: 700, cursor: selectedAssistantToAdd ? 'pointer' : 'not-allowed', display: 'flex', alignItems: 'center', gap: '4px' }}
                            >
                                <FiPlus /> Add Assistant
                            </button>
                        </div>

                        {form.assistantSurgeonIds.length > 0 ? (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '6px' }}>
                                {form.assistantSurgeonIds.map(docId => {
                                    const docObj = resolvedDoctorsList.find(d => getDoctorUserId(d) === String(docId) || String(d._id) === String(docId));
                                    const fallbackAst = (activePlan.assistantSurgeonIds || []).find(a => typeof a === 'object' && String(a._id) === String(docId));
                                    const rawName = docObj ? (docObj.name || `${docObj.firstName || ''} ${docObj.lastName || ''}`) : (fallbackAst?.name || 'Doctor');
                                    const docName = rawName.replace(/^Dr\.?\s*/i, '');
                                    return (
                                        <span key={docId} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#eff6ff', border: '1px solid #bfdbfe', padding: '5px 10px', borderRadius: '20px', fontSize: '0.82rem', fontWeight: 600, color: '#1e40af' }}>
                                            👨‍⚕️ Dr. {docName}
                                            <button
                                                type="button"
                                                onClick={() => handleRemoveAssistant(docId)}
                                                style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#ef4444', display: 'flex', alignItems: 'center', padding: 0, fontSize: '14px' }}
                                            >
                                                <FiX />
                                            </button>
                                        </span>
                                    );
                                })}
                            </div>
                        ) : (
                            <div style={{ fontSize: '0.8rem', color: '#94a3b8', fontStyle: 'italic' }}>None assigned yet</div>
                        )}
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr 1fr', gap: '12px' }}>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                Surgery Date *
                            </label>
                            <input
                                type="date"
                                required
                                value={form.surgeryDate}
                                onChange={e => setForm(prev => ({ ...prev, surgeryDate: e.target.value }))}
                                style={{ width: '100%', padding: '10px 10px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', boxSizing: 'border-box' }}
                            />
                        </div>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                Start Time *
                            </label>
                            <input
                                type="time"
                                required
                                value={form.startTime}
                                onChange={e => handleStartTimeChange(e.target.value)}
                                style={{ width: '100%', padding: '10px 10px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', boxSizing: 'border-box' }}
                            />
                        </div>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                Duration (min)
                            </label>
                            <input
                                type="number"
                                min="15"
                                step="15"
                                value={form.estimatedDurationMinutes}
                                onChange={e => handleDurationChange(e.target.value)}
                                style={{ width: '100%', padding: '10px 10px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', boxSizing: 'border-box' }}
                            />
                        </div>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                End Time *
                            </label>
                            <input
                                type="time"
                                required
                                value={form.endTime}
                                onChange={e => handleEndTimeChange(e.target.value)}
                                style={{ width: '100%', padding: '10px 10px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', boxSizing: 'border-box' }}
                            />
                        </div>
                    </div>

                    <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                            <label style={{ fontSize: '0.85rem', fontWeight: 700, color: '#334155' }}>
                                Assign OT Room *
                            </label>
                            <span style={{ fontSize: '0.76rem', color: checkingRooms ? '#2563eb' : '#64748b', fontWeight: 600 }}>
                                {checkingRooms
                                    ? 'Checking slot availability...'
                                    : activeConfiguredRooms.length > 0
                                        ? `${availableSlotRoomsCount} of ${activeConfiguredRooms.length} OT Room(s) available for ${form.startTime}–${form.endTime}`
                                        : ''}
                            </span>
                        </div>

                        {!checkingRooms && activeConfiguredRooms.length === 0 ? (
                            <div style={{ padding: '12px 14px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', color: '#92400e', fontSize: '0.85rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                                <span>
                                    <strong>No OT Rooms configured.</strong> OT Rooms must be added in Hospital Admin → OT Rooms.
                                </span>
                                {(() => {
                                    const uRole = String((JSON.parse(localStorage.getItem('user') || '{}')?.role) || '').toLowerCase().replace(/\s+/g, '');
                                    if (['hospitaladmin', 'centraladmin', 'superadmin', 'admin'].includes(uRole)) {
                                        return (
                                            <Link
                                                to="/hospitaladmin?tab=otrooms"
                                                onClick={onClose}
                                                style={{ padding: '6px 12px', background: '#d97706', color: '#fff', borderRadius: '6px', textDecoration: 'none', fontWeight: 700, fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                                            >
                                                Open Hospital Admin → OT Rooms
                                            </Link>
                                        );
                                    }
                                    return null;
                                })()}
                            </div>
                        ) : (
                            <>
                                <select
                                    required
                                    value={form.otRoomId}
                                    onChange={e => setForm(prev => ({ ...prev, otRoomId: e.target.value }))}
                                    style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.9rem', color: '#0f172a', background: '#fff' }}
                                >
                                    <option value="">-- Select Configured OT Room --</option>
                                    {activeConfiguredRooms.map(r => {
                                        const isDisabled = r.slotAvailable === false;
                                        const conflictDetail = r.conflictingSurgery
                                            ? `Booked ${r.conflictingSurgery.startTime}–${r.conflictingSurgery.endTime}`
                                            : (r.slotStatus || r.status || 'Available');
                                        const labelParts = [
                                            `🚪 ${r.name}`,
                                            r.roomNumber ? `[${r.roomNumber}]` : '',
                                            r.roomType ? `• ${r.roomType}` : '',
                                            `(${isDisabled ? conflictDetail : 'Available'})`
                                        ].filter(Boolean).join(' ');
                                        return (
                                            <option key={r._id} value={r._id} disabled={isDisabled}>
                                                {labelParts}
                                            </option>
                                        );
                                    })}
                                </select>
                                {!checkingRooms && activeConfiguredRooms.length > 0 && availableSlotRoomsCount === 0 && (
                                    <div style={{ marginTop: '6px', padding: '8px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#b91c1c', fontSize: '0.8rem', fontWeight: 600 }}>
                                        ⚠️ No OT Rooms are available during {form.startTime}–{form.endTime} on {form.surgeryDate}. Please adjust the date or time slot.
                                    </div>
                                )}
                            </>
                        )}
                    </div>

                    {/* ANESTHESIA DETAILS SECTION */}
                    <div style={{ background: '#faf5ff', border: '1.5px solid #ddd6fe', borderRadius: '12px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #ede9fe', paddingBottom: '8px' }}>
                            <div>
                                <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#4c1d95' }}>
                                    💉 Anesthesia Details
                                </div>
                                <div style={{ fontSize: '0.76rem', color: '#6d28d9' }}>
                                    Anesthesia plan, assigned anesthesiologist, ASA risk classification, and pre-anesthesia assessment
                                </div>
                            </div>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                            <div>
                                <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                                    Anesthesia Type *
                                </label>
                                <select
                                    required
                                    value={form.anesthesia.anesthesiaType}
                                    onChange={e => setForm(prev => ({
                                        ...prev,
                                        anesthesia: { ...prev.anesthesia, anesthesiaType: e.target.value }
                                    }))}
                                    style={{ width: '100%', padding: '9px 11px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', background: '#fff' }}
                                >
                                    <option value="">-- Select Anesthesia Type --</option>
                                    {ANESTHESIA_TYPES.map(t => (
                                        <option key={t} value={t}>{t}</option>
                                    ))}
                                </select>
                            </div>

                            <div>
                                <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                                    Anesthesiologist
                                </label>
                                <select
                                    value={form.anesthesia.anesthesiologistId}
                                    onChange={e => {
                                        const val = e.target.value;
                                        setForm(prev => ({
                                            ...prev,
                                            anesthesia: {
                                                ...prev.anesthesia,
                                                anesthesiologistId: val,
                                                preAnesthesiaAssessment: {
                                                    ...prev.anesthesia.preAnesthesiaAssessment,
                                                    assessedBy: prev.anesthesia.preAnesthesiaAssessment.assessedBy || val
                                                }
                                            }
                                        }));
                                    }}
                                    style={{ width: '100%', padding: '9px 11px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', background: '#fff' }}
                                >
                                    <option value="">
                                        {mergedAnesthesiologists.length > 0
                                            ? '-- Select Anesthesiologist --'
                                            : '-- No Anesthesiologist Configured in Hospital --'}
                                    </option>
                                    {mergedAnesthesiologists.map(anDoc => (
                                        <option key={anDoc._id} value={anDoc._id}>
                                            👨‍⚕️ Dr. {(anDoc.name || 'Doctor').replace(/^Dr\.?\s*/i, '')} ({anDoc.specialization || 'Anesthesiology'})
                                        </option>
                                    ))}
                                </select>
                                {mergedAnesthesiologists.length === 0 && (
                                    <div style={{ fontSize: '0.74rem', color: '#92400e', marginTop: '5px', lineHeight: 1.4 }}>
                                        Add a doctor in <strong>Hospital Admin → Doctors Feed</strong> with Specialty or Department <strong>"Anesthesiology"</strong> to list them here.
                                        {(() => {
                                            const uRole = String((JSON.parse(localStorage.getItem('user') || '{}')?.role) || '').toLowerCase().replace(/\s+/g, '');
                                            return ['hospitaladmin', 'centraladmin', 'superadmin', 'admin'].includes(uRole) ? (
                                                <> <Link to="/admin/doctors" onClick={onClose} style={{ color: '#7c3aed', fontWeight: 700 }}>Open Doctors Feed →</Link></>
                                            ) : null;
                                        })()}
                                    </div>
                                )}
                            </div>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                            <div>
                                <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                                    Anesthesia Risk / ASA Classification
                                </label>
                                <select
                                    value={form.anesthesia.asaClassification}
                                    onChange={e => setForm(prev => ({
                                        ...prev,
                                        anesthesia: { ...prev.anesthesia, asaClassification: e.target.value }
                                    }))}
                                    style={{ width: '100%', padding: '9px 11px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', background: '#fff' }}
                                >
                                    <option value="">-- Not Assessed / Select ASA --</option>
                                    {ASA_CLASSIFICATIONS.map(asa => (
                                        <option key={asa} value={asa}>{asa}</option>
                                    ))}
                                </select>
                            </div>

                            <div>
                                <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                                    Special Anesthesia Instructions
                                </label>
                                <input
                                    type="text"
                                    placeholder="e.g. NPO 8 hrs, difficult airway cart standby..."
                                    value={form.anesthesia.specialInstructions}
                                    onChange={e => setForm(prev => ({
                                        ...prev,
                                        anesthesia: { ...prev.anesthesia, specialInstructions: e.target.value }
                                    }))}
                                    style={{ width: '100%', padding: '9px 11px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', background: '#fff', boxSizing: 'border-box' }}
                                />
                            </div>
                        </div>

                        <div>
                            <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#334155', marginBottom: '5px' }}>
                                Anesthesia Notes
                            </label>
                            <textarea
                                rows="2"
                                placeholder="Optional anesthesia plan notes, monitoring requirements, drug allergies..."
                                value={form.anesthesia.anesthesiaNotes}
                                onChange={e => setForm(prev => ({
                                    ...prev,
                                    anesthesia: { ...prev.anesthesia, anesthesiaNotes: e.target.value }
                                }))}
                                style={{ width: '100%', padding: '9px 11px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.86rem', color: '#0f172a', background: '#fff', boxSizing: 'border-box', resize: 'vertical' }}
                            />
                        </div>

                        <div style={{ background: '#ffffff', border: '1px solid #e9d5ff', borderRadius: '10px', padding: '12px' }}>
                            <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#5b21b6', marginBottom: '8px' }}>
                                Pre-Anesthesia Assessment (PAC)
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                                <div>
                                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                                        Assessment Status
                                    </label>
                                    <select
                                        value={form.anesthesia.preAnesthesiaAssessment.status}
                                        onChange={e => setForm(prev => ({
                                            ...prev,
                                            anesthesia: {
                                                ...prev.anesthesia,
                                                preAnesthesiaAssessment: {
                                                    ...prev.anesthesia.preAnesthesiaAssessment,
                                                    status: e.target.value
                                                }
                                            }
                                        }))}
                                        style={{ width: '100%', padding: '8px 10px', borderRadius: '7px', border: '1px solid #cbd5e1', fontSize: '0.84rem', background: '#fff' }}
                                    >
                                        <option value="Pending">Pending</option>
                                        <option value="Completed">Completed</option>
                                    </select>
                                </div>
                                <div>
                                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                                        Assessment Date / Time
                                    </label>
                                    <input
                                        type="datetime-local"
                                        value={form.anesthesia.preAnesthesiaAssessment.assessedAt}
                                        onChange={e => setForm(prev => ({
                                            ...prev,
                                            anesthesia: {
                                                ...prev.anesthesia,
                                                preAnesthesiaAssessment: {
                                                    ...prev.anesthesia.preAnesthesiaAssessment,
                                                    assessedAt: e.target.value
                                                }
                                            }
                                        }))}
                                        style={{ width: '100%', padding: '8px 8px', borderRadius: '7px', border: '1px solid #cbd5e1', fontSize: '0.82rem', boxSizing: 'border-box' }}
                                    />
                                </div>
                                <div>
                                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                                        Responsible Anesthesiologist
                                    </label>
                                    <select
                                        value={form.anesthesia.preAnesthesiaAssessment.assessedBy}
                                        onChange={e => setForm(prev => ({
                                            ...prev,
                                            anesthesia: {
                                                ...prev.anesthesia,
                                                preAnesthesiaAssessment: {
                                                    ...prev.anesthesia.preAnesthesiaAssessment,
                                                    assessedBy: e.target.value
                                                }
                                            }
                                        }))}
                                        style={{ width: '100%', padding: '8px 10px', borderRadius: '7px', border: '1px solid #cbd5e1', fontSize: '0.84rem', background: '#fff' }}
                                    >
                                        <option value="">-- Select --</option>
                                        {mergedAnesthesiologists.map(anDoc => (
                                            <option key={anDoc._id} value={anDoc._id}>
                                                Dr. {(anDoc.name || 'Doctor').replace(/^Dr\.?\s*/i, '')}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            </div>
                            <div>
                                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                                    Pre-Anesthesia Assessment Notes
                                </label>
                                <textarea
                                    rows="2"
                                    placeholder="Airway Mallampati grade, comorbidities, fasting verification, fitness remarks..."
                                    value={form.anesthesia.preAnesthesiaAssessment.notes}
                                    onChange={e => setForm(prev => ({
                                        ...prev,
                                        anesthesia: {
                                            ...prev.anesthesia,
                                            preAnesthesiaAssessment: {
                                                ...prev.anesthesia.preAnesthesiaAssessment,
                                                notes: e.target.value
                                            }
                                        }
                                    }))}
                                    style={{ width: '100%', padding: '8px 10px', borderRadius: '7px', border: '1px solid #cbd5e1', fontSize: '0.84rem', boxSizing: 'border-box', resize: 'vertical' }}
                                />
                            </div>
                        </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px' }}>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                Priority
                            </label>
                            <select
                                value={form.priority}
                                onChange={e => setForm(prev => ({ ...prev, priority: e.target.value }))}
                                style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.9rem', color: '#0f172a', background: '#fff' }}
                            >
                                <option value="Normal">Normal</option>
                                <option value="High">High Priority</option>
                                <option value="Emergency">🚨 Emergency</option>
                            </select>
                        </div>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                                Surgery Charges / Fee (₹)
                            </label>
                            <input
                                type="number"
                                min="0"
                                placeholder="e.g. 30000"
                                value={form.surgeryCost}
                                onChange={e => setForm(prev => ({ ...prev, surgeryCost: e.target.value }))}
                                style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.9rem', color: '#0f172a', boxSizing: 'border-box' }}
                            />
                        </div>
                    </div>

                    <div style={{ background: '#fef3c7', border: '1px solid #fde68a', padding: '10px 12px', borderRadius: '8px', fontSize: '0.78rem', color: '#92400e', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <FiDollarSign style={{ fontSize: '1rem', flexShrink: 0 }} />
                        <span><strong>Billing Notice:</strong> Scheduling generates an <strong>UNPAID</strong> surgery charge for Reception/Billing to collect. Payment is not collected in OT.</span>
                    </div>

                    <div>
                        <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                            Clinical / OT Notes
                        </label>
                        <textarea
                            rows="2"
                            placeholder="Special OT instructions, positioning, equipment requirements..."
                            value={form.notes}
                            onChange={e => setForm(prev => ({ ...prev, notes: e.target.value }))}
                            style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1.5px solid #cbd5e1', fontSize: '0.88rem', color: '#0f172a', boxSizing: 'border-box', resize: 'vertical' }}
                        />
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '8px', paddingTop: '16px', borderTop: '1px solid #f1f5f9' }}>
                        <button
                            type="button"
                            onClick={onClose}
                            style={{ padding: '10px 18px', background: '#f1f5f9', border: '1px solid #cbd5e1', borderRadius: '8px', fontWeight: 600, color: '#475569', cursor: 'pointer' }}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            disabled={scheduling || activeConfiguredRooms.length === 0}
                            style={{ padding: '10px 24px', background: activeConfiguredRooms.length === 0 ? '#94a3b8' : '#7c3aed', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 700, cursor: activeConfiguredRooms.length === 0 ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', gap: '6px' }}
                        >
                            {scheduling ? 'Saving...' : (isEditingScheduled ? '✓ Update Schedule & Anesthesia' : '✓ Confirm & Schedule Surgery')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

// ==========================================
// 3. WORKFLOW BED MODAL (ADMIT / TRANSFER)
// ==========================================
export const WorkflowBedModal = (props) => {
    if (!props.open) return null;
    return <WorkflowBedModalInner {...props} />;
};

const WorkflowBedModalInner = ({ open, actionType, patientId, surgeryId, onClose, onSuccess }) => {
    const [beds, setBeds] = React.useState([]);
    const [selectedBedId, setSelectedBedId] = React.useState('');
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
        const fetchBeds = async () => {
            try {
                const { bedAPI } = await import('../../utils/api');
                const res = await bedAPI.getBeds({ status: 'AVAILABLE' });
                if (res.success) setBeds(res.beds || []);
            } catch (err) {
                console.error(err);
            } finally {
                setLoading(false);
            }
        };
        fetchBeds();
    }, []);

    const [createdWristbandState, setCreatedWristbandState] = React.useState(null);

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!selectedBedId) return toast.error('Please select a bed');
        try {
            const { admissionAPI, otAPI } = await import('../../utils/api');
            const targetBed = beds.find(b => b._id === selectedBedId);
            if (actionType === 'ADMIT') {
                const admRes = await admissionAPI.createAdmission({
                    patientId,
                    bedId: selectedBedId,
                    ward: targetBed?.ward,
                    admissionDate: new Date().toISOString().split('T')[0],
                    admissionTime: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
                    notes: 'Pre-Op Admission for Surgery'
                });
                await otAPI.updateSurgeryWorkflow(surgeryId, { status: 'ADMITTED' });
                toast.success('Patient admitted for surgery! Wristband generated.');
                if (onSuccess) onSuccess();
                const createdAdm = admRes?.admission || admRes?.data || null;
                if (createdAdm?._id || admRes?.wristband) {
                    setCreatedWristbandState({
                        admissionId: createdAdm?._id || admRes?.wristband?.admissionId,
                        admission: createdAdm,
                        initialWristband: admRes?.wristband || null
                    });
                    return;
                }
            } else if (actionType === 'TRANSFER') {
                const actAdmRes = await admissionAPI.getPatientAdmissions(patientId);
                const activeAdm = actAdmRes.admissions?.find(a => a.status === 'Admitted');
                if (activeAdm) {
                    await admissionAPI.transferBed(activeAdm._id, {
                        newWard: targetBed?.ward,
                        newBedId: selectedBedId,
                        transferDate: new Date().toISOString().split('T')[0],
                        transferTime: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
                        notes: 'Post-Op Ward Transfer'
                    });
                    await otAPI.updateSurgeryWorkflow(surgeryId, { status: 'POST_OP' });
                    toast.success('Patient transferred to Post-Op');
                } else {
                    toast.error('No active admission found for this patient to transfer');
                    return;
                }
            }
            onClose();
            if (onSuccess) onSuccess();
        } catch (err) {
            toast.error(err.response?.data?.message || 'Action failed');
        }
    };

    if (createdWristbandState) {
        return (
            <IPDWristbandModal
                isOpen={true}
                onClose={() => {
                    setCreatedWristbandState(null);
                    onClose();
                }}
                admissionId={createdWristbandState.admissionId}
                admission={createdWristbandState.admission}
                initialWristband={createdWristbandState.initialWristband}
            />
        );
    }

    return (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.7)', backdropFilter: 'blur(3px)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
            <div style={{ background: '#fff', width: '100%', maxWidth: '440px', borderRadius: '14px', overflow: 'hidden', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.1)' }}>
                <div style={{ padding: '18px 24px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#f8fafc' }}>
                    <h3 style={{ margin: 0, color: '#0f172a', fontSize: '1.2rem', fontWeight: 700 }}>
                        {actionType === 'ADMIT' ? '🏥 Admit Patient' : '🔄 Transfer Bed'}
                    </h3>
                    <button onClick={onClose} style={{ background: 'transparent', border: 'none', fontSize: '1.5rem', cursor: 'pointer', color: '#64748b' }}>×</button>
                </div>
                <form onSubmit={handleSubmit} style={{ padding: '24px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div>
                            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 600, color: '#475569', marginBottom: '6px' }}>Select Available Bed *</label>
                            <select required value={selectedBedId} onChange={e => setSelectedBedId(e.target.value)} style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '1.5px solid #cbd5e1', color: '#0f172a', fontSize: '0.92rem' }}>
                                <option value="">-- Choose Bed --</option>
                                {beds.map(b => <option key={b._id} value={b._id}>{b.ward} - Bed {b.bedNumber} ({b.bedType})</option>)}
                            </select>
                            {selectedBedId && (() => {
                                const targetBed = beds.find(b => b._id === selectedBedId);
                                const isIcu = (targetBed?.ward || '').toLowerCase().includes('icu');
                                const rate = targetBed?.pricePerDay || (isIcu ? 20000 : 5000);
                                const hourly = Math.round((rate / 24) * 100) / 100;
                                return (
                                    <div style={{ marginTop: '10px', background: '#eff6ff', padding: '8px 12px', borderRadius: '8px', border: '1px solid #bfdbfe', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                        <span style={{ fontSize: '0.8rem', color: '#1e40af', fontWeight: 600 }}>Ward Rate:</span>
                                        <span style={{ fontSize: '0.85rem', color: '#1d4ed8', fontWeight: 800 }}>₹{rate.toLocaleString('en-IN')}/day (₹{hourly}/hr)</span>
                                    </div>
                                );
                            })()}
                        </div>
                    </div>
                    <div style={{ marginTop: '28px', display: 'flex', justifyContent: 'flex-end', gap: '12px' }}>
                        <button type="button" onClick={onClose} style={{ padding: '10px 20px', background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1', borderRadius: '8px', cursor: 'pointer', fontWeight: 600 }}>Cancel</button>
                        <button type="submit" style={{ padding: '10px 24px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 700 }}>Confirm</button>
                    </div>
                </form>
            </div>
        </div>
    );
};
