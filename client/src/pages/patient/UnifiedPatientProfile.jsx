import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { patientAPI, receptionAPI, reportAPI, consentAPI, doctorAPI, patientPolicyAPI, abdmAPI, packageAPI } from '../../utils/api';
import PatientPolicySection from '../../components/insurance/PatientPolicySection';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { 
    FiArrowLeft, 
    FiDownload, 
    FiEdit3,
    FiPhone, 
    FiCalendar,
    FiActivity, 
    FiDollarSign, 
    FiAlertCircle, 
    FiFileText, 
    FiPlus,
    FiEye,
    FiCheckCircle,
    FiClock,
    FiFolder,
    FiShield,
    FiFile,
    FiUpload,
    FiX,
    FiTrash2,
    FiMapPin,
    FiMoreVertical,
    FiCamera,
    FiChevronRight,
    FiChevronDown,
    FiChevronUp,
    FiMessageSquare,
    FiUser,
    FiHeart,
    FiBox,
    FiMail,
    FiUsers,
    FiPackage
} from 'react-icons/fi';
import { FaHeartbeat, FaRupeeSign } from 'react-icons/fa';
import './UnifiedPatientProfile.css';
import toast from 'react-hot-toast';
import { confirmToast } from '../../utils/confirmToast';

import ClinicPatientProfile from './ClinicPatientProfile';
import FamilyHealthTree from './FamilyHealthTree';
import PatientVialsSection from '../../components/vials/PatientVialsSection';
import DoctorIPDOrdersPanel from '../../components/ipd/DoctorIPDOrdersPanel';
import AbdmSection from '../../components/abdm/AbdmSection';
import AbdmHiuDashboard from '../../components/abdm/m3/AbdmHiuDashboard';
import { HipCareContextPanel } from '../../components/abdm/hip';
import PatientVaccinationCard from '../../components/vaccinations/PatientVaccinationCard';
import { canAccessAbhaForUser, canAccessHipForUser, canAccessM3HiuSummary, safeReadStorageJson } from '../../utils/abdmAccess';

const HospitalPatientProfileContent = ({ onDetectedClinicPatient }) => {
    const { id: patientId, department: deptParam } = useParams();
    const departmentParam = deptParam && deptParam !== 'undefined' ? deptParam : 'Unassigned';
    const navigate = useNavigate();

    const currentUser = safeReadStorageJson('user', {});

    // Role check for Edit access (Only Reception/Admins can edit; Doctors see read-only + download)
    const userRole = String(currentUser.role || '').toLowerCase();
    const dynRole = String(currentUser._roleData?.name || '').toLowerCase();
    const permissions = currentUser._roleData?.permissions || [];
    const isReception = ['reception', 'receptionist', 'admin', 'hospitaladmin', 'superadmin', 'centraladmin', 'frontdesk'].includes(userRole) || 
                        ['reception', 'receptionist', 'admin', 'hospitaladmin', 'superadmin', 'centraladmin', 'frontdesk'].includes(dynRole) || 
                        permissions.includes('reception_access') || 
                        permissions.includes('*');

    const isDoctor = dynRole.includes('doctor') || userRole.includes('doctor');
    const isNurse = dynRole.includes('nurse') || userRole.includes('nurse') || permissions.includes('nurse_access');
    const canAccessAbha = canAccessAbhaForUser(currentUser);
    const canAccessHip = canAccessHipForUser(currentUser);
    const m3HiuVisible = canAccessM3HiuSummary(currentUser);

    const [searchParams] = useSearchParams();
    const tabNavRef = useRef(null);
    const [tabScrollState, setTabScrollState] = useState({ canLeft: false, canRight: true });

    const updateTabScrollState = useCallback(() => {
        const el = tabNavRef.current;
        if (!el) return;
        const maxScrollLeft = el.scrollWidth - el.clientWidth;
        setTabScrollState({
            canLeft: el.scrollLeft > 4,
            canRight: maxScrollLeft > 4 && el.scrollLeft < maxScrollLeft - 4
        });
    }, []);

    const scrollTabs = (dir) => {
        const el = tabNavRef.current;
        if (!el) return;
        el.scrollBy({ left: dir === 'left' ? -280 : 280, behavior: 'smooth' });
    };

    useEffect(() => {
        updateTabScrollState();
        window.addEventListener('resize', updateTabScrollState);
        return () => window.removeEventListener('resize', updateTabScrollState);
    }, [updateTabScrollState]);

    // State
    const [patientData, setPatientData] = useState(null);
    const [timeline, setTimeline] = useState([]);
    const [insurancePolicies, setInsurancePolicies] = useState([]);
    const [assignedPackages, setAssignedPackages] = useState([]);
    const [packagesLoading, setPackagesLoading] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [activeTab, setActiveTab] = useState(searchParams.get('tab') || 'timeline');
    const [abhaLoading, setAbdmLoading] = useState(false);
    const [abhaError, setAbhaError] = useState('');
    const [abhaDeniedByServer, setAbhaDeniedByServer] = useState(false);
    const [abdmExpanded, setAbdmExpanded] = useState(false);
    const abhaVisible = canAccessAbha && !abhaDeniedByServer;
    const isPatientPortalUser = userRole === 'patient' || dynRole === 'patient';
    const canManageHipCareContexts = canAccessHip && !isPatientPortalUser && Boolean(currentUser?.hospitalId);

    // Consent & Document States
    const [consentList, setConsentList] = useState([]);
    const [consentFile, setConsentFile] = useState(null);
    const [uploadingConsent, setUploadingConsent] = useState(false);
    const [consentTemplates, setConsentTemplates] = useState([]);
    const [selectedConsentTemplate, setSelectedConsentTemplate] = useState('');
    const [generatingConsentPdf, setGeneratingConsentPdf] = useState(false);

    const [documentList, setDocumentList] = useState([]);
    const [_activeFollowups, setActiveFollowups] = useState([]);

    // AI Summary States
    const [aiLoading, setAiLoading] = useState({});
    const [aiSummaries, setAiSummaries] = useState({});
    const [aiErrors, setAiErrors] = useState({});

    const handleGenerateSummary = async (fileUrl, mimeType, index, fileName) => {
        setAiLoading(prev => ({ ...prev, [index]: true }));
        setAiErrors(prev => ({ ...prev, [index]: null }));
        try {
            const res = await reportAPI.generateAISummary(fileUrl, mimeType, fileName);
            if (res.success) {
                setAiSummaries(prev => ({ ...prev, [index]: res.summary }));
            } else {
                setAiErrors(prev => ({ ...prev, [index]: res.message || 'Failed to generate summary.' }));
            }
        } catch (error) {
            console.error("AI Summary error:", error);
            const errMsg = error?.response?.data?.message || error.message || 'An error occurred while generating summary.';
            setAiErrors(prev => ({ ...prev, [index]: errMsg }));
        } finally {
            setAiLoading(prev => ({ ...prev, [index]: false }));
        }
    };
    const [currentFollowupStatus, setCurrentFollowupStatus] = useState(null);

    // Vitals Form State
    const [vitalsForm, setVitalsForm] = useState({
        weight: '',
        height: '',
        bmi: '',
        bloodPressure: '',
        pulse: '',
        temperature: '',
        spo2: '',
        respiratoryRate: '',
        notes: ''
    });
    const [savingVitals, setSavingVitals] = useState(false);
    const [showVitalsForm, setShowVitalsForm] = useState(false);

    // Auto-calculate BMI
    useEffect(() => {
        const w = parseFloat(vitalsForm.weight);
        const h = parseFloat(vitalsForm.height) / 100;
        if (w > 0 && h > 0) {
            setVitalsForm(prev => ({ ...prev, bmi: (w / (h * h)).toFixed(1) }));
        }
    }, [vitalsForm.weight, vitalsForm.height]);

    // Pre-populate vitalsForm when patientData updates
    useEffect(() => {
        if (patientData) {
            const ev = patientData.fertilityProfile?.vitals || patientData.vitals || {};
            setVitalsForm(prev => ({
                ...prev,
                weight: ev.weight || patientData.weight || '',
                height: ev.height || patientData.height || '',
                bmi: ev.bmi || patientData.bmi || '',
                bloodPressure: ev.bloodPressure || ev.bp || '',
                pulse: ev.pulse || '',
                temperature: ev.temperature || '',
                spo2: ev.spo2 || '',
                respiratoryRate: ev.respiratoryRate || ''
            }));
        }
    }, [patientData]);

    const handleSaveVitals = async (e) => {
        if (e && e.preventDefault) e.preventDefault();
        const targetPatientId = patientData?._id || patientId;
        if (!targetPatientId) {
            toast.error('Patient record identifier not found');
            return;
        }

        setSavingVitals(true);
        try {
            const profileData = {
                vitals: {
                    weight: vitalsForm.weight,
                    height: vitalsForm.height,
                    bmi: vitalsForm.bmi,
                    bloodPressure: vitalsForm.bloodPressure,
                    pulse: vitalsForm.pulse,
                    temperature: vitalsForm.temperature,
                    spo2: vitalsForm.spo2,
                    respiratoryRate: vitalsForm.respiratoryRate,
                    notes: vitalsForm.notes,
                    lastRecorded: new Date().toISOString()
                },
                height: vitalsForm.height,
                weight: vitalsForm.weight,
                bmi: vitalsForm.bmi,
                historyBp: vitalsForm.bloodPressure,
                historyPulse: vitalsForm.pulse,
                temperature: vitalsForm.temperature,
                spo2: vitalsForm.spo2,
                respiratoryRate: vitalsForm.respiratoryRate
            };

            await doctorAPI.updatePatientProfile(targetPatientId, profileData);
            toast.success('Patient vitals recorded successfully!');
            await fetchProfile();
        } catch (err) {
            console.error('Error saving vitals:', err);
            toast.error(err.response?.data?.message || 'Failed to save vitals');
        } finally {
            setSavingVitals(false);
        }
    };

    useEffect(() => {
        setAbhaDeniedByServer(false);
        setAbhaError('');
        if (patientId) {
            fetchProfile();
            fetchConsentAndDocs();
            fetchFollowups();
        }
    }, [patientId, departmentParam]);

    const fetchFollowups = async () => {
        try {
            const targetDept = departmentParam || '';
            const res = await receptionAPI.getFollowupStatus(patientId, targetDept);
            if (res.success && res.activeFollowups) {
                setActiveFollowups(res.activeFollowups);
            }

            const resAuto = await receptionAPI.getFollowupStatus(patientId, 'auto');
            if (resAuto.success) {
                setCurrentFollowupStatus(resAuto);
            }
        } catch (err) {
            console.warn("Could not fetch followups:", err?.message);
        }
    };

    const fetchAbhaStatus = async (resolvedPatientId) => {
        if (!resolvedPatientId || !canAccessAbha) return;
        setAbhaLoading(true);
        setAbhaError('');
        try {
            const statusRes = await abdmAPI.getStatus(resolvedPatientId);
            if (statusRes?.success && statusRes.abdm) {
                setAbhaDeniedByServer(false);
                setPatientData((prev) => (prev ? {
                    ...prev,
                    abdm: {
                        ...(prev.abdm || {}),
                        ...statusRes.abdm
                    }
                } : prev));
            }
        } catch (abhaErr) {
            const code = abhaErr?.response?.status;
            if (code === 403 || code === 401) {
                setAbhaDeniedByServer(true);
            } else if (code !== 503) {
                setAbhaError(abhaErr?.response?.data?.message || 'Unable to refresh ABHA status.');
            }
        } finally {
            setAbhaLoading(false);
        }
    };

    const fetchProfile = async () => {
        setLoading(true);
        try {
            const res = await patientAPI.getFullHistory(patientId, departmentParam);
            if (res.success && res.user) {
                if (res.user.clinicId && typeof onDetectedClinicPatient === 'function') {
                    onDetectedClinicPatient();
                    return;
                }
                setPatientData(res.user);
                setTimeline(res.timeline || []);
                setInsurancePolicies(res.insurancePolicies || []);
                if (res.user._id) {
                    setPackagesLoading(true);
                    packageAPI.getPatientAssignments(res.user._id)
                        .then((pkgRes) => {
                            if (pkgRes?.success && Array.isArray(pkgRes.assignments)) {
                                setAssignedPackages(pkgRes.assignments);
                            } else {
                                setAssignedPackages([]);
                            }
                        })
                        .catch(() => setAssignedPackages([]))
                        .finally(() => setPackagesLoading(false));
                }
                if (res.user._id && canAccessAbha) {
                    fetchAbhaStatus(res.user._id);
                }

                const fp = res.user.fertilityProfile || {};
                if (Array.isArray(fp.consentForms) && fp.consentForms.length > 0) {
                    setConsentList(fp.consentForms);
                }
                const combinedDocs = [
                    ...(Array.isArray(fp.documents) ? fp.documents : []),
                    ...(Array.isArray(fp.previousReports) ? fp.previousReports.map(r => ({
                        fileName: r.fileName || r.name || 'Medical Report',
                        docType: r.docType || 'Medical Report',
                        url: r.url || r.fileUrl || r.filename,
                        uploadedAt: r.date || r.uploadedAt || new Date(),
                        fileId: r.fileId || r._id || null,
                        uploadedBy: 'Doctor'
                    })) : []),
                    ...(Array.isArray(fp.reports) ? fp.reports.map(r => ({
                        fileName: r.name || r.fileName || 'Medical Report',
                        docType: r.docType || 'Medical Report',
                        url: r.url || r.fileUrl || (r.filename ? ((r.filename || '').startsWith('http') ? r.filename : `/api/patients/reports/${encodeURIComponent(r.filename)}`) : null),
                        uploadedAt: r.uploadedAt || r.date || new Date(),
                        fileId: r.fileId || r._id || null,
                        uploadedBy: 'Doctor'
                    })) : [])
                ];
                const seen = new Set();
                const uniqueDocs = combinedDocs.filter(d => {
                    const key = d.url || d.fileName;
                    if (key && seen.has(key)) return false;
                    if (key) seen.add(key);
                    return true;
                });
                if (uniqueDocs.length > 0) {
                    setDocumentList(uniqueDocs);
                }
            } else {
                setError('Could not load patient details.');
            }
        } catch (err) {
            console.error("Error fetching patient profile:", err);
            setError('Failed to load patient profile or unauthorized access.');
        } finally {
            setLoading(false);
        }
    };

    const fetchConsentAndDocs = async () => {
        try {
            const consentRes = await patientAPI.getConsent(patientId);
            if (consentRes.success && Array.isArray(consentRes.consentForms)) {
                setConsentList(consentRes.consentForms);
            }
        } catch (err) {
            console.warn("Could not fetch separate consent list:", err?.message);
        }

        try {
            const docRes = await patientAPI.getDocuments(patientId, departmentParam);
            if (docRes.success && Array.isArray(docRes.documents)) {
                setDocumentList(docRes.documents);
            }
        } catch (err) {
            console.warn("Could not fetch separate document list:", err?.message);
        }
    };

    const handleConsentUpload = async (e) => {
        e.preventDefault();
        if (!consentFile || !patientData) return;

        setUploadingConsent(true);
        const formData = new FormData();
        formData.append('consentFile', consentFile);

        try {
            const res = await patientAPI.uploadConsent(patientData._id, formData);
            if (res.success && res.consent) {
                setConsentList(prev => [...prev, res.consent]);
                setConsentFile(null);
                // Reset file input
                const fileInput = document.getElementById('consent-file-input');
                if (fileInput) fileInput.value = '';
                toast.success('Consent form uploaded successfully!');
            } else {
                toast.error(res.message || 'Upload failed.');
            }
        } catch (err) {
            console.error("Consent upload error:", err);
            toast.error('Failed to upload consent form. Please try again.');
        } finally {
            setUploadingConsent(false);
        }
    };

    // Load active consent templates
    useEffect(() => {
        consentAPI.getTemplates({ status: 'active' }).then(res => {
            if (res?.success && Array.isArray(res.data)) {
                setConsentTemplates(res.data);
                if (res.data.length > 0) setSelectedConsentTemplate(res.data[0]._id);
            }
        }).catch(err => console.error('Failed to load consent templates:', err));
    }, []);

    const handleGenerateConsentPDF = async (e) => {
        if (e && e.preventDefault) e.preventDefault();
        if (!selectedConsentTemplate || !patientData) return;
        setGeneratingConsentPdf(true);
        try {
            const token = localStorage.getItem('token') || '';
            const pid = patientData._id || patientId;
            const response = await fetch(`${import.meta.env.VITE_API_URL || 'http://localhost:3000'}/api/consent/templates/${selectedConsentTemplate}/generate-pdf?patientId=${pid}`, {
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (!response.ok) throw new Error('PDF Generation failed');
            const blob = await response.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            const template = consentTemplates.find(t => t._id === selectedConsentTemplate);
            a.download = `${template?.name || 'Consent'}_${(patientData.name || 'Patient').replace(/\s+/g, '_')}.pdf`;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);
            toast.success('Consent PDF downloaded successfully!');
        } catch (err) {
            console.error('Consent PDF error:', err);
            toast.error('Could not download consent PDF. Please check the template format.');
        } finally {
            setGeneratingConsentPdf(false);
        }
    };

    const handleDeleteConsent = async (index, fileId) => {
        const confirmed = await confirmToast('Are you sure you want to delete this consent form?', {
            title: 'Delete Consent Form',
            confirmText: 'Delete',
            danger: true
        });
        if (!confirmed) return;

        try {
            const res = await patientAPI.deleteConsent(patientData._id, index, fileId);
            if (res.success) {
                setConsentList(prev => prev.filter((_, i) => i !== index));
                toast.success('Consent form deleted successfully!');
            } else {
                toast.error(res.message || 'Failed to delete consent form.');
            }
        } catch (err) {
            console.error('Delete consent error:', err);
            toast.error('Failed to delete consent form.');
        }
    };

    const handleDeleteDocument = async (index, doc) => {
        const confirmed = await confirmToast('Are you sure you want to delete this report/document?', {
            title: 'Delete Document',
            confirmText: 'Delete',
            danger: true
        });
        if (!confirmed) return;

        const fileId = typeof doc === 'object' ? doc.fileId : doc;
        const url = typeof doc === 'object' ? doc.url : null;
        const fileName = typeof doc === 'object' ? doc.fileName : null;
        try {
            const res = await patientAPI.deleteDocument(patientData._id, index, fileId, url, fileName);
            if (res.success) {
                if (Array.isArray(res.documents)) {
                    setDocumentList(res.documents);
                } else {
                    setDocumentList(prev => prev.filter((_, i) => i !== index));
                }
                toast.success('Document deleted successfully!');
            } else {
                toast.error(res.message || 'Failed to delete document.');
            }
        } catch (err) {
            console.error('Delete document error:', err);
            toast.error('Failed to delete report/document.');
        }
    };

    // Helper to check if appointment has expired based on date and time
    const isAppointmentExpired = (dateStr, timeStr) => {
        if (!dateStr) return false;
        const now = new Date();
        const apptDate = new Date(dateStr);
        if (isNaN(apptDate.getTime())) return false;

        const nowYear = now.getFullYear();
        const nowMonth = now.getMonth();
        const nowDay = now.getDate();

        const apptYear = apptDate.getFullYear();
        const apptMonth = apptDate.getMonth();
        const apptDay = apptDate.getDate();

        const nowDateOnly = new Date(nowYear, nowMonth, nowDay).getTime();
        const apptDateOnly = new Date(apptYear, apptMonth, apptDay).getTime();

        if (apptDateOnly < nowDateOnly) return true;
        if (apptDateOnly > nowDateOnly) return false;

        if (!timeStr) {
            return false;
        }

        let hours = 0;
        let minutes = 0;
        const cleanTime = String(timeStr).trim().toUpperCase();
        
        const isPM = cleanTime.includes('PM');
        const isAM = cleanTime.includes('AM');
        const timeParts = cleanTime.replace(/[^\d:]/g, '').split(':');
        
        if (timeParts.length >= 1) {
            hours = parseInt(timeParts[0], 10) || 0;
            minutes = timeParts.length >= 2 ? (parseInt(timeParts[1], 10) || 0) : 0;
            
            if (isPM && hours < 12) {
                hours += 12;
            } else if (isAM && hours === 12) {
                hours = 0;
            }
        }

        const apptExactTime = new Date(nowYear, nowMonth, nowDay, hours, minutes, 0, 0).getTime();
        return apptExactTime <= now.getTime();
    };

    // Calculate Metrics
    const calculateMetrics = () => {
        const safeTimeline = Array.isArray(timeline) ? timeline : [];
        const appointments = safeTimeline.filter(t => t.type === 'appointment' || t.type === 'clinicalVisit') || [];
        const upcoming = safeTimeline.filter(t => {
            if (t.type !== 'appointment') return false;
            const status = (t.data?.status || '').toLowerCase();
            if (status !== 'pending' && status !== 'confirmed' && status !== 'scheduled') return false;
            const apptTime = t.data?.appointmentTime || t.data?.visitTime || t.data?.time || '';
            return !isAppointmentExpired(t.date, apptTime);
        });

        let totalPaid = 0;
        let pendingDues = 0;
        let totalBills = 0;

        safeTimeline.forEach(t => {
            const amt = Number(t.data?.amount || t.data?.totalAmount || t.data?.fee || 0);
            if (!amt) return;
            totalBills += amt;
            const pStatus = (t.data?.paymentStatus || t.data?.status || '').toLowerCase();
            if (pStatus === 'paid' || pStatus === 'completed') {
                totalPaid += amt;
            } else if (pStatus === 'pending' || pStatus === 'due') {
                pendingDues += amt;
            }
        });

        return {
            totalVisits: appointments.length,
            upcomingCount: upcoming.length,
            totalPaid,
            pendingDues,
            totalBills
        };
    };

    const handleDownloadPDF = () => {
        if (!patientData) return;
        const doc = new jsPDF();
        const fp = patientData.fertilityProfile || {};
        
        // Title banner
        doc.setFillColor(37, 99, 235);
        doc.rect(0, 0, 210, 42, 'F');
        doc.setFont("helvetica", "bold");
        doc.setFontSize(20);
        doc.setTextColor(255, 255, 255);
        doc.text("HOSPITAL PATIENT CLINICAL SUMMARY", 15, 26);

        // Demographics
        doc.setTextColor(15, 23, 42);
        doc.setFontSize(11);
        doc.setFont("helvetica", "bold");
        doc.text("Patient Name:", 15, 54);
        doc.setFont("helvetica", "normal");
        doc.text(patientData.name || '—', 50, 54);

        doc.setFont("helvetica", "bold");
        doc.text("MRN / Patient ID:", 15, 62);
        doc.setFont("helvetica", "normal");
        doc.text(patientData.patientId || '—', 50, 62);

        doc.setFont("helvetica", "bold");
        doc.text("Contact Phone:", 15, 70);
        doc.setFont("helvetica", "normal");
        doc.text(patientData.phone || '—', 50, 70);

        doc.setFont("helvetica", "bold");
        doc.text("Blood Group:", 115, 54);
        doc.setFont("helvetica", "normal");
        doc.text(patientData.bloodGroup || '—', 150, 54);

        doc.setFont("helvetica", "bold");
        doc.text("Gender / DOB:", 115, 62);
        doc.setFont("helvetica", "normal");
        const dobStr = patientData.dob ? new Date(patientData.dob).toLocaleDateString('en-IN') : '—';
        doc.text(`${patientData.gender || '—'} / ${dobStr}`, 150, 62);

        doc.setFont("helvetica", "bold");
        doc.text("Known Allergies:", 115, 70);
        doc.setFont("helvetica", "normal");
        doc.text(fp.allergies || 'None', 150, 70);

        // Vitals Section
        doc.setFillColor(248, 250, 252);
        doc.rect(15, 80, 180, 24, 'F');
        doc.setFont("helvetica", "bold");
        doc.setFontSize(10);
        doc.setTextColor(37, 99, 235);
        doc.text("LATEST RECORDED CLINICAL VITALS", 20, 88);
        doc.setTextColor(15, 23, 42);
        doc.setFont("helvetica", "normal");
        const vitals = fp.vitals || {};
        doc.text(`Weight: ${vitals.weight || '—'} kg`, 20, 97);
        doc.text(`Height: ${vitals.height || '—'} cm`, 65, 97);
        doc.text(`BP: ${vitals.bloodPressure || vitals.bp || '—'}`, 110, 97);
        doc.text(`Pulse: ${vitals.pulse || '—'} bpm`, 150, 97);

        // Timeline table
        const timelineRows = timeline.map(t => [
            new Date(t.date).toLocaleDateString('en-IN'),
            t.type.toUpperCase(),
            t.data?.doctorName || t.data?.doctorConsultation?.doctorId || 'Staff',
            t.summary?.primaryComplaint || t.data?.serviceName || t.data?.title || t.data?.testName || 'Clinical Event',
            t.data?.status || t.data?.paymentStatus || 'Recorded'
        ]);

        autoTable(doc, {
            startY: 112,
            head: [['Date', 'Event Type', 'Provider', 'Description / Diagnosis', 'Status']],
            body: timelineRows,
            theme: 'grid',
            headStyles: { fillColor: [37, 99, 235], textColor: [255, 255, 255] },
            styles: { fontSize: 9 }
        });

        doc.save(`Patient_Profile_${patientData.patientId || 'MRN'}.pdf`);
    };

    if (loading) {
        return (
            <div className="upp-container">
                <div className="upp-loading-screen">
                    <div className="upp-spinner"></div>
                    <p>Loading Patient Profile...</p>
                </div>
            </div>
        );
    }

    if (error || !patientData) {
        return (
            <div className="upp-container">
                <div className="upp-top-nav">
                    <button className="upp-back-btn" onClick={() => navigate(-1)}>
                        <FiArrowLeft /> Back
                    </button>
                </div>
                <div className="upp-empty-state" style={{ marginTop: '40px' }}>
                    <FiAlertCircle style={{ fontSize: '36px', color: 'var(--upp-danger)', marginBottom: '12px' }} />
                    <h3 style={{ margin: '0 0 8px 0' }}>Unable to access profile</h3>
                    <p style={{ margin: 0 }}>{error || 'Patient record could not be retrieved.'}</p>
                </div>
            </div>
        );
    }

    const initials = (patientData.name || 'P').split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
    const patientPhoto = patientData.avatar || patientData.profilePic || patientData.photo || patientData.image || patientData.userId?.avatar;

    // Compute age
    let ageText = 'N/A';
    const rawAge = patientData.age || patientData.fertilityProfile?.age;
    if (rawAge !== undefined && rawAge !== null && rawAge !== '') {
        ageText = `${rawAge} Years`;
    } else {
        const dobVal = patientData.dob || patientData.fertilityProfile?.dob;
        if (dobVal) {
            const diff = Date.now() - new Date(dobVal).getTime();
            const ageYears = Math.floor(diff / (1000 * 60 * 60 * 24 * 365.25));
            if (ageYears >= 0 && ageYears <= 120) ageText = `${ageYears} Years`;
        }
    }

    let fullAddress = patientData.address || '';
    const extraAddressParts = [
        patientData.city,
        patientData.state,
        patientData.pincode || patientData.zipCode
    ].map(s => String(s || '').trim()).filter(Boolean);

    if (fullAddress) {
        const lowerAddr = fullAddress.toLowerCase();
        const missing = extraAddressParts.filter(p => !lowerAddr.includes(p.toLowerCase()));
        if (missing.length > 0) {
            fullAddress = `${fullAddress}, ${missing.join(', ')}`;
        }
    } else {
        fullAddress = [patientData.houseNo, patientData.street, patientData.city, patientData.state, patientData.pincode || patientData.zipCode]
            .map(s => String(s || '').trim())
            .filter(Boolean)
            .join(', ');
    }

    const displayTimeline = timeline;
    const displayDocuments = documentList;
    const fp = patientData.fertilityProfile || {};
    const allergiesText = fp.allergies || '';
    const allergiesList = allergiesText ? allergiesText.split(',').map(a => a.trim()).filter(Boolean) : [];

    const metrics = calculateMetrics();

    // Categorized timeline data
    const upcomingAppointments = displayTimeline.filter(t => {
        if (t.type !== 'appointment') return false;
        const status = (t.data?.status || '').toLowerCase();
        if (status !== 'pending' && status !== 'confirmed' && status !== 'scheduled') return false;
        const apptTime = t.data?.appointmentTime || t.data?.visitTime || t.data?.time || '';
        return !isAppointmentExpired(t.date, apptTime);
    });

    const recentLabs = displayTimeline.filter(t => t.type === 'labReport');
    const medications = displayTimeline.filter(t => t.type === 'pharmacyOrder' || (t.type === 'clinicalVisit' && t.data?.prescriptions?.length > 0));
    const financialTransactions = displayTimeline.filter(t => t.data?.amount || t.data?.totalAmount || t.data?.fee);

    // Recent visits (last 5)
    const recentVisits = displayTimeline
        .filter(t => t.type === 'appointment' || t.type === 'clinicalVisit')
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .slice(0, 5);

    // Staff access check for Vial Management (Hospital Admin manages, Reception/Staff can view storage locations & time)
    const canViewVials = ['hospitaladmin', 'centraladmin', 'superadmin', 'reception', 'receptionist', 'doctor', 'clinicdoctor', 'clinic doctor', 'staff', 'frontdesk'].includes(userRole) || 
                         ['hospitaladmin', 'centraladmin', 'superadmin', 'reception', 'receptionist', 'doctor', 'clinicdoctor', 'clinic doctor', 'staff', 'frontdesk'].includes(dynRole) ||
                         ['hospitaladmin', 'centraladmin', 'superadmin', 'reception', 'receptionist', 'doctor', 'clinicdoctor', 'clinic doctor', 'staff', 'frontdesk'].includes(String(currentUser?.role || '').toLowerCase()) ||
                         ['hospitaladmin', 'centraladmin', 'superadmin', 'reception', 'receptionist', 'doctor', 'clinicdoctor', 'clinic doctor', 'staff', 'frontdesk'].includes(String(currentUser?._roleData?.name || '').toLowerCase()) ||
                         permissions.includes('reception_access') ||
                         permissions.includes('admin_manage_roles');

    const canVerifyInsurance = ['admin', 'hospitaladmin', 'centraladmin', 'superadmin', 'accountant', 'billing'].includes(userRole) ||
                               ['admin', 'hospitaladmin', 'centraladmin', 'superadmin', 'accountant', 'billing'].includes(dynRole) ||
                               permissions.includes('*') ||
                               permissions.includes('verify_insurance') ||
                               permissions.includes('billing_access');

    const refreshInsurancePolicies = async () => {
        const targetId = patientData?._id || patientId;
        if (!targetId) return;
        try {
            const res = await patientPolicyAPI.getPatientPolicies(targetId);
            if (res?.success) {
                setInsurancePolicies(res.policies || []);
            }
        } catch (err) {
            console.warn('Could not refresh insurance policies:', err?.message);
        }
    };

    // Tab definitions (Clean icons, no raw emojis, unified documents tab)
    const tabs = [
        { key: 'timeline', label: 'Timeline', icon: <FiClock />, count: displayTimeline?.length },
        { key: 'vaccinations', label: 'Immunization', icon: <FiShield /> },
        { key: 'ipdOrders', label: 'IPD Clinical Records', icon: <FiActivity /> },
        { key: 'familyHistory', label: 'Family Tree', icon: <FiUsers /> },
        { key: 'vitals', label: 'Vitals', icon: <FiHeart /> },
        { key: 'prescriptions', label: 'Prescriptions', icon: <FiFileText />, count: medications?.length },
        { key: 'notes', label: 'Notes', icon: <FiMessageSquare /> },
        ...(canViewVials ? [{ key: 'vialManagement', label: 'Vial Location', icon: <FiBox /> }] : []),
        { key: 'insurance', label: 'Insurance & Policies', icon: <FiShield />, count: insurancePolicies?.length },
        { key: 'packages', label: 'Packages', icon: <FiPackage />, count: assignedPackages?.length },
        { key: 'documents', label: 'Documents', icon: <FiFileText />, count: (displayDocuments?.length || 0) + (consentList?.length || 0) + (recentLabs?.length || 0) },
    ];

    // Gender display
    const genderDisplay = patientData.gender || patientData.fertilityProfile?.gender || 'N/A';

    // Helper to sanitize clinical notes (remove legacy concatenated payment proof/UPI strings)
    const cleanClinicalNotes = (notes) => {
        if (!notes || typeof notes !== 'string') return '';
        let cleaned = notes.trim();
        if (cleaned.includes('| Screenshot:') || cleaned.includes('| UPI:') || cleaned.includes('| Txn:') || cleaned.includes('| Card:') || cleaned.includes('| BankRef:') || cleaned.startsWith('Walk-in.')) {
            cleaned = cleaned.replace(/\|\s*(Screenshot|UPI|Txn|Card|BankRef):[^\n|]*/gi, '').trim();
            cleaned = cleaned.replace(/^Walk-in\.\s*Vitals:\s*[^.]*\.\s*Reason:\s*/gi, '').trim();
            if (cleaned === 'Walk-in created by reception' || cleaned === 'Walk-in.' || cleaned === 'Reason:' || cleaned === '') {
                return '';
            }
        }
        if (cleaned === 'Walk-in created by reception') return '';
        return cleaned;
    };

    return (
        <div className="upp-container">
            {/* ====== HEADER IDENTITY CARD (Clean Healthcare SaaS Banner) ====== */}
            <div className="upp-header-card">
                <div className="upp-identity-wrapper">
                    <div className="upp-avatar">
                        {patientPhoto ? (
                            <img 
                                src={patientPhoto} 
                                alt={patientData.name || 'Patient'} 
                                className="upp-avatar-img"
                                onError={(e) => {
                                    e.target.style.display = 'none';
                                    const fallback = e.target.parentElement?.querySelector('.upp-avatar-initials');
                                    if (fallback) fallback.style.display = 'flex';
                                }}
                            />
                        ) : null}
                        <span className="upp-avatar-initials" style={{ display: patientPhoto ? 'none' : 'flex' }}>
                            {initials}
                        </span>
                    </div>
                    <div className="upp-header-info">
                        <div className="upp-header-name-row">
                            <h1 className="upp-patient-display-name">{patientData.name}</h1>
                        </div>
                        {/* Row 1: Clinical Demographics (MRN, Age, Gender, Blood Group) */}
                        <div className="upp-header-tags upp-tags-row-primary">
                            <span className="upp-header-tag upp-tag-mrn">
                                <FiShield /> MRN: {patientData.patientId || patientData.mrn || 'N/A'}
                            </span>
                            <span className="upp-header-tag">
                                <FiCalendar /> {ageText}
                            </span>
                            <span className="upp-header-tag">
                                <FiUser /> {genderDisplay}
                            </span>
                        </div>

                        {/* Row 2: Contact (Phone, Email - Strictly Below Demographics) */}
                        {(patientData.phone || patientData.email) && (
                            <div className="upp-header-tags upp-tags-row-secondary">
                                {patientData.phone && (
                                    <span className="upp-header-tag upp-tag-phone" title="Phone">
                                        <FiPhone /> {patientData.phone}
                                    </span>
                                )}
                                {patientData.email && (
                                    <span className="upp-header-tag upp-tag-email" title="Email">
                                        <FiMail /> {patientData.email}
                                    </span>
                                )}
                            </div>
                        )}

                        {/* Row 3: Address & Location (Strictly Below Phone & Email) */}
                        {(fullAddress || patientData.city || allergiesList.length > 0) && (
                            <div className="upp-header-tags upp-tags-row-tertiary">
                                {(fullAddress || patientData.city) && (
                                    <span className="upp-header-tag upp-tag-location" title={`Address: ${fullAddress || patientData.city}`}>
                                        <FiMapPin style={{ flexShrink: 0, color: '#0284c7', fontSize: '13.5px' }} />
                                        <span className="upp-tag-location-text">{fullAddress || patientData.city}</span>
                                    </span>
                                )}
                                {allergiesList.length > 0 && (
                                    <span className="upp-header-tag upp-tag-allergy" title={`Allergies: ${allergiesList.join(', ')}`}>
                                        <FiAlertCircle /> Allergies: {allergiesList.join(', ')}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                </div>

                {/* Action Buttons (Stacked on Right: Back on top, Download PDF below) */}
                <div className="upp-header-actions">
                    <button 
                        className="upp-btn-action upp-btn-back" 
                        onClick={() => navigate(-1)} 
                        title="Back to Previous Page"
                    >
                        <FiArrowLeft /> Back
                    </button>
                    {isReception && (
                        <button 
                            className="upp-btn-action upp-btn-edit" 
                            onClick={() => navigate('/reception/dashboard?view=intake', { state: { patient: patientData, isEditingExisting: true } })} 
                            title="Edit Patient Demographics & Profile"
                        >
                            <FiEdit3 /> Edit Profile
                        </button>
                    )}
                    <button 
                        className="upp-btn-action upp-btn-download" 
                        onClick={handleDownloadPDF} 
                        title="Download Patient Profile PDF"
                    >
                        <FiDownload /> Download PDF
                    </button>
                </div>
            </div>

            {/* ====== 5 STATS CARDS ROW ====== */}
            <div className="upp-metrics">
                <div className="upp-metric-card">
                    <div className="upp-metric-icon-circle blue">
                        <FiCalendar />
                    </div>
                    <div className="upp-metric-info">
                        <span className="upp-metric-label" title="Total Appointments">Appointments</span>
                        <span className="upp-metric-val">{metrics.totalVisits}</span>
                    </div>
                </div>

                <div className="upp-metric-card">
                    <div className="upp-metric-icon-circle orange">
                        <FiClock />
                    </div>
                    <div className="upp-metric-info">
                        <span className="upp-metric-label">Upcoming</span>
                        <span className="upp-metric-val">{metrics.upcomingCount}</span>
                    </div>
                </div>

                <div className="upp-metric-card">
                    <div className="upp-metric-icon-circle emerald">
                        <FiFileText />
                    </div>
                    <div className="upp-metric-info">
                        <span className="upp-metric-label">Total Bills</span>
                        <span className="upp-metric-val">₹{metrics.totalBills.toLocaleString('en-IN')}</span>
                    </div>
                </div>

                <div className="upp-metric-card">
                    <div className="upp-metric-icon-circle red">
                        <FiAlertCircle />
                    </div>
                    <div className="upp-metric-info">
                        <span className="upp-metric-label">Outstanding</span>
                        <span className="upp-metric-val">₹{metrics.pendingDues.toLocaleString('en-IN')}</span>
                    </div>
                </div>

                <div className="upp-metric-card">
                    <div className="upp-metric-icon-circle teal">
                        <FiCheckCircle />
                    </div>
                    <div className="upp-metric-info">
                        <span className="upp-metric-label">Total Paid</span>
                        <span className="upp-metric-val">₹{metrics.totalPaid.toLocaleString('en-IN')}</span>
                    </div>
                </div>
            </div>

            {/* ====== ABDM M1 / M2 / M3 COLLAPSIBLE SECTION ====== */}
            {patientData?._id && (abhaVisible || m3HiuVisible || canManageHipCareContexts) && (
                <div className="upp-abdm-accordion">
                    <button
                        type="button"
                        className={`upp-abdm-accordion-header ${abdmExpanded ? 'expanded' : ''}`}
                        onClick={() => setAbdmExpanded(prev => !prev)}
                        aria-expanded={abdmExpanded}
                    >
                        <div className="upp-abdm-accordion-left">
                            <span className="upp-abdm-accordion-icon">
                                <FiShield size={18} />
                            </span>
                            <div>
                                <div className="upp-abdm-accordion-title">
                                    ABDM Health Integration (M1 • M2 • M3)
                                    <span className={`upp-abdm-status-pill ${patientData?.abdm?.abhaNumber ? 'linked' : 'unlinked'}`}>
                                        {patientData?.abdm?.abhaNumber ? 'ABHA Linked' : 'Not Linked'}
                                    </span>
                                </div>
                                <div className="upp-abdm-accordion-sub">
                                    {[
                                        abhaVisible && 'M1: ABHA / Verification',
                                        canManageHipCareContexts && 'M2: HIP Care Contexts',
                                        m3HiuVisible && 'M3: HIU Consent & Records'
                                    ].filter(Boolean).join(' • ')}
                                </div>
                            </div>
                        </div>
                        <span className="upp-abdm-chevron" aria-hidden="true">
                            {abdmExpanded ? <FiChevronUp size={20} /> : <FiChevronDown size={20} />}
                        </span>
                    </button>

                    {abdmExpanded && (
                        <div className="upp-abdm-accordion-body">
                            {abhaVisible && (
                                <AbdmSection 
                                    key={`abdm-${patientData._id}`}
                                    patient={patientData} 
                                    loadingStatus={abhaLoading}
                                    statusError={abhaError}
                                    onPatientUpdate={(updatedAbha) => {
                                        setAbhaError('');
                                        setPatientData(prev => ({
                                            ...prev,
                                            abdm: {
                                                ...(prev?.abdm || {}),
                                                ...updatedAbha
                                            }
                                        }));
                                        if (canAccessAbha && patientData?._id) {
                                            fetchAbhaStatus(patientData._id);
                                        }
                                    }} 
                                />
                            )}

                            {m3HiuVisible && (
                                <AbdmHiuDashboard key={`hiu-${patientData._id}`} patient={patientData} compact={true} />
                            )}

                            {canManageHipCareContexts && (
                                <HipCareContextPanel
                                    key={`hip-${patientData._id}`}
                                    patient={patientData}
                                    patientId={patientData._id}
                                    patientModel="User"
                                    timeline={timeline}
                                />
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* ====== TAB NAVIGATION ====== */}
            <div className="upp-tab-nav-wrapper">
                <div className="upp-tabs-bar">
                    <button
                        type="button"
                        className="upp-tab-scroll-btn"
                        onClick={() => scrollTabs('left')}
                        disabled={!tabScrollState.canLeft}
                        title="Scroll tabs left"
                        aria-label="Scroll tabs left"
                    >
                        ‹
                    </button>
                    <div
                        className="upp-tab-nav"
                        ref={tabNavRef}
                        onScroll={updateTabScrollState}
                    >
                        {tabs.map(tab => {
                            const isActive = activeTab === tab.key;
                            return (
                                <button
                                    key={tab.key}
                                    className={`upp-tab-btn ${isActive ? 'active' : ''}`}
                                    onClick={() => setActiveTab(tab.key)}
                                    type="button"
                                >
                                    <span className="upp-tab-icon">{tab.icon}</span>
                                    <span className="upp-tab-label">{tab.label}</span>
                                    {tab.count !== undefined && tab.count > 0 && (
                                        <span className={`upp-tab-counter ${isActive ? 'active' : ''}`}>
                                            {tab.count}
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                    <button
                        type="button"
                        className="upp-tab-scroll-btn"
                        onClick={() => scrollTabs('right')}
                        disabled={!tabScrollState.canRight}
                        title="Scroll tabs right"
                        aria-label="Scroll tabs right"
                    >
                        ›
                    </button>
                </div>
            </div>

            {/* ====== MAIN CONTENT ====== */}
            {activeTab === 'familyHistory' ? (
                <div className="upp-tab-content-wrapper">
                    <FamilyHealthTree patientId={patientData?._id || patientId} patientData={patientData} />
                </div>
            ) : activeTab === 'vaccinations' ? (
                <div className="upp-tab-content-wrapper">
                    <PatientVaccinationCard
                        patientId={patientData?._id || patientId}
                        patient={patientData}
                        compact={false}
                        canEdit={!isPatientPortalUser}
                    />
                </div>
            ) : activeTab === 'vialManagement' ? (
                <div className="upp-tab-content-wrapper">
                    <PatientVialsSection patientId={patientData?._id || patientId} patientData={patientData} />
                </div>
            ) : activeTab === 'ipdOrders' ? (
                <div className="upp-tab-content-wrapper">
                    <DoctorIPDOrdersPanel patientId={patientData?._id || patientId} patient={patientData} />
                </div>
            ) : activeTab === 'insurance' ? (
                <div className="upp-tab-content-wrapper">
                    <PatientPolicySection
                        mode="profile"
                        patientId={patientData?._id || patientId}
                        patientName={patientData?.name || ''}
                        policies={insurancePolicies}
                        onRefreshPolicies={refreshInsurancePolicies}
                        canVerify={canVerifyInsurance}
                        canEdit={isReception || canVerifyInsurance}
                    />
                </div>
            ) : activeTab === 'packages' ? (
                <div className="upp-tab-content-wrapper">
                    <div className="upp-section-card">
                        <div className="upp-section-header">
                            <h2 className="upp-section-title">
                                <FiPackage style={{ color: '#0d9488' }} /> Assigned Healthcare Packages
                            </h2>
                            <span className="upp-section-count">{assignedPackages.length} package(s)</span>
                        </div>
                        {packagesLoading ? (
                            <div className="upp-empty-state">Loading assigned packages...</div>
                        ) : assignedPackages.length === 0 ? (
                            <div className="upp-empty-state">No healthcare packages have been assigned to this patient yet.</div>
                        ) : (
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: '16px', width: '100%' }}>
                                {assignedPackages.map((pkg) => {
                                    const totalPayable = Number(pkg.totalPayable ?? ((Number(pkg.effectivePrice) || 0) + (Number(pkg.totalExtraCharges) || 0)));
                                    const paidAmt = pkg.paymentStatus === 'PAID' ? totalPayable : Math.min(totalPayable, Number(pkg.paidAmount) || 0);
                                    const dueAmt = Math.max(0, totalPayable - paidAmt);
                                    const payStatusLabel = dueAmt <= 0 && totalPayable > 0 ? 'Paid' : (paidAmt > 0 ? 'Partial' : 'Pending');
                                    const payBadgeStyle = payStatusLabel === 'Paid'
                                        ? { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' }
                                        : payStatusLabel === 'Partial'
                                            ? { background: '#fef3c7', color: '#b45309', border: '1px solid #fde68a' }
                                            : { background: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca' };
                                    const statusColor = pkg.status === 'ACTIVE'
                                        ? { background: '#f0fdfa', color: '#0d9488', border: '1px solid #99f6e4' }
                                        : pkg.status === 'COMPLETED'
                                            ? { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' }
                                            : { background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1' };

                                    return (
                                        <div
                                            key={pkg._id}
                                            style={{
                                                border: '1.5px solid #e2e8f0',
                                                borderRadius: '14px',
                                                padding: '16px 18px',
                                                background: '#ffffff',
                                                display: 'flex',
                                                flexDirection: 'column',
                                                gap: '12px',
                                                width: '100%',
                                                boxSizing: 'border-box'
                                            }}
                                        >
                                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px' }}>
                                                <div style={{ minWidth: 0 }}>
                                                    <div style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', lineHeight: 1.3 }}>{pkg.packageName}</div>
                                                    <div style={{ display: 'flex', gap: '6px', marginTop: '5px', flexWrap: 'wrap' }}>
                                                        {pkg.packageCode && (
                                                            <span style={{ fontSize: '11px', fontWeight: 700, background: '#eff6ff', color: '#1d4ed8', padding: '2px 8px', borderRadius: '6px' }}>
                                                                {pkg.packageCode}
                                                            </span>
                                                        )}
                                                        <span style={{ fontSize: '11px', fontWeight: 600, background: '#f0fdfa', color: '#0d9488', padding: '2px 8px', borderRadius: '6px' }}>
                                                            {pkg.packageCategory || 'General'}
                                                        </span>
                                                    </div>
                                                </div>
                                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                                                    <span style={{ ...statusColor, fontSize: '11px', fontWeight: 700, padding: '3px 9px', borderRadius: '999px', whiteSpace: 'nowrap' }}>
                                                        {pkg.status || 'ACTIVE'}
                                                    </span>
                                                    <span style={{ ...payBadgeStyle, fontSize: '11px', fontWeight: 700, padding: '3px 9px', borderRadius: '999px', whiteSpace: 'nowrap' }}>
                                                        {payStatusLabel}
                                                    </span>
                                                </div>
                                            </div>

                                            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(105px, auto) minmax(175px, 1fr) minmax(80px, auto)', gap: '12px', alignItems: 'center', background: '#f8fafc', padding: '11px 14px', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                                                <div>
                                                    <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600, textTransform: 'uppercase', marginBottom: '2px' }}>Total Amount</div>
                                                    <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap' }}>₹{totalPayable.toLocaleString('en-IN')}</div>
                                                </div>
                                                <div>
                                                    <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600, textTransform: 'uppercase', marginBottom: '2px' }}>Paid / Due</div>
                                                    <div style={{ fontSize: '13px', fontWeight: 700, color: dueAmt > 0 ? '#dc2626' : '#15803d', whiteSpace: 'nowrap' }}>
                                                        ₹{paidAmt.toLocaleString('en-IN')} / ₹{dueAmt.toLocaleString('en-IN')}
                                                    </div>
                                                </div>
                                                <div style={{ textAlign: 'right' }}>
                                                    <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600, textTransform: 'uppercase', marginBottom: '2px' }}>Validity</div>
                                                    <div style={{ fontSize: '13px', fontWeight: 700, color: '#334155', whiteSpace: 'nowrap' }}>{pkg.validityDays || 365} days</div>
                                                </div>
                                            </div>

                                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#64748b', flexWrap: 'wrap', gap: '6px' }}>
                                                <span>Assigned: <strong>{pkg.assignedDate ? new Date(pkg.assignedDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}</strong></span>
                                                <span>Valid Till: <strong>{pkg.expiryDate ? new Date(pkg.expiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}</strong></span>
                                            </div>

                                            <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: '8px' }}>
                                                <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569', textTransform: 'uppercase', marginBottom: '6px' }}>
                                                    Included Services ({pkg.snapshotServices?.length || 0})
                                                </div>
                                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                                                    {(pkg.snapshotServices || []).map((svc, idx) => (
                                                        <span
                                                            key={svc._id || idx}
                                                            style={{
                                                                fontSize: '11.5px',
                                                                padding: '3px 8px',
                                                                borderRadius: '6px',
                                                                background: '#f8fafc',
                                                                border: '1px solid #cbd5e1',
                                                                color: '#334155',
                                                                fontWeight: 500
                                                            }}
                                                        >
                                                            {svc.serviceName} ({svc.usedQuantity || 0}/{svc.includedQuantity === -1 ? '∞' : (svc.includedQuantity ?? 1)})
                                                        </span>
                                                    ))}
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </div>
            ) : (
                <div className="upp-main-layout">
                    {/* ---- LEFT PANEL ---- */}
                    <div className="upp-col-left">

                    {/* Timeline & Chronological Clinical History */}
                    {(activeTab === 'timeline' || activeTab === 'clinical') && (
                        <>
                            {/* Chronological Clinical Visit History */}
                            <div className="upp-section-card">
                                <div className="upp-section-header">
                                    <h2 className="upp-section-title">
                                        <FiActivity style={{ color: 'var(--upp-primary)' }} /> Chronological Clinical History & Visits
                                    </h2>
                                    <span className="upp-section-count">{displayTimeline.length} records</span>
                                </div>

                                {displayTimeline.length === 0 ? (
                                    <div className="upp-empty-state">
                                        No clinical visits or history recorded yet for the {departmentParam || 'Hospital'} department.
                                    </div>
                                ) : (
                                    <div className="upp-timeline">
                                        {displayTimeline.sort((a, b) => new Date(b.date) - new Date(a.date)).map((item, index) => {
                                            const calendarDateOnly = new Date(item.date || Date.now()).toLocaleDateString('en-IN', {
                                                day: '2-digit',
                                                month: 'short',
                                                year: 'numeric'
                                            });
                                            const exactTime = item.data?.appointmentTime || item.data?.visitTime || item.data?.time;
                                            const dateStr = exactTime ? `${calendarDateOnly} • ${exactTime}` : calendarDateOnly;
                                            const provider = item.data?.doctorName || item.data?.doctorConsultation?.doctorId || item.summary?.doctorSeen || 'Hospital Provider';
                                            let titleText = item.summary?.primaryComplaint || item.data?.serviceName || item.data?.title || item.data?.testName || 'Clinical Consult';
                                            let statusText = item.data?.status || item.data?.paymentStatus || 'Recorded';

                                            if (item.type === 'labReport') {
                                                titleText = `Diagnostic Lab Test${item.data?.testNames?.length > 0 ? ': ' + item.data.testNames.join(', ') : ''}`;
                                                statusText = item.data?.reportStatus === 'UPLOADED' ? 'Completed' : (item.data?.reportStatus || 'Pending');
                                            } else if (item.type === 'pharmacyOrder') {
                                                titleText = 'Pharmacy / Prescription Order';
                                            }

                                            const badgeClass = statusText.toLowerCase().includes('complete') || statusText.toLowerCase().includes('paid') || statusText.toLowerCase() === 'uploaded'
                                                ? 'upp-badge-completed'
                                                : statusText.toLowerCase().includes('confirm')
                                                ? 'upp-badge-confirmed'
                                                : statusText.toLowerCase().includes('cancel')
                                                ? 'upp-badge-cancelled'
                                                : 'upp-badge-pending';

                                            return (
                                                <div key={index} className="upp-timeline-item">
                                                    <div className="upp-tl-top">
                                                        <div className="upp-tl-meta">
                                                            <span className="upp-tl-date">{dateStr}</span>
                                                            <span className="upp-tl-doc">Provider: {provider}</span>
                                                        </div>
                                                        <span className={`upp-badge ${badgeClass}`}>{statusText}</span>
                                                    </div>

                                                    <div className="upp-tl-body">
                                                        <div className="upp-tl-field">
                                                            <span className="upp-tl-label">Clinical Description / Diagnosis</span>
                                                            <span className="upp-tl-value">{titleText}</span>
                                                        </div>

                                                        {item.summary?.outcome && item.summary.outcome !== 'Processing' && (
                                                            <div className="upp-tl-field">
                                                                <span className="upp-tl-label">Outcome / Assessment</span>
                                                                <span className="upp-tl-value">{item.summary.outcome}</span>
                                                            </div>
                                                        )}

                                                        {(() => {
                                                            const cleanedNotes = cleanClinicalNotes(item.data?.notes);
                                                            return cleanedNotes ? (
                                                                <div className="upp-tl-field">
                                                                    <span className="upp-tl-label">Clinical Notes</span>
                                                                    <span className="upp-tl-value">{cleanedNotes}</span>
                                                                </div>
                                                            ) : null;
                                                        })()}

                                                        {item.data?.vitals && Object.keys(item.data.vitals).length > 0 && (
                                                            <div className="upp-tl-vitals-grid">
                                                                {item.data.vitals.weight && <span className="upp-vital-pill">Wt: {item.data.vitals.weight} kg</span>}
                                                                {item.data.vitals.bp && <span className="upp-vital-pill">BP: {item.data.vitals.bp}</span>}
                                                                {item.data.vitals.pulse && <span className="upp-vital-pill">Pulse: {item.data.vitals.pulse} bpm</span>}
                                                                {item.data.vitals.temperature && <span className="upp-vital-pill">Temp: {item.data.vitals.temperature}°F</span>}
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>

                            {/* Child Immunization & Vaccination Summary Card */}
                            <PatientVaccinationCard
                                patientId={patientData?._id || patientId}
                                patient={patientData}
                                compact={true}
                                canEdit={!isPatientPortalUser}
                                onOpenFullTab={() => setActiveTab('vaccinations')}
                            />

                            {/* Upcoming Appointments Section */}
                            <div className="upp-section-card">
                                <div className="upp-section-header">
                                    <h3 className="upp-section-title">
                                        <FiCalendar style={{ color: '#0ea5e9' }} /> Upcoming Appointments
                                    </h3>
                                    <button className="upp-view-all-btn">View All</button>
                                </div>
                                {upcomingAppointments.length === 0 ? (
                                    <div className="upp-empty-state">
                                        <div className="upp-empty-state-icon">📅</div>
                                        <strong>No upcoming appointments</strong>
                                        <span>Schedule a new appointment</span>
                                        {isReception && (
                                            <button 
                                                className="upp-upload-btn" 
                                                style={{ margin: '10px auto 0', background: '#22c55e', color: '#fff', borderColor: '#22c55e' }}
                                                onClick={() => navigate('/reception/dashboard?view=rebook', { state: { patient: patientData, isEditingExisting: false } })}
                                            >
                                                <FiCalendar /> Book Appointment
                                            </button>
                                        )}
                                    </div>
                                ) : (
                                    <div className="upp-list-items">
                                        {upcomingAppointments.map((appt, i) => (
                                            <div key={i} className="upp-list-card">
                                                <div className="upp-list-info">
                                                    <span className="upp-list-title">{appt.data?.serviceName || 'Hospital Visit'}</span>
                                                    <span className="upp-list-sub">
                                                        {new Date(appt.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })} • {appt.data?.appointmentTime || appt.data?.visitTime || appt.data?.time || 'Scheduled'} with {appt.data?.doctorName || 'Doctor'}
                                                    </span>
                                                </div>
                                                <div className="upp-list-action">
                                                    <span className="upp-badge upp-badge-confirmed">{appt.data?.status || 'Confirmed'}</span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Recent Prescriptions Section */}
                            <div className="upp-section-card">
                                <div className="upp-section-header">
                                    <h3 className="upp-section-title">
                                        <FiFileText style={{ color: '#8b5cf6' }} /> Recent Prescriptions
                                    </h3>
                                    <button className="upp-view-all-btn" onClick={() => setActiveTab('prescriptions')}>View All</button>
                                </div>
                                {medications.length === 0 ? (
                                    <div className="upp-empty-state">
                                        <div className="upp-empty-state-icon">💊</div>
                                        <strong>No prescriptions found</strong>
                                        <span>Prescriptions will appear here</span>
                                    </div>
                                ) : (
                                    <div className="upp-list-items">
                                        {medications.slice(0, 5).map((med, i) => {
                                            const title = med.data?.medicineName || (med.data?.items ? `${med.data.items.length} Pharmacy Items` : 'Clinical Prescription');
                                            return (
                                                <div key={i} className="upp-list-card">
                                                    <div className="upp-list-info">
                                                        <span className="upp-list-title">{title}</span>
                                                        <span className="upp-list-sub">{new Date(med.date).toLocaleDateString('en-IN')} • {med.data?.dosage || med.data?.status || 'Dispensed'}</span>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        </>
                    )}

                    {/* Vitals Tab */}
                    {activeTab === 'vitals' && (
                        <div className="upp-section-card">
                            <div className="upp-section-header">
                                <h2 className="upp-section-title">
                                    <FaHeartbeat style={{ color: '#ef4444' }} /> Patient Vitals
                                </h2>
                                {isNurse && (
                                    <button 
                                        type="button"
                                        className="upp-btn-action upp-btn-edit"
                                        onClick={() => setShowVitalsForm(!showVitalsForm)}
                                        style={{ fontSize: '12.5px', padding: '6px 14px' }}
                                    >
                                        <FiPlus /> {showVitalsForm ? 'Hide Form' : 'Record Vitals'}
                                    </button>
                                )}
                            </div>

                            {/* Vitals Entry Form — strictly restricted to Nurses */}
                            {isNurse && showVitalsForm && (
                                <form onSubmit={handleSaveVitals} className="upp-vitals-form-box">
                                    <div className="upp-vitals-form-title">
                                        <span>🩺 Record New Patient Vitals</span>
                                        {vitalsForm.bmi && (
                                            <span className="upp-vital-pill" style={{ background: '#dbeafe', color: '#1e40af', fontWeight: '700' }}>
                                                Calculated BMI: {vitalsForm.bmi}
                                            </span>
                                        )}
                                    </div>
                                    <div className="upp-vitals-inputs-grid">
                                        <div className="upp-vital-input-wrap">
                                            <label>Weight (kg)</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="number" 
                                                    step="0.1"
                                                    placeholder="e.g. 68.5"
                                                    value={vitalsForm.weight}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, weight: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">kg</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap">
                                            <label>Height (cm)</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="number" 
                                                    step="0.1"
                                                    placeholder="e.g. 170"
                                                    value={vitalsForm.height}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, height: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">cm</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap">
                                            <label>Blood Pressure (BP)</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="text" 
                                                    placeholder="e.g. 120/80"
                                                    value={vitalsForm.bloodPressure}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, bloodPressure: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">mmHg</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap">
                                            <label>Pulse Rate</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="number" 
                                                    placeholder="e.g. 74"
                                                    value={vitalsForm.pulse}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, pulse: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">bpm</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap">
                                            <label>Body Temperature</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="number" 
                                                    step="0.1"
                                                    placeholder="e.g. 98.4"
                                                    value={vitalsForm.temperature}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, temperature: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">°F</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap">
                                            <label>SpO2 (Oxygen)</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="number" 
                                                    placeholder="e.g. 98"
                                                    value={vitalsForm.spo2}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, spo2: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">%</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap">
                                            <label>Respiratory Rate</label>
                                            <div className="upp-vital-input-with-icon">
                                                <input 
                                                    type="number" 
                                                    placeholder="e.g. 18"
                                                    value={vitalsForm.respiratoryRate}
                                                    onChange={e => setVitalsForm({ ...vitalsForm, respiratoryRate: e.target.value })}
                                                />
                                                <span className="upp-vital-unit">bpm</span>
                                            </div>
                                        </div>

                                        <div className="upp-vital-input-wrap" style={{ gridColumn: '1 / -1' }}>
                                            <label>Clinical Notes / Triage Observations</label>
                                            <input 
                                                type="text" 
                                                placeholder="e.g. Patient feels comfortable, vitals stable..."
                                                value={vitalsForm.notes}
                                                onChange={e => setVitalsForm({ ...vitalsForm, notes: e.target.value })}
                                            />
                                        </div>
                                    </div>

                                    <div className="upp-vitals-form-actions">
                                        <button 
                                            type="submit" 
                                            className="upp-btn-save-vitals" 
                                            disabled={savingVitals}
                                        >
                                            <FiCheckCircle /> {savingVitals ? 'Saving Vitals...' : 'Save Patient Vitals'}
                                        </button>
                                        <button 
                                            type="button" 
                                            className="upp-btn-action"
                                            onClick={() => setVitalsForm({ weight: '', height: '', bmi: '', bloodPressure: '', pulse: '', temperature: '', spo2: '', respiratoryRate: '', notes: '' })}
                                            style={{ background: '#f1f5f9', color: '#475569' }}
                                        >
                                            Clear
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Current / Active Vitals Display */}
                            {(() => {
                                const currentV = patientData?.fertilityProfile?.vitals || patientData?.vitals || {};
                                const hasAnyCurrent = Object.values(currentV).some(v => v !== '' && v !== null && v !== undefined);
                                if (!hasAnyCurrent) return null;
                                return (
                                    <div className="upp-current-vitals-summary">
                                        <h4 style={{ fontSize: '13px', fontWeight: '700', color: '#334155', margin: '0 0 10px 0' }}>
                                            📊 Most Recent Recorded Vitals
                                            {currentV.lastRecorded && (
                                                <span style={{ fontWeight: '500', fontSize: '11.5px', color: '#64748b', marginLeft: '8px' }}>
                                                    ({new Date(currentV.lastRecorded).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })})
                                                </span>
                                            )}
                                            {currentV.recordedByName && (
                                                <span style={{ fontWeight: '500', fontSize: '11.5px', color: '#0f766e', marginLeft: '8px' }}>
                                                    • Recorded by {currentV.recordedByName}
                                                </span>
                                            )}
                                        </h4>
                                        <div className="upp-tl-vitals-grid">
                                            {currentV.weight && <span className="upp-vital-pill">Weight: <strong>{currentV.weight} kg</strong></span>}
                                            {currentV.height && <span className="upp-vital-pill">Height: <strong>{currentV.height} cm</strong></span>}
                                            {currentV.bmi && <span className="upp-vital-pill">BMI: <strong>{currentV.bmi}</strong></span>}
                                            {(currentV.bloodPressure || currentV.bp) && <span className="upp-vital-pill">BP: <strong>{currentV.bloodPressure || currentV.bp}</strong></span>}
                                            {currentV.pulse && <span className="upp-vital-pill">Pulse: <strong>{currentV.pulse} bpm</strong></span>}
                                            {currentV.temperature && <span className="upp-vital-pill">Temp: <strong>{currentV.temperature}°F</strong></span>}
                                            {currentV.spo2 && <span className="upp-vital-pill">SpO2: <strong>{currentV.spo2}%</strong></span>}
                                            {(currentV.respiratoryRate || currentV.rr) && <span className="upp-vital-pill">RR: <strong>{currentV.respiratoryRate || currentV.rr} /min</strong></span>}
                                        </div>
                                        {currentV.notes && (
                                            <div style={{ marginTop: '8px', fontSize: '12px', color: '#475569' }}>
                                                Observations: {currentV.notes}
                                            </div>
                                        )}
                                    </div>
                                );
                            })()}

                            {/* Chronological Vitals History */}
                            <div style={{ marginTop: '20px' }}>
                                <h4 style={{ fontSize: '13.5px', fontWeight: '700', color: '#1e293b', margin: '0 0 12px 0' }}>
                                    📅 Vitals History Timeline
                                </h4>
                                {(() => {
                                    const profileVitalsHist = (Array.isArray(patientData?.fertilityProfile?.vitalsHistory) ? patientData.fertilityProfile.vitalsHistory : []).map((v) => ({
                                        date: v.recordedAt || v.lastRecorded,
                                        recordedByName: v.recordedByName || '',
                                        data: { vitals: v }
                                    }));
                                    const timelineVitalsHist = displayTimeline.filter(t => t.data?.vitals && Object.keys(t.data.vitals).length > 0);
                                    const vitalsHistory = [...profileVitalsHist, ...timelineVitalsHist];
                                    if (vitalsHistory.length === 0) {
                                        return <div className="upp-empty-state">{isNurse ? 'No previous vitals recordings found. Use the form above to record vitals.' : 'No nurse-recorded vitals found yet.'}</div>;
                                    }
                                    return (
                                        <div className="upp-timeline">
                                            {vitalsHistory.sort((a, b) => new Date(b.date) - new Date(a.date)).map((item, i) => (
                                                <div key={i} className="upp-timeline-item" style={{ borderLeftColor: '#ef4444' }}>
                                                    <div className="upp-tl-top">
                                                        <span className="upp-tl-date">
                                                            {new Date(item.date).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
                                                            {item.recordedByName ? ` · Recorded by ${item.recordedByName}` : ''}
                                                        </span>
                                                    </div>
                                                    <div className="upp-tl-vitals-grid">
                                                        {item.data.vitals.weight && <span className="upp-vital-pill">Weight: {item.data.vitals.weight} kg</span>}
                                                        {item.data.vitals.height && <span className="upp-vital-pill">Height: {item.data.vitals.height} cm</span>}
                                                        {(item.data.vitals.bp || item.data.vitals.bloodPressure) && <span className="upp-vital-pill">BP: {item.data.vitals.bp || item.data.vitals.bloodPressure}</span>}
                                                        {item.data.vitals.pulse && <span className="upp-vital-pill">Pulse: {item.data.vitals.pulse} bpm</span>}
                                                        {item.data.vitals.temperature && <span className="upp-vital-pill">Temp: {item.data.vitals.temperature}°F</span>}
                                                        {item.data.vitals.spo2 && <span className="upp-vital-pill">SpO2: {item.data.vitals.spo2}%</span>}
                                                        {(item.data.vitals.respiratoryRate || item.data.vitals.rr) && <span className="upp-vital-pill">RR: {item.data.vitals.respiratoryRate || item.data.vitals.rr} /min</span>}
                                                        {item.data.vitals.bmi && <span className="upp-vital-pill">BMI: {item.data.vitals.bmi}</span>}
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    );
                                })()}
                            </div>
                        </div>
                    )}

                    {/* Prescriptions Tab */}
                    {activeTab === 'prescriptions' && (
                        <div className="upp-section-card">
                            <div className="upp-section-header">
                                <h2 className="upp-section-title">
                                    <FiPlus style={{ color: '#10b981' }} /> Medications & Prescriptions
                                </h2>
                                <span className="upp-section-count">{medications.length}</span>
                            </div>
                            {medications.length === 0 ? (
                                <div className="upp-empty-state">No medications or prescriptions found.</div>
                            ) : (
                                <div className="upp-list-items">
                                    {medications.map((med, i) => {
                                        const title = med.data?.medicineName || (med.data?.items ? `${med.data.items.length} Pharmacy Items` : 'Clinical Prescription');
                                        return (
                                            <div key={i} className="upp-list-card">
                                                <div className="upp-list-info">
                                                    <span className="upp-list-title">{title}</span>
                                                    <span className="upp-list-sub">{new Date(med.date).toLocaleDateString('en-IN')} • {med.data?.dosage || med.data?.status || 'Dispensed'}</span>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    )}



                    {/* Notes Tab */}
                    {activeTab === 'notes' && (
                        <div className="upp-section-card">
                            <div className="upp-section-header">
                                <h2 className="upp-section-title">
                                    <FiMessageSquare style={{ color: '#f59e0b' }} /> Clinical Notes
                                </h2>
                            </div>
                            {(() => {
                                const notesItems = displayTimeline.filter(t => t.data?.notes);
                                if (notesItems.length === 0) {
                                    return <div className="upp-empty-state">No clinical notes recorded.</div>;
                                }
                                return (
                                    <div className="upp-list-items">
                                        {notesItems.sort((a, b) => new Date(b.date) - new Date(a.date)).map((item, i) => (
                                            <div key={i} className="upp-list-card" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
                                                <span className="upp-list-sub">{new Date(item.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })} • {item.data?.doctorName || 'Provider'}</span>
                                                <span style={{ fontSize: '13px', color: 'var(--upp-text-secondary)', lineHeight: '1.5', marginTop: '4px' }}>{item.data.notes}</span>
                                            </div>
                                        ))}
                                    </div>
                                );
                            })()}
                        </div>
                    )}

                    {/* Documents Tab (Unified: Consents, Lab Reports, Uploaded Files) */}
                    {(activeTab === 'documents' || activeTab === 'reports') && (
                        <>
                            {/* Consent Forms */}
                            <div className="upp-section-card">
                                <div className="upp-section-header">
                                    <h3 className="upp-section-title">
                                        <FiShield style={{ color: '#f59e0b' }} /> Consent Forms
                                    </h3>
                                    <span className="upp-section-count">{consentList.length}</span>
                                </div>

                                {consentList.length === 0 ? (
                                    <div className="upp-empty-state">No consent forms uploaded yet.</div>
                                ) : (
                                    <div className="upp-list-items">
                                        {consentList.map((c, i) => (
                                            <div key={i} className="upp-list-card">
                                                <div className="upp-list-info">
                                                    <span className="upp-list-title">
                                                        {c.procedureName || c.title || c.fileName || `Consent Form #${i + 1}`}
                                                    </span>
                                                    <span className="upp-list-sub">
                                                        {c.uploadedAt ? new Date(c.uploadedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Saved'}
                                                        {c.doctorName ? ` • Dr. ${c.doctorName.replace(/^Dr\.\s*/i, '')}` : ''}
                                                        {c.witnessName ? ` • Signatory: ${c.witnessName} (${c.witnessRelation || 'Self'})` : ''}
                                                    </span>
                                                </div>
                                                <div className="upp-list-action">
                                                    {c.url && (
                                                        <>
                                                            <a href={c.url} target="_blank" rel="noopener noreferrer" className="upp-icon-btn" title="View">
                                                                <FiEye />
                                                            </a>
                                                            <a href={c.url} download target="_blank" rel="noopener noreferrer" className="upp-icon-btn upp-icon-btn-download" title="Download">
                                                                <FiDownload />
                                                            </a>
                                                        </>
                                                    )}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Lab & Diagnostic Reports */}
                            <div className="upp-section-card">
                                <div className="upp-section-header">
                                    <h3 className="upp-section-title">
                                        <FiFileText style={{ color: '#8b5cf6' }} /> Lab Reports
                                    </h3>
                                    <span className="upp-section-count">{recentLabs.length}</span>
                                </div>
                                {recentLabs.length === 0 ? (
                                    <div className="upp-empty-state">No lab reports found.</div>
                                ) : (
                                    <div className="upp-list-items">
                                        {recentLabs.map((lab, i) => (
                                            <div key={i} className="upp-list-card">
                                                <div className="upp-list-info">
                                                    <span className="upp-list-title">{lab.data?.testName || lab.data?.reportName || (lab.data?.testNames?.join(', ')) || 'Diagnostic Lab Test'}</span>
                                                    <span className="upp-list-sub">{new Date(lab.date).toLocaleDateString('en-IN')} • {lab.data?.reportStatus === 'UPLOADED' ? 'Completed' : (lab.data?.reportStatus || 'Pending')}</span>
                                                </div>
                                                {(lab.data?.reportFile?.url || lab.data?.fileUrl) && (
                                                    <div className="upp-list-action">
                                                        <a href={lab.data?.reportFile?.url || lab.data?.fileUrl} target="_blank" rel="noopener noreferrer" className="upp-icon-btn" title="View">
                                                            <FiEye />
                                                        </a>
                                                        <a href={lab.data?.reportFile?.url || lab.data?.fileUrl} download target="_blank" rel="noopener noreferrer" className="upp-icon-btn upp-icon-btn-download" title="Download">
                                                            <FiDownload />
                                                        </a>
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Uploaded Documents */}
                            <div className="upp-section-card">
                                <div className="upp-section-header">
                                    <h3 className="upp-section-title">
                                        <FiFolder style={{ color: '#6366f1' }} /> Uploaded Clinical Documents
                                    </h3>
                                    <span className="upp-section-count">{displayDocuments.length}</span>
                                </div>

                                {displayDocuments.length === 0 ? (
                                    <div className="upp-empty-state">No uploaded documents found.</div>
                                ) : (
                                    <div className="upp-list-items">
                                        {displayDocuments.map((doc, i) => (
                                            <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                                                <div className="upp-list-card">
                                                    <div className="upp-list-info">
                                                        <span className="upp-list-title">{doc.fileName || 'Hospital Document'}</span>
                                                        <span className="upp-list-sub">{doc.docType || 'General'} • {doc.uploadedAt ? new Date(doc.uploadedAt).toLocaleDateString('en-IN') : 'Saved'}</span>
                                                    </div>
                                                    <div className="upp-list-action">
                                                        {doc.url && (
                                                            <>
                                                                <a href={doc.url} target="_blank" rel="noopener noreferrer" className="upp-icon-btn" title="View">
                                                                    <FiEye />
                                                                </a>
                                                                <a href={doc.url} download target="_blank" rel="noopener noreferrer" className="upp-icon-btn upp-icon-btn-download" title="Download">
                                                                    <FiDownload />
                                                                </a>
                                                            </>
                                                        )}
                                                        <button type="button" onClick={() => handleDeleteDocument(i, doc)} className="upp-icon-btn upp-icon-btn-danger" title="Delete">
                                                            <FiTrash2 />
                                                        </button>
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        </>
                    )}
                    </div>
                </div>
            )}

        </div>
    );
};

const UnifiedPatientProfile = () => {
    const location = useLocation();
    const { id: patientId } = useParams();
    const [detectedClinicPatient, setDetectedClinicPatient] = useState(false);

    useEffect(() => {
        setDetectedClinicPatient(false);
    }, [patientId]);

    let currentUser = {};
    try {
        currentUser = safeReadStorageJson('user', {});
    } catch {
        currentUser = {};
    }
    const roleStr = String(currentUser.role || '').toLowerCase();
    const dynRoleStr = String(currentUser._roleData?.name || '').toLowerCase();
    const isClinicTenantUser = (
        currentUser.clinicType === 'clinic' ||
        currentUser.subscriptionPlan === 'starter' ||
        roleStr === 'clinic doctor' ||
        dynRoleStr === 'clinic doctor' ||
        Boolean(location.state?.isClinicPatient)
    );

    if (isClinicTenantUser || detectedClinicPatient) {
        return <ClinicPatientProfile />;
    }

    return <HospitalPatientProfileContent onDetectedClinicPatient={() => setDetectedClinicPatient(true)} />;
};

export default UnifiedPatientProfile;
