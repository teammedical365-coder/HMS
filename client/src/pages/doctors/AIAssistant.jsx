import React, { useState, useEffect, useRef } from 'react';
import {
    FiSearch, FiFileText, FiImage, FiPaperclip, FiMic,
    FiSend, FiAlertCircle, FiTrash2, FiPlus, FiClock,
    FiCheck, FiX, FiEye, FiExternalLink, FiChevronRight,
    FiActivity, FiLayers, FiMessageSquare
} from 'react-icons/fi';
import { useLocation, useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import toast from 'react-hot-toast';
import { reportAPI, patientAPI, doctorAPI, aiWalletAPI } from '../../utils/api';
import socket from '../../utils/socket';
import AIResponseRenderer from '../../components/AIResponseRenderer';
import './AIAssistant.css';

// ── AI Tokens & Status Helpers ──
const DEFAULT_TOKEN_BUDGET = 100000;

const formatTokens = (amount) => {
    const num = Math.max(0, Math.round(Number(amount) || 0));
    return `${num.toLocaleString('en-IN')} Tokens`;
};

const getTokenHealthInfo = (pctRemaining, remainingTokens, isTokenActive) => {
    if (!isTokenActive) {
        return { label: 'Deactivated', color: '#dc2626', barColor: '#dc2626', bgColor: '#fee2e2', borderColor: '#fecaca' };
    }
    if (remainingTokens <= 0) {
        return { label: 'Exhausted', color: '#dc2626', barColor: '#dc2626', bgColor: '#fee2e2', borderColor: '#fecaca' };
    }
    if (pctRemaining >= 50) {
        return { label: 'Active • Healthy', color: '#15803d', barColor: '#16a34a', bgColor: '#dcfce7', borderColor: '#bbf7d0' };
    }
    if (pctRemaining >= 20) {
        return { label: 'Low', color: '#b45309', barColor: '#f59e0b', bgColor: '#fef3c7', borderColor: '#fde68a' };
    }
    return { label: 'Critical', color: '#dc2626', barColor: '#dc2626', bgColor: '#fee2e2', borderColor: '#fecaca' };
};

const isImageMime = (mime, url = '') => {
    if (mime && mime.startsWith('image/')) return true;
    if (url && (url.endsWith('.jpg') || url.endsWith('.jpeg') || url.endsWith('.png') || url.endsWith('.webp'))) return true;
    return false;
};

const isPdfMime = (mime, url = '') => {
    if (mime === 'application/pdf') return true;
    if (url && url.endsWith('.pdf')) return true;
    return false;
};

const stripJsonCodeFences = (raw) =>
    String(raw || '')
        .replace(/^\uFEFF/, '')
        .replace(/```(?:json)?\s*/gi, '')
        .replace(/```/g, '')
        .trim();

const tryParseJsonSafe = (text) => {
    const cleaned = stripJsonCodeFences(text);
    if (!cleaned.startsWith('{')) return null;
    try {
        const parsed = JSON.parse(cleaned);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        const lastBrace = cleaned.lastIndexOf('}');
        if (lastBrace > 0) {
            try {
                const parsed = JSON.parse(cleaned.slice(0, lastBrace + 1));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
            } catch {
                // fall through to safe partial string extraction
            }
        }
        // Recover readable OverallSummary if truncated mid-JSON (never dump raw JSON)
        const summaryMatch = cleaned.match(/"OverallSummary"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/);
        if (summaryMatch && summaryMatch[1]) {
            const unescaped = summaryMatch[1]
                .replace(/\\"/g, '"')
                .replace(/\\n/g, '\n')
                .trim();
            return unescaped ? { OverallSummary: unescaped } : null;
        }
        return null;
    }
};

const pickObjectField = (obj, candidateKeys) => {
    if (!obj || typeof obj !== 'object') return undefined;
    const lowerMap = new Map(Object.keys(obj).map(k => [k.toLowerCase(), obj[k]]));
    for (const key of candidateKeys) {
        if (obj[key] !== undefined && obj[key] !== null) return obj[key];
        const lowerHit = lowerMap.get(key.toLowerCase());
        if (lowerHit !== undefined && lowerHit !== null) return lowerHit;
    }
    return undefined;
};

const formatSummaryPayload = (rawSummary, fallbackSuggestions = []) => {
    let s = rawSummary;
    if (typeof s === 'string') {
        const cleaned = stripJsonCodeFences(s);
        if (cleaned.startsWith('{')) {
            const recovered = tryParseJsonSafe(cleaned);
            if (recovered) {
                s = recovered;
            } else {
                return {
                    formattedMd: 'Summary response could not be formatted cleanly. Please click **Generate Summary** to regenerate.',
                    suggestions: Array.isArray(fallbackSuggestions) ? fallbackSuggestions : []
                };
            }
        } else {
            return {
                formattedMd: cleaned,
                suggestions: Array.isArray(fallbackSuggestions) ? fallbackSuggestions : []
            };
        }
    }

    if (!s || typeof s !== 'object') {
        return {
            formattedMd: 'Summary could not be generated for this report.',
            suggestions: []
        };
    }

    // Unwrap nested raw JSON if OverallSummary itself held a serialized JSON object
    const rawOverallField = pickObjectField(s, ['OverallSummary', 'overallSummary', 'summary', 'clinicalSummary']);
    if (typeof rawOverallField === 'string' && stripJsonCodeFences(rawOverallField).startsWith('{')) {
        const inner = tryParseJsonSafe(rawOverallField);
        if (inner) {
            s = { ...s, ...inner };
        }
    }

    const reportType = pickObjectField(s, ['ReportType', 'reportType', 'DocumentType', 'documentType']);
    const overallSummary = pickObjectField(s, ['OverallSummary', 'overallSummary', 'summary', 'clinicalSummary']);
    const importantFindings = pickObjectField(s, ['ImportantFindings', 'importantFindings', 'KeyFindings', 'keyFindings', 'findings']);
    const abnormalValues = pickObjectField(s, ['AbnormalValues', 'abnormalValues', 'AbnormalParameters', 'abnormalParameters', 'abnormalResults']);
    const visibleObservations = pickObjectField(s, ['VisibleObservations', 'visibleObservations', 'observations']);
    const notableFindings = pickObjectField(s, ['NotableFindings', 'notableFindings']);
    const rawObjSuggestions = pickObjectField(s, ['ReportBasedSuggestions', 'reportBasedSuggestions', 'suggestions', 'ReportSuggestions', 'clinicalSuggestions']);

    let formattedMd = '';
    if (reportType && typeof reportType === 'string' && !/^unknown$/i.test(reportType.trim())) {
        formattedMd += `**Report Type:** ${reportType.trim()}\n\n`;
    }
    if (overallSummary && typeof overallSummary === 'string' && !stripJsonCodeFences(overallSummary).startsWith('{')) {
        formattedMd += `${overallSummary.trim()}\n\n`;
    }
    if (Array.isArray(importantFindings) && importantFindings.length > 0) {
        formattedMd += `### Key Findings\n` + importantFindings.map(item => `- ${typeof item === 'string' ? item : (item?.finding || item?.description || JSON.stringify(item))}`).join('\n') + `\n\n`;
    }
    if (Array.isArray(abnormalValues) && abnormalValues.length > 0) {
        const hasStructuredObjects = abnormalValues.some(item => item && typeof item === 'object');
        if (hasStructuredObjects) {
            const tableRows = abnormalValues.map(item => {
                if (typeof item === 'string') {
                    return `| ${item.replace(/\|/g, '/')} | - | - | Abnormal |`;
                }
                const param = String(item.parameter || item.Parameter || item.name || item.Name || item.test || 'Parameter').replace(/\|/g, '/').trim();
                const val = [item.value ?? item.Value ?? item.result ?? '', item.unit ?? item.Unit ?? ''].filter(Boolean).join(' ').replace(/\|/g, '/').trim() || '-';
                const ref = String(item.referenceRange || item.ReferenceRange || item.refRange || item.normalRange || item.range || '-').replace(/\|/g, '/').trim();
                const status = String(item.status || item.Status || item.severity || item.flag || 'Abnormal').replace(/\|/g, '/').trim();
                return `| **${param}** | ${val} | ${ref} | ${status} |`;
            });
            formattedMd += `### Abnormal Parameters\n| Parameter | Value | Reference Range | Status |\n| --- | --- | --- | --- |\n${tableRows.join('\n')}\n\n`;
        } else {
            formattedMd += `### Abnormal Parameters\n` + abnormalValues.map(item => `- ${String(item)}`).join('\n') + `\n\n`;
        }
    }
    if (Array.isArray(visibleObservations) && visibleObservations.length > 0) {
        formattedMd += `### Observations\n` + visibleObservations.map(item => `- ${typeof item === 'string' ? item : JSON.stringify(item)}`).join('\n') + `\n\n`;
    }
    if ((!Array.isArray(importantFindings) || importantFindings.length === 0) && Array.isArray(notableFindings) && notableFindings.length > 0) {
        formattedMd += `### Notable Findings\n` + notableFindings.map(item => `- ${typeof item === 'string' ? item : JSON.stringify(item)}`).join('\n') + `\n\n`;
    }

    if (!formattedMd.trim()) {
        formattedMd = 'Clinical report analyzed. See **Report-Based Suggestions** below or regenerate if details appear incomplete.';
    }

    const suggestionsSource = Array.isArray(fallbackSuggestions) && fallbackSuggestions.length > 0
        ? fallbackSuggestions
        : (Array.isArray(rawObjSuggestions) ? rawObjSuggestions : []);

    const cleanSuggestions = suggestionsSource
        .filter(item => item && typeof item === 'object')
        .map(item => ({
            finding: String(item.finding || item.Finding || item.name || item.Name || item.parameter || '').trim(),
            suggestedStep: String(item.suggestedStep || item.SuggestedStep || item.SuggestedNextStep || item.suggested_step || item.suggestion || item.nextStep || '').trim(),
            why: String(item.why || item.Why || item.reason || item.Reason || item.basedOn || item.BasedOn || '').trim()
        }))
        .filter(item => item.finding || item.suggestedStep);

    return { formattedMd: formattedMd.trim(), suggestions: cleanSuggestions };
};

const normalizePatientObj = (p) => ({
    _id: p._id,
    name: p.name || 'Patient',
    status: p.status || 'Active',
    profile: {
        mrn: p.profile?.mrn || p.patientId || p.mrn || 'CIT-' + String(p._id).slice(-4),
        gender: p.profile?.gender || p.gender || 'Not specified',
        age: p.profile?.age || p.age || '--',
        phone: p.phone || p.mobile || p.profile?.phone || 'Not available',
        email: p.email || '',
        bloodGroup: p.bloodGroup || p.profile?.bloodGroup || ''
    }
});

const getAuthScopeIds = () => {
    try {
        const raw = localStorage.getItem('user') || localStorage.getItem('authUser');
        if (!raw) return { hospitalId: 'default', doctorId: 'doctor' };
        const parsed = JSON.parse(raw);
        const u = parsed.user || parsed;
        return {
            hospitalId: String(parsed.hospitalId || u.hospitalId || 'default'),
            doctorId: String(u._id || u.id || parsed._id || 'doctor')
        };
    } catch {
        return { hospitalId: 'default', doctorId: 'doctor' };
    }
};

const buildWelcomeMessage = () => ({
    role: 'ai',
    text: "Hello! I'm your AI Clinical Assistant.\nSelect a patient and ask me anything about their uploaded reports, lab values, medications, or clinical trends.",
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
});

const AIAssistant = () => {
    const location = useLocation();
    const navigate = useNavigate();

    // ── Active Workspace Tab ('overview' | 'compare' | 'chat') ──
    const [activeTab, setActiveTab] = useState('overview');

    // ── Patient State (strictly null on initial load unless navigated with state.patientId) ──
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState([]);
    const [allPatients, setAllPatients] = useState([]);
    const [selectedPatient, setSelectedPatient] = useState(null);

    // ── Reports State ──
    const [reports, setReports] = useState([]);
    const [reportFilterQuery, setReportFilterQuery] = useState('');
    const [selectedReport, setSelectedReport] = useState(null);
    const [isReportsLoading, setIsReportsLoading] = useState(false);
    const [isReportSearchOpen, setIsReportSearchOpen] = useState(false);

    // ── Document Preview Modal State ──
    const [previewDoc, setPreviewDoc] = useState(null);

    // ── AI Summary & History State ──
    const [summary, setSummary] = useState(null);
    const [reportSuggestions, setReportSuggestions] = useState(null);
    const [isSummaryLoading, setIsSummaryLoading] = useState(false);
    const [summaryError, setSummaryError] = useState(null);
    const [summaryHistory, setSummaryHistory] = useState([]);
    const summaryPanelRef = useRef(null);

    // ── Inside Report Search State ──
    const [insideSearchQuery, setInsideSearchQuery] = useState('');
    const [insideSearchScope, setInsideSearchScope] = useState('all');
    const [insideSearchResults, setInsideSearchResults] = useState([]);
    const [isSearchingInside, setIsSearchingInside] = useState(false);
    const [insideSearchMessage, setInsideSearchMessage] = useState(null);
    const [insideSearchError, setInsideSearchError] = useState(false);

    // ── Compare Reports State ──
    const [compareReport1, setCompareReport1] = useState('');
    const [compareReport2, setCompareReport2] = useState('');
    const [comparisonResult, setComparisonResult] = useState(null);
    const [isComparing, setIsComparing] = useState(false);
    const [compareError, setCompareError] = useState(null);

    // ── AI Tokens State ──
    const [wallet, setWallet] = useState(null);
    const sentMediaUrlsRef = useRef(new Set());

    // ── Gemini-Style Chat Sessions & Active Chat State ──
    const scopeIds = getAuthScopeIds();
    const chatStorageKey = `m365_ai_chat_sessions_${scopeIds.hospitalId}_${scopeIds.doctorId}`;

    const [chatSessions, setChatSessions] = useState(() => {
        try {
            const raw = localStorage.getItem(chatStorageKey);
            const parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    });
    const [activeSessionId, setActiveSessionId] = useState(null);
    const [chatMessages, setChatMessages] = useState([buildWelcomeMessage()]);
    const [chatInput, setChatInput] = useState('');
    const [isChatLoading, setIsChatLoading] = useState(false);
    const [chatAttachments, setChatAttachments] = useState([]);
    const [isMicListening, setIsMicListening] = useState(false);
    const chatStreamRef = useRef(null);
    const chatEndRef = useRef(null);
    const chatFileInputRef = useRef(null);
    const speechRecognitionRef = useRef(null);
    const speechBaseTextRef = useRef('');
    const speechFinalTextRef = useRef('');

    const persistSessions = (nextSessions) => {
        const trimmed = nextSessions.slice(0, 50);
        setChatSessions(trimmed);
        try {
            localStorage.setItem(chatStorageKey, JSON.stringify(trimmed));
        } catch {
            // ignore storage quota errors
        }
    };

    const getSummaryHistoryKey = (patientId) =>
        `m365_ai_summary_history_${scopeIds.hospitalId}_${String(patientId || '')}`;

    const loadPatientSummaryHistory = (patientId) => {
        if (!patientId) {
            setSummaryHistory([]);
            return;
        }
        try {
            const raw = localStorage.getItem(getSummaryHistoryKey(patientId));
            const parsed = raw ? JSON.parse(raw) : [];
            setSummaryHistory(Array.isArray(parsed) ? parsed : []);
        } catch {
            setSummaryHistory([]);
        }
    };

    const saveSummaryToHistory = (patientId, reportDoc, summaryMd, suggestions) => {
        if (!patientId || !reportDoc || !summaryMd) return;
        const entry = {
            id: `sum_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            reportId: reportDoc._id || null,
            reportName: reportDoc.fileName || reportDoc.name || 'Medical Report',
            reportUrl: reportDoc.url || reportDoc.fileUrl || '',
            mimeType: reportDoc.mimeType || 'application/pdf',
            docType: reportDoc.docType || '',
            summaryMarkdown: summaryMd,
            reportSuggestions: Array.isArray(suggestions) ? suggestions : [],
            generatedAt: new Date().toISOString()
        };
        setSummaryHistory((prev) => {
            const next = [entry, ...prev].slice(0, 30);
            try {
                localStorage.setItem(getSummaryHistoryKey(patientId), JSON.stringify(next));
            } catch {
                // ignore storage quota errors
            }
            return next;
        });
    };

    const handleViewSavedSummary = (item) => {
        if (!item) return;
        const matchedReport = reports.find(
            (r) =>
                (item.reportId && r._id && String(r._id) === String(item.reportId)) ||
                (item.reportUrl && r.url && r.url === item.reportUrl)
        );
        setSelectedReport(
            matchedReport || {
                _id: item.reportId || item.id,
                fileName: item.reportName,
                name: item.reportName,
                url: item.reportUrl,
                mimeType: item.mimeType || 'application/pdf',
                docType: item.docType || ''
            }
        );
        const { formattedMd, suggestions } = formatSummaryPayload(item.summaryMarkdown || '', item.reportSuggestions || []);
        setSummary(formattedMd);
        setReportSuggestions(suggestions);
        setSummaryError(null);
        if (summaryPanelRef.current) {
            summaryPanelRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    };

    const handleDeleteSavedSummary = (id) => {
        if (!selectedPatient?._id) return;
        setSummaryHistory((prev) => {
            const next = prev.filter((item) => item.id !== id);
            try {
                localStorage.setItem(getSummaryHistoryKey(selectedPatient._id), JSON.stringify(next));
            } catch {
                // ignore
            }
            return next;
        });
    };

    // Hand off wheel/trackpad scrolling cleanly when an inner scrollbox hits top/bottom edge or has no overflow
    const handleScrollBoundaryWheel = (e) => {
        const el = e.currentTarget;
        if (!el) return;
        const hasOverflow = el.scrollHeight > el.clientHeight + 2;
        const atTop = el.scrollTop <= 0;
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;

        if (!hasOverflow || (e.deltaY < 0 && atTop) || (e.deltaY > 0 && atBottom)) {
            if (window.__lenis && typeof window.__lenis.scrollTo === 'function') {
                const targetY = Math.max(0, window.scrollY + e.deltaY);
                window.__lenis.scrollTo(targetY, { immediate: true });
            } else {
                window.scrollBy({ top: e.deltaY, behavior: 'auto' });
            }
        }
    };

    // Fetch initial wallet & patient directory (never pre-selecting any hardcoded/first patient)
    useEffect(() => {
        fetchWalletData();
        fetchDoctorPatients(location.state?.patientId || null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Scroll inner chat messages container smoothly to bottom without scrolling outer viewport
    useEffect(() => {
        if (activeTab !== 'chat') return;
        const streamEl = chatStreamRef.current;
        if (streamEl) {
            requestAnimationFrame(() => {
                streamEl.scrollTo({
                    top: streamEl.scrollHeight,
                    behavior: 'smooth'
                });
            });
        } else if (chatEndRef.current) {
            chatEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }
    }, [chatMessages, isChatLoading, activeTab, activeSessionId]);

    // Pause global Lenis smooth-wheel while full-viewport Chat tab is active so native inner scroll never lags
    useEffect(() => {
        const lenis = typeof window !== 'undefined' ? window.__lenis : null;
        if (!lenis) return;
        if (activeTab === 'chat') {
            lenis.stop();
        } else if (!document.body.classList.contains('modal-open')) {
            lenis.start();
        }
        return () => {
            if (typeof window !== 'undefined' && window.__lenis && !document.body.classList.contains('modal-open')) {
                window.__lenis.start();
            }
        };
    }, [activeTab]);

    // Clean up any active speech recognition on unmount
    useEffect(() => {
        return () => {
            if (speechRecognitionRef.current) {
                try {
                    speechRecognitionRef.current.stop();
                } catch {
                    // ignore cleanup error
                }
                speechRecognitionRef.current = null;
            }
        };
    }, []);

    // ── Socket.IO: Real-time AI Tokens sync across all hospital doctors ──
    useEffect(() => {
        const hospitalId = scopeIds.hospitalId;
        if (!hospitalId || hospitalId === 'default') return;

        if (!socket.connected) socket.connect();
        socket.emit('joinHospitalRoom', hospitalId);

        const handleWalletUpdate = (data) => {
            if (data && String(data.hospitalId) === String(hospitalId)) {
                setWallet(prev => ({
                    ...prev,
                    ...(data.totalTokens !== undefined ? { totalTokens: data.totalTokens, total: data.totalTokens } : {}),
                    ...(data.usedTokens !== undefined ? { usedTokens: data.usedTokens, used: data.usedTokens } : {}),
                    ...(data.remainingTokens !== undefined ? { remainingTokens: data.remainingTokens, remaining: data.remainingTokens } : {}),
                    ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
                    status: data.status || data.warningLevel || prev?.status,
                    warningLevel: data.warningLevel || prev?.warningLevel,
                    warningMessage: data.warningMessage
                }));
            }
        };

        socket.on('AI_WALLET_UPDATED', handleWalletUpdate);
        return () => {
            socket.off('AI_WALLET_UPDATED', handleWalletUpdate);
        };
    }, [scopeIds.hospitalId]);

    const fetchWalletData = async () => {
        try {
            const res = await aiWalletAPI.getWallet();
            if (res && res.success && res.wallet) {
                setWallet(res.wallet);
            }
        } catch (err) {
            console.error('Error fetching AI token wallet:', err);
        }
    };

    const loadPatientDocuments = async (patientId) => {
        setIsReportsLoading(true);
        setSummary(null);
        setReportSuggestions(null);
        setSummaryError(null);
        setSelectedReport(null);
        setInsideSearchResults([]);
        setInsideSearchMessage(null);
        setComparisonResult(null);
        setCompareError(null);

        try {
            const res = await patientAPI.getDocuments(patientId);
            if (res && res.success && Array.isArray(res.documents) && res.documents.length > 0) {
                setReports(res.documents);
                if (res.documents.length >= 2) {
                    setCompareReport1(res.documents[0].url || res.documents[0]._id || '');
                    setCompareReport2(res.documents[1].url || res.documents[1]._id || '');
                } else {
                    setCompareReport1(res.documents[0].url || res.documents[0]._id || '');
                    setCompareReport2(res.documents[0].url || res.documents[0]._id || '');
                }
            } else {
                setReports([]);
                setCompareReport1('');
                setCompareReport2('');
            }
        } catch (err) {
            console.warn('Error loading patient documents:', err?.message);
            setReports([]);
            setCompareReport1('');
            setCompareReport2('');
        } finally {
            setIsReportsLoading(false);
        }
    };

    const fetchDoctorPatients = async (initialPatientId = location.state?.patientId) => {
        try {
            const res = await doctorAPI.getPatients();
            const list = res && res.success && Array.isArray(res.patients) ? res.patients : [];
            setAllPatients(list);

            if (initialPatientId) {
                const matched = list.find(pt => String(pt._id) === String(initialPatientId));
                if (matched) {
                    setSelectedPatient(normalizePatientObj(matched));
                    loadPatientDocuments(matched._id);
                    loadPatientSummaryHistory(matched._id);
                    return;
                }
                try {
                    const historyRes = await patientAPI.getFullHistory(initialPatientId);
                    if (historyRes?.patient) {
                        setSelectedPatient(normalizePatientObj(historyRes.patient));
                        loadPatientDocuments(historyRes.patient._id);
                        loadPatientSummaryHistory(historyRes.patient._id);
                        return;
                    }
                } catch { /* ignore */ }
            }

            // Default state: no hardcoded or auto-selected patient
            setSelectedPatient(null);
            setReports([]);
            setSummaryHistory([]);
        } catch (err) {
            console.error('Error fetching patients:', err);
            setAllPatients([]);
            setSelectedPatient(null);
            setReports([]);
        }
    };

    // Live patient autocomplete search
    useEffect(() => {
        const q = searchQuery.toLowerCase().trim();
        if (!q) {
            setSearchResults([]);
            return;
        }
        const filtered = allPatients.filter(p => {
            const nameMatch = p.name && p.name.toLowerCase().includes(q);
            const mrnMatch = (p.profile?.mrn || p.patientId || p.mrn || '').toLowerCase().includes(q);
            const phoneMatch = (p.phone || p.mobile || '') && String(p.phone || p.mobile).includes(q);
            return nameMatch || mrnMatch || phoneMatch;
        });
        setSearchResults(filtered);
    }, [searchQuery, allPatients]);

    const handleSelectPatient = (p) => {
        const normalized = normalizePatientObj(p);
        setSelectedPatient(normalized);
        setSelectedReport(null);
        setSearchQuery('');
        setSearchResults([]);
        setSummary(null);
        setReportSuggestions(null);
        setSummaryError(null);
        loadPatientDocuments(p._id);
        loadPatientSummaryHistory(p._id);
    };

    const handleClearSelectedPatient = () => {
        setSelectedPatient(null);
        setSelectedReport(null);
        setReports([]);
        setSummary(null);
        setReportSuggestions(null);
        setSummaryError(null);
        setSummaryHistory([]);
        setInsideSearchResults([]);
        setInsideSearchMessage(null);
        setComparisonResult(null);
        setCompareError(null);
    };

    const handleViewOriginalPatientProfile = () => {
        if (!selectedPatient?._id) return;
        navigate(`/doctor/patients/${selectedPatient._id}`);
    };

    // ── Chat History Sidebar Actions ──
    const handleNewChat = () => {
        const newId = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const welcome = buildWelcomeMessage();
        setActiveSessionId(newId);
        setChatMessages([welcome]);
        setChatInput('');
    };

    const handleSelectChatSession = (session) => {
        if (!session) return;
        setActiveSessionId(session.id);
        setChatMessages(
            Array.isArray(session.messages) && session.messages.length > 0
                ? session.messages
                : [buildWelcomeMessage()]
        );
        if (session.patientId && (!selectedPatient || String(selectedPatient._id) !== String(session.patientId))) {
            const matched = allPatients.find(pt => String(pt._id) === String(session.patientId));
            if (matched) {
                setSelectedPatient(normalizePatientObj(matched));
                loadPatientDocuments(matched._id);
            } else if (session.patientSnapshot) {
                setSelectedPatient(session.patientSnapshot);
                loadPatientDocuments(session.patientId);
            }
        }
    };

    const handleDeleteChatSession = (e, sessionId) => {
        e.stopPropagation();
        const remaining = chatSessions.filter(s => s.id !== sessionId);
        persistSessions(remaining);
        if (activeSessionId === sessionId) {
            setActiveSessionId(null);
            setChatMessages([buildWelcomeMessage()]);
        }
    };

    const upsertSessionMessages = (sessionId, updatedMessages, firstPromptText = '') => {
        const nowIso = new Date().toISOString();
        const existingIdx = chatSessions.findIndex(s => s.id === sessionId);
        if (existingIdx !== -1) {
            const updated = [...chatSessions];
            const target = updated[existingIdx];
            updated[existingIdx] = {
                ...target,
                title: target.title && target.title !== 'New Clinical Chat'
                    ? target.title
                    : (firstPromptText ? firstPromptText.slice(0, 44) : 'Clinical Chat'),
                patientId: selectedPatient?._id || target.patientId || null,
                patientName: selectedPatient?.name || target.patientName || 'General',
                patientSnapshot: selectedPatient || target.patientSnapshot || null,
                updatedAt: nowIso,
                messages: updatedMessages
            };
            // Move active conversation to top
            const [moved] = updated.splice(existingIdx, 1);
            persistSessions([moved, ...updated]);
        } else {
            const newSession = {
                id: sessionId,
                title: firstPromptText ? firstPromptText.slice(0, 44) : 'New Clinical Chat',
                patientId: selectedPatient?._id || null,
                patientName: selectedPatient?.name || 'General',
                patientSnapshot: selectedPatient || null,
                createdAt: nowIso,
                updatedAt: nowIso,
                messages: updatedMessages
            };
            persistSessions([newSession, ...chatSessions]);
        }
    };

    const isReportSelected = (r) => {
        if (!selectedReport || !r) return false;
        if (selectedReport._id && r._id) return String(selectedReport._id) === String(r._id);
        if (selectedReport.url && r.url) return selectedReport.url === r.url;
        if (selectedReport.fileUrl && r.fileUrl) return selectedReport.fileUrl === r.fileUrl;
        if (selectedReport.fileName && r.fileName) return selectedReport.fileName === r.fileName;
        if (selectedReport.name && r.name) return selectedReport.name === r.name;
        return false;
    };

    // AI Token Calculations — strictly tied to remainingTokens <= 0 || !isActive
    const remainingTokens = wallet
        ? Math.max(0, Number(wallet.remainingTokens ?? wallet.remaining ?? wallet.remainingAmount ?? 0))
        : DEFAULT_TOKEN_BUDGET;
    const totalTokens = wallet
        ? Math.max(0, Number(wallet.totalTokens ?? wallet.total ?? wallet.budgetAmount ?? DEFAULT_TOKEN_BUDGET))
        : DEFAULT_TOKEN_BUDGET;
    const isTokenActive = wallet ? wallet.isActive !== false : true;
    const isTokensExhausted = !isTokenActive || remainingTokens <= 0;
    const pctRemaining = totalTokens > 0
        ? Math.min(100, Math.max(0, Math.round((remainingTokens / totalTokens) * 100)))
        : 0;
    const tokenHealth = getTokenHealthInfo(pctRemaining, remainingTokens, isTokenActive);

    const handleSelectReport = (r) => {
        setSelectedReport(r);
        setSummary(null);
        setReportSuggestions(null);
        setSummaryError(null);
    };

    // Generate Summary handler
    const handleGenerateSummary = async () => {
        if (!selectedPatient || !selectedReport || isTokensExhausted) return;
        setIsSummaryLoading(true);
        setSummaryError(null);
        setSummary(null);
        setReportSuggestions(null);

        try {
            const res = await reportAPI.generateAISummary(
                selectedReport.url,
                selectedReport.mimeType || 'application/pdf',
                selectedReport.fileName || selectedReport.name || '',
                selectedPatient?._id
            );

            if (res && res.success && res.summary) {
                const { formattedMd, suggestions: cleanSuggestions } = formatSummaryPayload(res.summary, res.reportBasedSuggestions);
                setSummary(formattedMd);
                setReportSuggestions(cleanSuggestions);
                saveSummaryToHistory(selectedPatient._id, selectedReport, formattedMd, cleanSuggestions);

                if (res.wallet) setWallet(prev => ({ ...prev, ...res.wallet }));
                else if (res.usage?.wallet) setWallet(prev => ({ ...prev, ...res.usage.wallet }));
            } else {
                throw new Error(res?.message || 'Failed to generate summary');
            }
        } catch (err) {
            console.error('Summary error:', err);
            const errMsg = err.response?.data?.message || err.message || 'Failed to generate summary';
            if (err.response?.status === 402 || err.response?.status === 403) {
                if (err.response?.data?.wallet) setWallet(prev => ({ ...prev, ...err.response.data.wallet }));
            }
            setSummaryError(errMsg);
        } finally {
            setIsSummaryLoading(false);
        }
    };

    const renderHighlightedSnippet = (snippetText, kw) => {
        const text = String(snippetText || '');
        const cleanKw = String(kw || '').trim();
        if (!cleanKw) return text;

        const escapedWords = cleanKw
            .split(/\s+/)
            .filter(Boolean)
            .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (escapedWords.length === 0) return text;

        const fullEscaped = cleanKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const splitRegex = new RegExp(`(${fullEscaped}|${escapedWords.join('|')})`, 'gi');
        const exactCheckRegex = new RegExp(`^(?:${fullEscaped}|${escapedWords.join('|')})$`, 'i');
        const parts = text.split(splitRegex);

        return parts.map((part, idx) =>
            exactCheckRegex.test(part)
                ? <mark key={idx} className="cca-kw-mark">{part}</mark>
                : <React.Fragment key={idx}>{part}</React.Fragment>
        );
    };

    const handleInsideSearch = async () => {
        const query = insideSearchQuery.trim();
        if (!query || !selectedPatient) return;

        setIsSearchingInside(true);
        setInsideSearchMessage(null);
        setInsideSearchError(false);
        setInsideSearchResults([]);

        try {
            const res = await reportAPI.searchReports(selectedPatient._id, query, {
                reportUrl: selectedReport?.url || selectedReport?.fileUrl || '',
                scope: selectedReport ? insideSearchScope : 'all',
                activeSummaryText: typeof summary === 'string' ? summary : ''
            });
            if (res && res.success && Array.isArray(res.results)) {
                setInsideSearchResults(res.results);
                if (res.results.length === 0) {
                    const countInfo = res.searchedReportsCount
                        ? ` across ${res.searchedReportsCount} report${res.searchedReportsCount > 1 ? 's' : ''}`
                        : '';
                    setInsideSearchMessage(res.message || `No matches found for "${query}"${countInfo}.`);
                }
            } else {
                setInsideSearchError(true);
                setInsideSearchMessage(res?.message || `No readable text found matching "${query}".`);
            }
        } catch (err) {
            console.error('Search inside error:', err);
            setInsideSearchError(true);
            setInsideSearchMessage(err.response?.data?.message || 'Error searching inside reports.');
        } finally {
            setIsSearchingInside(false);
        }
    };

    const handleCompare = async () => {
        if (!selectedPatient || !compareReport1 || !compareReport2 || isTokensExhausted) return;
        setIsComparing(true);
        setCompareError(null);
        setComparisonResult(null);

        try {
            const r1 = reports.find(r => (r.url || r._id) === compareReport1);
            const r2 = reports.find(r => (r.url || r._id) === compareReport2);

            if (!r1 || !r2 || !r1.url || !r2.url) {
                throw new Error('Please select two valid reports to compare.');
            }

            const res = await reportAPI.compareReports(
                r1.url,
                r1.mimeType || 'application/pdf',
                r2.url,
                r2.mimeType || 'application/pdf',
                selectedPatient?._id
            );

            if (res && res.success && res.comparison) {
                setComparisonResult(res.comparison);
                if (res.wallet) setWallet(prev => ({ ...prev, ...res.wallet }));
                else if (res.usage?.wallet) setWallet(prev => ({ ...prev, ...res.usage.wallet }));
            } else {
                throw new Error(res?.message || 'Unable to compare these reports right now. Please try again.');
            }
        } catch (err) {
            console.error('Compare error:', err);
            if (err.response?.status === 402 || err.response?.status === 403) {
                if (err.response?.data?.wallet) setWallet(prev => ({ ...prev, ...err.response.data.wallet }));
            }
            setCompareError(err.response?.data?.message || err.message || 'Unable to compare these reports right now. Please try again.');
        } finally {
            setIsComparing(false);
        }
    };

    const stopSpeechRecognition = () => {
        if (speechRecognitionRef.current) {
            try {
                speechRecognitionRef.current.stop();
            } catch {
                // ignore stop errors
            }
            speechRecognitionRef.current = null;
        }
        setIsMicListening(false);
    };

    const handleToggleMic = () => {
        if (chatDisabled) return;
        if (isMicListening) {
            stopSpeechRecognition();
            return;
        }

        const SpeechRecognitionCtor = typeof window !== 'undefined'
            ? (window.SpeechRecognition || window.webkitSpeechRecognition)
            : null;
        if (!SpeechRecognitionCtor) {
            toast.error('Voice dictation is not supported in this browser. Please use Google Chrome or Microsoft Edge.');
            return;
        }

        try {
            const recognition = new SpeechRecognitionCtor();
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.lang = 'en-IN';
            recognition.maxAlternatives = 1;

            speechBaseTextRef.current = chatInput.trim();
            speechFinalTextRef.current = '';
            speechRecognitionRef.current = recognition;

            recognition.onstart = () => {
                setIsMicListening(true);
            };

            recognition.onresult = (event) => {
                let interim = '';
                let finalDelta = '';
                for (let i = event.resultIndex; i < event.results.length; i++) {
                    const res = event.results[i];
                    const spoken = res[0]?.transcript || '';
                    if (res.isFinal) {
                        finalDelta += spoken + ' ';
                    } else {
                        interim += spoken;
                    }
                }
                if (finalDelta) {
                    speechFinalTextRef.current = (speechFinalTextRef.current + ' ' + finalDelta).trim();
                }
                const combined = [
                    speechBaseTextRef.current,
                    speechFinalTextRef.current,
                    interim.trim()
                ].filter(Boolean).join(' ');
                setChatInput(combined);
            };

            recognition.onerror = (event) => {
                const errCode = event?.error || '';
                if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
                    toast.error('Microphone access denied. Please allow microphone permission in your browser.');
                } else if (errCode === 'audio-capture') {
                    toast.error('No microphone device found.');
                } else if (errCode !== 'aborted' && errCode !== 'no-speech') {
                    toast.error(`Voice dictation error: ${errCode}`);
                }
                speechRecognitionRef.current = null;
                setIsMicListening(false);
            };

            recognition.onend = () => {
                speechRecognitionRef.current = null;
                setIsMicListening(false);
            };

            recognition.start();
        } catch (err) {
            toast.error(err?.message || 'Unable to start voice dictation.');
            speechRecognitionRef.current = null;
            setIsMicListening(false);
        }
    };

    const handleChatFileSelect = (e) => {
        const files = Array.from(e.target?.files || []);
        if (e.target) e.target.value = '';
        if (files.length === 0) return;

        const allowedMimes = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
        const allowedExtRegex = /\.(pdf|png|jpg|jpeg|webp)$/i;
        const maxBytes = 20 * 1024 * 1024;
        const accepted = [];

        for (const file of files) {
            const mimeOk = allowedMimes.has((file.type || '').toLowerCase()) || allowedExtRegex.test(file.name || '');
            if (!mimeOk) {
                toast.error(`Unsupported file format (${file.name}). Upload PDF, PNG, JPG, or WEBP.`);
                continue;
            }
            if (file.size > maxBytes) {
                toast.error(`${file.name} exceeds the 20MB limit.`);
                continue;
            }
            accepted.push(file);
        }

        if (accepted.length === 0) return;

        setChatAttachments((prev) => {
            const merged = [...prev];
            for (const f of accepted) {
                if (merged.length >= 5) {
                    toast.error('You can attach up to 5 files per message.');
                    break;
                }
                const alreadyExists = merged.some(m => m.name === f.name && m.size === f.size);
                if (!alreadyExists) merged.push(f);
            }
            return merged;
        });
    };

    const handleRemoveChatAttachment = (indexToRemove) => {
        setChatAttachments((prev) => prev.filter((_, idx) => idx !== indexToRemove));
    };

    const handleChatSend = async (overridePrompt = null) => {
        if (isMicListening) {
            stopSpeechRecognition();
        }
        const pendingAttachments = overridePrompt ? [] : [...chatAttachments];
        const rawText = (overridePrompt || chatInput).trim();
        const text = rawText || (pendingAttachments.length > 0 ? 'Please analyze the attached report/file in detail.' : '');
        if (!text || !selectedPatient || isTokensExhausted) return;

        const targetSessionId = activeSessionId || `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        if (!activeSessionId) setActiveSessionId(targetSessionId);

        const attachmentNote = pendingAttachments.length > 0
            ? `\n\n📎 Attached: ${pendingAttachments.map(f => f.name).join(', ')}`
            : '';

        const doctorMsg = {
            role: 'doctor',
            text: `${text}${attachmentNote}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        };
        const withUserMessages = [...chatMessages, doctorMsg];
        setChatMessages(withUserMessages);
        upsertSessionMessages(targetSessionId, withUserMessages, text);

        if (!overridePrompt) {
            setChatInput('');
            setChatAttachments([]);
        }
        setIsChatLoading(true);

        try {
            // Send only recent conversation turns (excluding initial greeting) to keep chat tokens minimal
            const recentTurns = chatMessages
                .filter((m, i) => !(i === 0 && m.role === 'ai' && chatMessages.length > 1))
                .slice(-5)
                .map(m => ({
                    role: m.role === 'ai' ? 'assistant' : 'user',
                    content: m.text
                }));

            const isFirstDoctorTurnForContext = recentTurns.filter(m => m.role === 'user').length === 0;
            const patientMeta = selectedPatient
                ? `Patient: ${selectedPatient.name} (${selectedPatient.profile.age || '-'}/${selectedPatient.profile.gender || '-'})`
                : '';
            const reportName = selectedReport ? (selectedReport.fileName || selectedReport.name || 'Report') : '';
            const headerParts = [patientMeta, reportName ? `Report: ${reportName}` : ''].filter(Boolean).join(' | ');

            const apiMessages = [
                ...recentTurns,
                {
                    role: 'user',
                    content: (headerParts && isFirstDoctorTurnForContext ? `[${headerParts}]\n\n` : '') + text
                }
            ];

            // Avoid re-attaching binary report on follow-up turns once summary or prior turn already covered it
            const reportKey = selectedReport?.url ? `${targetSessionId}:${selectedReport.url}` : '';
            const shouldSendSummaryContext = Boolean(summary && isFirstDoctorTurnForContext);
            const compactSummaryContext = shouldSendSummaryContext && typeof summary === 'string'
                ? summary.slice(0, 600)
                : '';

            const shouldAttachMedia = Boolean(
                selectedReport?.url &&
                !summary &&
                reportKey &&
                !sentMediaUrlsRef.current.has(reportKey)
            );
            const mediaUrls = shouldAttachMedia ? [{
                url: selectedReport.url,
                mimeType: selectedReport.mimeType || 'application/pdf'
            }] : [];

            const res = await reportAPI.chatWithAssistant(
                apiMessages,
                mediaUrls,
                compactSummaryContext,
                pendingAttachments
            );
            if (shouldAttachMedia && res?.success) {
                sentMediaUrlsRef.current.add(reportKey);
            }
            if (res && res.success && res.reply) {
                const aiMsg = {
                    role: 'ai',
                    text: res.reply,
                    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                };
                const finalMessages = [...withUserMessages, aiMsg];
                setChatMessages(finalMessages);
                upsertSessionMessages(targetSessionId, finalMessages, text);

                if (res.wallet) setWallet(prev => ({ ...prev, ...res.wallet }));
                else if (res.usage?.wallet) setWallet(prev => ({ ...prev, ...res.usage.wallet }));
            } else {
                throw new Error(res?.message || 'No reply received');
            }
        } catch (err) {
            console.error('Chat error:', err);
            const backendErrMsg = err.response?.data?.message || err.message || 'Unable to process this query right now.';
            if (pendingAttachments.length > 0) {
                toast.error(backendErrMsg);
            }
            let aiMsg;
            if (err.response?.status === 402 || err.response?.status === 403) {
                if (err.response?.data?.wallet) setWallet(prev => ({ ...prev, ...err.response.data.wallet }));
                aiMsg = {
                    role: 'ai',
                    text: `⚠️ **AI Tokens Notice**\n\n${err.response?.data?.message || 'AI tokens exhausted. Please contact your Hospital Admin to request more tokens.'}`,
                    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                };
            } else {
                aiMsg = {
                    role: 'ai',
                    text: `⚠️ **Clinical Analysis Notice**\n\nUnable to process this query right now. Please retry shortly.\n\n*Error details:* ${err.message}`,
                    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                };
            }
            const finalMessages = [...withUserMessages, aiMsg];
            setChatMessages(finalMessages);
            upsertSessionMessages(targetSessionId, finalMessages, text);
        } finally {
            setIsChatLoading(false);
        }
    };

    const handleClearChat = () => {
        const resetMsgs = [{
            role: 'ai',
            text: "Chat cleared. Ask anything about this patient's reports, labs, medications, or clinical trends.",
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        }];
        setChatMessages(resetMsgs);
        if (activeSessionId) {
            upsertSessionMessages(activeSessionId, resetMsgs, '');
        }
    };

    const filteredReports = reports.filter(r =>
        (r.fileName || r.name || '').toLowerCase().includes(reportFilterQuery.toLowerCase())
    );

    const patientInitials = selectedPatient?.name
        ? selectedPatient.name.split(' ').filter(Boolean).map(n => n[0]).join('').substring(0, 2).toUpperCase()
        : 'PT';

    const chatDisabled = !selectedPatient || isTokensExhausted;
    const chatPlaceholder = isTokensExhausted
        ? 'AI tokens exhausted. Contact your Hospital Admin to request more tokens.'
        : !selectedPatient
            ? 'Select a patient above to start AI Assistant Chat...'
            : "Ask about this patient's reports, labs, or medications...";

    const renderEmptyPatientPrompt = (subtitle) => (
        <div className="cca-empty-workspace-card">
            <div className="cca-empty-workspace-icon">
                <FiSearch size={24} />
            </div>
            <h3>No Patient Selected</h3>
            <p>{subtitle || 'Search and select a patient above to view reports, summaries, and AI insights.'}</p>
        </div>
    );

    return (
        <div
            className={`cca-exact-page-container ${activeTab === 'chat' ? 'is-chat-tab-locked' : ''}`}
            data-lenis-prevent={activeTab === 'chat' ? 'true' : undefined}
        >

            {/* ── Top Header Card (hidden on AI Assistant Chat tab for full-viewport chat focus) ── */}
            {activeTab !== 'chat' && (
            <div className="cca-exact-top-header-card">
                <div className="cca-exact-header-left">
                    <div className="cca-exact-title-wrap">
                        <h1 className="cca-exact-title">AI Clinical Assistant</h1>
                        <span className="cca-exact-ai-pill">AI Powered</span>
                    </div>
                    <p className="cca-exact-header-subtitle">
                        Clinical companion to analyze patient reports, abnormal values, trends & clinical insights.
                    </p>
                </div>

                {/* Visual AI Tokens Status Indicator (read-only balance pill; breakdown hidden on doctor dashboard) */}
                <div
                    className="cca-token-status-indicator"
                    style={{ borderColor: tokenHealth.borderColor, background: '#f8fafc' }}
                >
                    <div className="cca-tsi-top-row">
                        <span className="cca-tsi-label">AI Tokens</span>
                        <span
                            className="cca-tsi-health-pill"
                            style={{ color: tokenHealth.color, background: tokenHealth.bgColor }}
                        >
                            <span className="cca-tsi-dot" style={{ background: tokenHealth.barColor }} />
                            {tokenHealth.label}
                        </span>
                    </div>
                    <div className="cca-tsi-mid-row">
                        <span className="cca-tsi-amount">{formatTokens(remainingTokens)}</span>
                        <span className="cca-tsi-pct" style={{ color: tokenHealth.color }}>
                            {pctRemaining}% remaining
                        </span>
                    </div>
                    <div className="cca-tsi-bar-track">
                        <div
                            className="cca-tsi-bar-fill"
                            style={{ width: `${pctRemaining}%`, background: tokenHealth.barColor }}
                        />
                    </div>
                    <div className="cca-tsi-sub">of {formatTokens(totalTokens)} hospital quota</div>
                </div>
            </div>
            )}

            {/* ── Compact Top Row: Search Bar (Left) + 3 Segmented Tabs (Right) Side-by-Side ── */}
            <div className="cca-controls-top-row">
                <div className="cca-compact-search-col">
                    <div className="cca-exact-search-input-box">
                        <button type="button" className="cca-exact-search-ico-btn" title="Search"><FiSearch /></button>
                        <input
                            type="text"
                            className="cca-exact-search-input"
                            placeholder="Search patient by name, MRN, or phone..."
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                        />
                        {searchQuery && (
                            <button type="button" className="cca-compact-clear-btn" onClick={() => { setSearchQuery(''); setSearchResults([]); }}>
                                <FiX size={14} />
                            </button>
                        )}
                    </div>

                    {searchQuery.trim().length > 0 && (
                        <div className="cca-patient-dropdown" data-lenis-prevent>
                            {searchResults.length === 0 ? (
                                <div className="cca-dropdown-empty">No matching patients found</div>
                            ) : (
                                searchResults.map(p => (
                                    <div key={p._id} className="cca-dropdown-item" onClick={() => handleSelectPatient(p)}>
                                        <div className="cca-dd-avatar">{(p.name || 'P').charAt(0).toUpperCase()}</div>
                                        <div>
                                            <div className="cca-dd-name">{p.name}</div>
                                            <div className="cca-dd-sub">
                                                {p.profile?.mrn || p.patientId || p.mrn || 'MRN'} • {p.profile?.gender || p.gender || 'Patient'} • {p.profile?.age || p.age || '--'} Y
                                            </div>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    )}
                </div>

                {/* 3 Compact Tabs directly beside Search Bar */}
                <div className="cca-workspace-tab-bar inline" role="tablist" aria-label="AI Clinical Assistant sections">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'overview'}
                        className={`cca-workspace-tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
                        onClick={() => setActiveTab('overview')}
                    >
                        <FiActivity size={14} />
                        <span>Overview & Summary</span>
                        {reports.length > 0 && <span className="cca-tab-count-pill">{reports.length}</span>}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'compare'}
                        className={`cca-workspace-tab-btn ${activeTab === 'compare' ? 'active' : ''}`}
                        onClick={() => setActiveTab('compare')}
                    >
                        <FiLayers size={14} />
                        <span>Compare Reports</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'chat'}
                        className={`cca-workspace-tab-btn ${activeTab === 'chat' ? 'active' : ''}`}
                        onClick={() => setActiveTab('chat')}
                    >
                        <FiMessageSquare size={14} />
                        <span>AI Assistant Chat</span>
                    </button>
                </div>
            </div>

            {/* ── Compact Single-Line Selected Patient Summary Strip (Hidden on Chat Tab) ── */}
            {selectedPatient && activeTab !== 'chat' && (
                <div className="cca-patient-single-strip">
                    <div className="cca-pss-left">
                        <div className="cca-exact-avatar-circle" style={{ width: '32px', height: '32px', fontSize: '12px' }}>
                            {patientInitials}
                        </div>
                        <div className="cca-pss-details-line">
                            <span className="cca-pss-name">{selectedPatient.name}</span>
                            <span className="cca-pss-sep">•</span>
                            <span className="cca-pss-meta">{selectedPatient.profile?.age || '--'} Y</span>
                            <span className="cca-pss-sep">•</span>
                            <span className="cca-pss-meta">{selectedPatient.profile?.gender || 'Not specified'}</span>
                            <span className="cca-pss-sep">•</span>
                            <span className="cca-pss-meta">MRN: <strong>{selectedPatient.profile?.mrn}</strong></span>
                            <span className="cca-pss-sep">•</span>
                            <span className="cca-pss-meta">{selectedPatient.profile?.phone || 'Not available'}</span>
                        </div>
                    </div>
                    <div className="cca-pss-actions">
                        <button
                            type="button"
                            className="cca-exact-btn-view-details"
                            onClick={handleViewOriginalPatientProfile}
                        >
                            View Profile <FiChevronRight size={13} />
                        </button>
                        <button
                            type="button"
                            className="cca-btn-switch-patient"
                            onClick={handleClearSelectedPatient}
                            title="Clear selected patient"
                            aria-label="Clear selected patient"
                        >
                            <FiX size={14} />
                        </button>
                    </div>
                </div>
            )}

            {/* ── Single-Page Tab Content Area ── */}
            <div className="cca-workspace-tab-content">

                {/* ════════ TAB 1: OVERVIEW & SUMMARY (Uploaded Reports + Search Inside + AI Summary ONLY) ════════ */}
                {activeTab === 'overview' && (
                    !selectedPatient ? (
                        renderEmptyPatientPrompt('Search and select a patient above to view reports, summaries, and AI insights.')
                    ) : (
                        <div className="cca-tab-overview-grid">
                            <div className="cca-overview-left-stack">
                                {/* 1. Uploaded Reports */}
                                <div className="cca-exact-card cca-exact-reports-card">
                                    <div className="cca-exact-card-header">
                                        <div className="cca-exact-card-title">
                                            <span className="cca-exact-card-icon blue">📑</span>
                                            <div>
                                                <h3>Uploaded Reports ({filteredReports.length})</h3>
                                                <span className="cca-sec-pill blue">Patient Documents</span>
                                            </div>
                                        </div>
                                        <div className="cca-exact-card-actions">
                                            {isReportSearchOpen ? (
                                                <div className="cca-header-inline-search-box">
                                                    <span className="cca-rep-search-inline-ico"><FiSearch size={13} /></span>
                                                    <input
                                                        type="text"
                                                        className="cca-rep-search-inline-input"
                                                        placeholder="Filter reports..."
                                                        autoFocus
                                                        value={reportFilterQuery}
                                                        onChange={(e) => setReportFilterQuery(e.target.value)}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="cca-rep-search-close-btn"
                                                        onClick={() => { setIsReportSearchOpen(false); setReportFilterQuery(''); }}
                                                        title="Close filter"
                                                    >
                                                        <FiX size={13} />
                                                    </button>
                                                </div>
                                            ) : (
                                                <button
                                                    type="button"
                                                    className="cca-header-search-icon-btn"
                                                    title="Filter reports"
                                                    onClick={() => setIsReportSearchOpen(true)}
                                                >
                                                    <FiSearch size={15} />
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    <div
                                        className="cca-exact-reports-scroll-fixed"
                                        onWheel={handleScrollBoundaryWheel}
                                    >
                                        {isReportsLoading ? (
                                            <div className="cca-reports-loading">Loading reports...</div>
                                        ) : filteredReports.length === 0 ? (
                                            <div className="cca-exact-empty-reports">
                                                <FiFileText size={24} style={{ color: '#94a3b8', marginBottom: '6px' }} />
                                                <span>No uploaded reports for this patient.</span>
                                            </div>
                                        ) : (
                                            filteredReports.map((r, i) => {
                                                const isSelected = isReportSelected(r);
                                                return (
                                                    <div
                                                        key={r._id || i}
                                                        className={`cca-report-item ${isSelected ? 'active' : ''}`}
                                                        onClick={() => handleSelectReport(r)}
                                                    >
                                                        <div className="cca-report-icon-box">
                                                            {isImageMime(r.mimeType, r.url || r.fileUrl) ? (
                                                                <FiImage className="cca-ico-image" />
                                                            ) : (
                                                                <FiFileText className="cca-ico-pdf" />
                                                            )}
                                                        </div>
                                                        <div className="cca-report-info">
                                                            <div className="cca-report-name">{r.fileName || r.name || 'Medical Document'}</div>
                                                            <div className="cca-report-meta">
                                                                {r.docType || (isPdfMime(r.mimeType, r.url) ? 'PDF' : 'Image')} • {r.date || (r.uploadedAt ? new Date(r.uploadedAt).toLocaleDateString('en-IN') : 'Uploaded')}
                                                            </div>
                                                        </div>
                                                        <div className="cca-report-item-actions" onClick={e => e.stopPropagation()}>
                                                            {isSelected ? (
                                                                <span className="cca-report-selected-tag">
                                                                    <FiCheck size={11} /> Selected
                                                                </span>
                                                            ) : (
                                                                <button
                                                                    type="button"
                                                                    className="cca-btn-report-select"
                                                                    onClick={() => handleSelectReport(r)}
                                                                >
                                                                    Select
                                                                </button>
                                                            )}
                                                            <button
                                                                type="button"
                                                                className="cca-btn-report-view"
                                                                title="Preview Document"
                                                                onClick={() => setPreviewDoc(r)}
                                                            >
                                                                <FiEye size={12} /> View
                                                            </button>
                                                        </div>
                                                    </div>
                                                );
                                            })
                                        )}
                                    </div>
                                </div>

                                {/* 2. Search Inside Reports */}
                                <div className="cca-exact-card cca-exact-inside-card">
                                    <div className="cca-exact-card-header no-border">
                                        <div className="cca-exact-card-title">
                                            <span className="cca-exact-card-icon green">🔍</span>
                                            <div>
                                                <h3>Search Inside Reports</h3>
                                                <span className="cca-sec-pill green">Keyword Search</span>
                                            </div>
                                        </div>
                                        {selectedReport && (
                                            <div className="cca-inside-scope-pills" role="group" aria-label="Search scope">
                                                <button
                                                    type="button"
                                                    className={`cca-inside-scope-btn ${insideSearchScope === 'all' ? 'active' : ''}`}
                                                    onClick={() => setInsideSearchScope('all')}
                                                >
                                                    All Reports
                                                </button>
                                                <button
                                                    type="button"
                                                    className={`cca-inside-scope-btn ${insideSearchScope === 'selected' ? 'active' : ''}`}
                                                    onClick={() => setInsideSearchScope('selected')}
                                                >
                                                    Selected Report
                                                </button>
                                            </div>
                                        )}
                                    </div>

                                    <div className="cca-exact-inside-input-row">
                                        <div className="cca-exact-inside-input-box">
                                            <span className="cca-exact-inside-search-ico"><FiSearch /></span>
                                            <input
                                                type="text"
                                                className="cca-exact-inside-input"
                                                placeholder="Search keywords (e.g. Hemoglobin, TLC, Glucose)..."
                                                value={insideSearchQuery}
                                                onChange={(e) => setInsideSearchQuery(e.target.value)}
                                                onKeyDown={(e) => e.key === 'Enter' && handleInsideSearch()}
                                            />
                                            {insideSearchQuery && (
                                                <button
                                                    type="button"
                                                    className="cca-inside-clear-btn"
                                                    onClick={() => {
                                                        setInsideSearchQuery('');
                                                        setInsideSearchResults([]);
                                                        setInsideSearchMessage(null);
                                                        setInsideSearchError(false);
                                                    }}
                                                    aria-label="Clear search"
                                                >
                                                    <FiX size={14} />
                                                </button>
                                            )}
                                        </div>
                                        <button
                                            type="button"
                                            className="cca-exact-btn-inside-search"
                                            onClick={handleInsideSearch}
                                            disabled={isSearchingInside || !insideSearchQuery.trim() || !selectedPatient}
                                        >
                                            {isSearchingInside ? 'Searching...' : 'Search'}
                                        </button>
                                    </div>

                                    {insideSearchMessage && (
                                        <div className={`cca-inside-search-msg ${insideSearchError ? 'is-error' : ''}`}>
                                            {insideSearchMessage}
                                        </div>
                                    )}

                                    {insideSearchResults.length > 0 && (
                                        <div
                                            className="cca-exact-inside-results-fixed"
                                            onWheel={handleScrollBoundaryWheel}
                                        >
                                            {insideSearchResults.map((res, idx) => {
                                                const matchedDoc = reports.find(
                                                    (r) => (r.url && res.reportUrl && r.url === res.reportUrl) || String(r._id) === String(res.reportId)
                                                );
                                                return (
                                                    <div key={idx} className="cca-inside-result-card">
                                                        <div className="cca-inside-result-header">
                                                            <span className="cca-inside-res-docname" title={res.reportName}>
                                                                📄 {res.reportName}
                                                            </span>
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
                                                                {res.matchSource && (
                                                                    <span className="cca-inside-res-source">{res.matchSource}</span>
                                                                )}
                                                                <span className="cca-inside-res-page">Page {res.pageNumber || 1}</span>
                                                            </div>
                                                        </div>
                                                        <div className="cca-inside-res-match">
                                                            {renderHighlightedSnippet(res.match, res.keyword || insideSearchQuery)}
                                                        </div>
                                                        {(matchedDoc || (res.reportUrl && !res.reportUrl.startsWith('/api/lab/reports/'))) && (
                                                            <div style={{ marginTop: '6px', display: 'flex', justifyContent: 'flex-end' }}>
                                                                <button
                                                                    type="button"
                                                                    className="cca-inside-preview-btn"
                                                                    onClick={() => {
                                                                        const targetDoc = matchedDoc || {
                                                                            _id: res.reportId,
                                                                            fileName: res.reportName,
                                                                            url: res.reportUrl,
                                                                            mimeType: res.mimeType || 'application/pdf'
                                                                        };
                                                                        handleSelectReport(targetDoc);
                                                                        setPreviewDoc(targetDoc);
                                                                    }}
                                                                >
                                                                    <FiEye size={11} /> Preview Report
                                                                </button>
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* 3. AI Report Summary */}
                            <div ref={summaryPanelRef} className="cca-exact-card cca-exact-summary-card cca-overview-summary-pane">
                                <div className="cca-exact-card-header">
                                    <div className="cca-exact-card-title">
                                        <span className="cca-exact-card-icon purple">🤖</span>
                                        <div>
                                            <h3>AI Report Summary</h3>
                                            <span className="cca-selected-rep-hint">
                                                {selectedReport ? `Target: ${selectedReport.fileName || selectedReport.name}` : 'Select a report on the left'}
                                            </span>
                                        </div>
                                    </div>
                                    <div className="cca-exact-card-actions">
                                        <button
                                            type="button"
                                            className="cca-exact-btn-generate"
                                            onClick={handleGenerateSummary}
                                            disabled={isSummaryLoading || isTokensExhausted || !selectedReport}
                                            title={!selectedReport ? 'Select a report first' : isTokensExhausted ? 'AI tokens exhausted. Please contact your Hospital Admin to request more tokens.' : 'Generate AI Summary'}
                                        >
                                            ✨ {isSummaryLoading ? 'Generating...' : 'Generate Summary'}
                                        </button>
                                    </div>
                                </div>

                                <div
                                    className="cca-exact-summary-body-fixed expanded"
                                    onWheel={handleScrollBoundaryWheel}
                                >
                                    {summaryError && (
                                        <div className="cca-summary-error-banner">
                                            <FiAlertCircle /> {summaryError}
                                        </div>
                                    )}

                                    {isSummaryLoading && (
                                        <div className="cca-summary-loading-state">
                                            <div className="cca-spinner"></div>
                                            <span>AI is analyzing report parameters and medical values...</span>
                                        </div>
                                    )}

                                    {!isSummaryLoading && summary && (
                                        <>
                                            <div className="cca-exact-summary-markdown-box ai-markdown-body">
                                                <ReactMarkdown
                                                    remarkPlugins={[remarkGfm]}
                                                    components={{
                                                        table: ({ ...props }) => (
                                                            <div className="ai-markdown-table-wrapper">
                                                                <table className="ai-markdown-table" {...props} />
                                                            </div>
                                                        ),
                                                        th: ({ ...props }) => <th className="ai-table-th" {...props} />,
                                                        td: ({ ...props }) => <td className="ai-table-td" {...props} />,
                                                        h1: ({ ...props }) => <h3 className="ai-md-h1" {...props} />,
                                                        h2: ({ ...props }) => <h4 className="ai-md-h2" {...props} />,
                                                        h3: ({ ...props }) => <h5 className="ai-md-h3" {...props} />,
                                                        ul: ({ ...props }) => <ul className="ai-md-ul" {...props} />,
                                                        ol: ({ ...props }) => <ol className="ai-md-ol" {...props} />,
                                                        li: ({ ...props }) => <li className="ai-md-li" {...props} />
                                                    }}
                                                >
                                                    {summary}
                                                </ReactMarkdown>
                                            </div>

                                            <div className="cca-report-suggestions-container">
                                                <div className="cca-report-suggestions-header">
                                                    <div className="cca-report-suggestions-title-row">
                                                        <span className="cca-report-suggestions-badge-icon">💡</span>
                                                        <h4 className="cca-report-suggestions-heading">Report-Based Suggestions</h4>
                                                    </div>
                                                    <span className="cca-report-suggestions-count-badge">
                                                        {Array.isArray(reportSuggestions) && reportSuggestions.length > 0
                                                            ? `${reportSuggestions.length} Clinical Context Note${reportSuggestions.length > 1 ? 's' : ''}`
                                                            : 'Clinical Review'}
                                                    </span>
                                                </div>

                                                {Array.isArray(reportSuggestions) && reportSuggestions.length > 0 ? (
                                                    <div className="cca-report-suggestions-cards">
                                                        {reportSuggestions.map((item, idx) => (
                                                            <div key={idx} className="cca-suggestion-card">
                                                                <div className="cca-suggestion-card-header">
                                                                    <span className="cca-suggestion-idx-pill">{idx + 1}</span>
                                                                    <h5 className="cca-suggestion-finding-title">{item.finding || 'Abnormal Observation'}</h5>
                                                                </div>
                                                                <div className="cca-suggestion-card-body">
                                                                    <div className="cca-suggestion-field">
                                                                        <span className="cca-suggestion-field-label step-label">Suggested Next Step:</span>
                                                                        <p className="cca-suggestion-field-value step-value">{item.suggestedStep || 'Correlate clinically during consultation.'}</p>
                                                                    </div>
                                                                    <div className="cca-suggestion-field">
                                                                        <span className="cca-suggestion-field-label reason-label">Based on:</span>
                                                                        <p className="cca-suggestion-field-value reason-value">{item.why || 'Observed findings in selected document.'}</p>
                                                                    </div>
                                                                </div>
                                                            </div>
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <div className="cca-report-suggestions-empty">
                                                        <span className="cca-report-suggestions-empty-icon">ℹ️</span>
                                                        <p className="cca-report-suggestions-empty-text">
                                                            No specific report-based suggestions could be generated from the available findings. Clinical review is recommended.
                                                        </p>
                                                    </div>
                                                )}

                                                <div className="cca-report-suggestions-safety-note">
                                                    <span className="cca-safety-note-icon">⚕️</span>
                                                    <span className="cca-safety-note-text">
                                                        <strong>Medical Safety Notice:</strong> AI suggestions are advisory and strictly grounded in visible findings from the selected document. Clinical decisions remain with the treating physician.
                                                    </span>
                                                </div>
                                            </div>
                                        </>
                                    )}

                                    {!isSummaryLoading && !summary && (
                                        <div className="cca-exact-empty-summary">
                                            <div className="cca-exact-empty-icon">📑</div>
                                            <div className="cca-exact-empty-text">
                                                <h4>{selectedReport ? `Ready to summarize "${selectedReport.fileName || selectedReport.name}"` : 'No report selected'}</h4>
                                                <p>{selectedReport ? "Click 'Generate Summary' to extract clinical findings and parameter observations." : 'Select an uploaded report from the list to generate an AI summary.'}</p>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    )
                )}

                {/* ── Report Summary History Section Below Equal-Height Overview Cards ── */}
                {activeTab === 'overview' && selectedPatient && (
                    <div className="cca-exact-card cca-summary-history-card">
                        <div className="cca-exact-card-header">
                            <div className="cca-exact-card-title">
                                <span className="cca-exact-card-icon blue"><FiClock size={15} /></span>
                                <div>
                                    <h3>Report Summary History ({summaryHistory.length})</h3>
                                    <span className="cca-sec-pill blue">Saved Summaries</span>
                                </div>
                            </div>
                        </div>

                        <div
                            className="cca-summary-history-list"
                            onWheel={handleScrollBoundaryWheel}
                        >
                            {summaryHistory.length === 0 ? (
                                <div className="cca-summary-history-empty">
                                    No report summaries generated for this patient yet. Select a report above and click <strong>Generate Summary</strong> to save it here.
                                </div>
                            ) : (
                                summaryHistory.map((item) => (
                                    <div key={item.id} className="cca-summary-history-item">
                                        <div className="cca-sh-left">
                                            <div className="cca-sh-icon">
                                                <FiFileText size={15} />
                                            </div>
                                            <div className="cca-sh-info">
                                                <div className="cca-sh-name" title={item.reportName}>
                                                    {item.reportName}
                                                </div>
                                                <div className="cca-sh-date">
                                                    Generated:{' '}
                                                    {item.generatedAt
                                                        ? new Date(item.generatedAt).toLocaleString('en-IN', {
                                                              day: '2-digit',
                                                              month: 'short',
                                                              year: 'numeric',
                                                              hour: '2-digit',
                                                              minute: '2-digit'
                                                          })
                                                        : 'Just now'}
                                                </div>
                                            </div>
                                        </div>
                                        <div className="cca-sh-actions">
                                            <button
                                                type="button"
                                                className="cca-btn-view-summary"
                                                onClick={() => handleViewSavedSummary(item)}
                                            >
                                                <FiEye size={12} /> View Summary
                                            </button>
                                            <button
                                                type="button"
                                                className="cca-sh-delete-btn"
                                                title="Remove from history"
                                                aria-label="Remove summary from history"
                                                onClick={() => handleDeleteSavedSummary(item.id)}
                                            >
                                                <FiTrash2 size={13} />
                                            </button>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                )}

                {/* ════════ TAB 2: COMPARE REPORTS ════════ */}
                {activeTab === 'compare' && (
                    !selectedPatient ? (
                        renderEmptyPatientPrompt('Search and select a patient above to compare reports and clinical trends.')
                    ) : (
                        <div className="cca-exact-card cca-exact-compare-card cca-compare-dedicated">
                            <div className="cca-exact-card-header no-border" style={{ flexWrap: 'wrap', gap: '12px' }}>
                                <div className="cca-exact-card-title">
                                    <span className="cca-exact-card-icon orange">📊</span>
                                    <div>
                                        <h3>Compare Reports</h3>
                                        <span className="cca-sec-pill orange">Longitudinal Trend Analysis</span>
                                    </div>
                                </div>

                                <div className="cca-compare-controls-row">
                                    <select
                                        className="cca-exact-compare-select"
                                        value={compareReport1}
                                        onChange={(e) => setCompareReport1(e.target.value)}
                                        disabled={reports.length === 0}
                                    >
                                        {reports.length === 0 ? (
                                            <option value="">No reports available</option>
                                        ) : (
                                            reports.map((r, i) => (
                                                <option key={r._id || i} value={r.url || r._id}>
                                                    {r.fileName || r.name || `Report ${i + 1}`}
                                                </option>
                                            ))
                                        )}
                                    </select>

                                    <span className="cca-vs-text">vs</span>

                                    <select
                                        className="cca-exact-compare-select"
                                        value={compareReport2}
                                        onChange={(e) => setCompareReport2(e.target.value)}
                                        disabled={reports.length === 0}
                                    >
                                        {reports.length === 0 ? (
                                            <option value="">No reports available</option>
                                        ) : (
                                            reports.map((r, i) => (
                                                <option key={r._id || i} value={r.url || r._id}>
                                                    {r.fileName || r.name || `Report ${i + 1}`}
                                                </option>
                                            ))
                                        )}
                                    </select>

                                    <button
                                        type="button"
                                        className="cca-exact-btn-compare"
                                        onClick={handleCompare}
                                        disabled={isComparing || isTokensExhausted || reports.length < 2}
                                        title={reports.length < 2 ? 'Need at least 2 reports to compare' : isTokensExhausted ? 'AI tokens exhausted. Please contact your Hospital Admin to request more tokens.' : 'Compare Reports'}
                                    >
                                        <span>⚡</span> {isComparing ? 'Comparing...' : 'Compare'}
                                    </button>
                                </div>
                            </div>

                            {compareError && (
                                <div className="cca-summary-error-banner" style={{ margin: '10px 0 0 0' }}>
                                    <FiAlertCircle /> {compareError}
                                </div>
                            )}

                            {!isComparing && !comparisonResult && (
                                <div className="cca-exact-empty-summary" style={{ minHeight: '220px' }}>
                                    <div className="cca-exact-empty-icon">📈</div>
                                    <div className="cca-exact-empty-text">
                                        <h4>{reports.length < 2 ? 'At least 2 reports are required' : 'Select two reports and click Compare'}</h4>
                                        <p>Compare sequential lab reports, scans, or prescriptions to highlight improving or worsening parameters.</p>
                                    </div>
                                </div>
                            )}

                            {isComparing && (
                                <div className="cca-summary-loading-state">
                                    <div className="cca-spinner"></div>
                                    <span>Comparing both clinical reports and identifying trend changes...</span>
                                </div>
                            )}

                            {comparisonResult && (
                                <div className="cca-exact-comparison-results-fixed" style={{ maxHeight: 'none' }}>
                                    {comparisonResult.OverallChange && (
                                        <div className="cca-comp-overall">
                                            <strong>Overall Assessment:</strong> {comparisonResult.OverallChange}
                                        </div>
                                    )}

                                    <div className="cca-comp-grid">
                                        {Array.isArray(comparisonResult.ChangedFindings) && comparisonResult.ChangedFindings.length > 0 && (
                                            <div className="cca-comp-card changed">
                                                <h4>⚡ Changed Values & Trends</h4>
                                                <ul>
                                                    {comparisonResult.ChangedFindings.map((cf, i) => (
                                                        <li key={i}>{typeof cf === 'string' ? cf : `${cf.parameter || cf.name}: ${cf.previousValue || ''} ➔ ${cf.currentValue || ''} (${cf.significance || ''})`}</li>
                                                    ))}
                                                </ul>
                                            </div>
                                        )}

                                        {Array.isArray(comparisonResult.NewFindings) && comparisonResult.NewFindings.length > 0 && (
                                            <div className="cca-comp-card new">
                                                <h4>🔎 New Findings</h4>
                                                <ul>
                                                    {comparisonResult.NewFindings.map((nf, i) => (
                                                        <li key={i}>{nf}</li>
                                                    ))}
                                                </ul>
                                            </div>
                                        )}

                                        {Array.isArray(comparisonResult.StableFindings) && comparisonResult.StableFindings.length > 0 && (
                                            <div className="cca-comp-card stable">
                                                <h4>✅ Stable Findings</h4>
                                                <ul>
                                                    {comparisonResult.StableFindings.map((sf, i) => (
                                                        <li key={i}>{sf}</li>
                                                    ))}
                                                </ul>
                                            </div>
                                        )}

                                        {Array.isArray(comparisonResult.ImportantObservations) && comparisonResult.ImportantObservations.length > 0 && (
                                            <div className="cca-comp-card observations">
                                                <h4>💡 Important Observations</h4>
                                                <ul>
                                                    {comparisonResult.ImportantObservations.map((io, i) => (
                                                        <li key={i}>{io}</li>
                                                    ))}
                                                </ul>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    )
                )}

                {/* ════════ TAB 3: AI ASSISTANT CHAT WITH GEMINI-STYLE HISTORY SIDEBAR ════════ */}
                {activeTab === 'chat' && (
                    <div className="cca-chat-workspace-shell">
                        {/* Left Sidebar: + New Chat & Saved Conversations */}
                        <aside className="cca-chat-history-sidebar">
                            <button type="button" className="cca-btn-new-chat" onClick={handleNewChat}>
                                <FiPlus size={15} />
                                <span>New Chat</span>
                            </button>

                            <div className="cca-chat-sidebar-label">Chat History</div>

                            <div
                                className="cca-chat-history-list"
                                data-lenis-prevent
                            >
                                {chatSessions.length === 0 ? (
                                    <div className="cca-chat-history-empty">
                                        No saved chats yet. Start a conversation to save it here.
                                    </div>
                                ) : (
                                    chatSessions.map((session) => (
                                        <div
                                            key={session.id}
                                            className={`cca-chat-history-item ${activeSessionId === session.id ? 'active' : ''}`}
                                            onClick={() => handleSelectChatSession(session)}
                                        >
                                            <div className="cca-chi-content">
                                                <div className="cca-chi-title" title={session.title}>
                                                    {session.title || 'Clinical Chat'}
                                                </div>
                                                <div className="cca-chi-meta">
                                                    {session.patientName || 'Patient'} •{' '}
                                                    {session.updatedAt
                                                        ? new Date(session.updatedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
                                                        : 'Today'}
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                className="cca-chi-delete-btn"
                                                title="Delete chat"
                                                aria-label="Delete chat"
                                                onClick={(e) => handleDeleteChatSession(e, session.id)}
                                            >
                                                <FiTrash2 size={13} />
                                            </button>
                                        </div>
                                    ))
                                )}
                            </div>
                        </aside>

                        {/* Main Chat Area */}
                        {!selectedPatient ? (
                            <div className="cca-chat-main-empty">
                                {renderEmptyPatientPrompt('Search and select a patient above (or pick a previous conversation on the left) to start chatting.')}
                            </div>
                        ) : (
                            <div className="cca-exact-chat-card cca-chat-dedicated">
                                <div className="cca-exact-chat-header">
                                    <div className="cca-exact-chat-title-group">
                                        <div className="cca-exact-chat-bot-icon">🤖</div>
                                        <div>
                                            <div className="cca-exact-chat-head-row">
                                                <h4>AI Assistant Chat</h4>
                                                <span className="cca-exact-chat-live-badge">Live Clinical Intelligence</span>
                                            </div>
                                            <p className="cca-exact-chat-subtitle">
                                                Patient context: <strong>{selectedPatient.name}</strong> ({selectedPatient.profile?.mrn})
                                                {selectedReport ? ` • Attached report: ${selectedReport.fileName || selectedReport.name}` : ''}
                                            </p>
                                        </div>
                                    </div>

                                    <div className="cca-chat-header-actions">
                                        <button type="button" className="cca-exact-btn-clear-chat" onClick={handleClearChat}>
                                            <FiTrash2 size={13} /> Clear Chat
                                        </button>
                                    </div>
                                </div>

                                <div
                                    ref={chatStreamRef}
                                    className="cca-exact-chat-stream dedicated"
                                    data-lenis-prevent="true"
                                >
                                    {chatMessages.map((msg, i) => (
                                        <AIResponseRenderer
                                            key={i}
                                            content={msg.text}
                                            role={msg.role}
                                            timestamp={msg.timestamp}
                                        />
                                    ))}

                                    {isChatLoading && (
                                        <AIResponseRenderer
                                            role="ai"
                                            isTyping={true}
                                            timestamp={new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                        />
                                    )}
                                    <div ref={chatEndRef} />
                                </div>

                                <div className="cca-chat-quick-chips">
                                    <button
                                        type="button"
                                        className="cca-quick-chip"
                                        onClick={() => handleChatSend('Give 2 to 3 standard evidence-based clinical management options based on this patient context.')}
                                        disabled={isChatLoading || chatDisabled}
                                    >
                                        🩺 Clinical Management
                                    </button>
                                    <button
                                        type="button"
                                        className="cca-quick-chip"
                                        onClick={() => handleChatSend('Analyze all abnormal values in this report and highlight critical parameters.')}
                                        disabled={isChatLoading || chatDisabled}
                                    >
                                        ⚠️ Abnormal Values
                                    </button>
                                    <button
                                        type="button"
                                        className="cca-quick-chip"
                                        onClick={() => handleChatSend('Provide recommended follow-up diagnostic tests and diet/lifestyle guidelines.')}
                                        disabled={isChatLoading || chatDisabled}
                                    >
                                        🥗 Follow-up & Diet
                                    </button>
                                </div>

                                {chatAttachments.length > 0 && (
                                    <div className="cca-chat-attachments-bar">
                                        {chatAttachments.map((file, idx) => (
                                            <div key={`${file.name}-${file.size}-${idx}`} className="cca-chat-attachment-chip">
                                                <span>{file.type === 'application/pdf' || /\.pdf$/i.test(file.name) ? '📄' : '🖼️'}</span>
                                                <span className="cca-chat-attachment-name" title={file.name}>{file.name}</span>
                                                <span className="cca-chat-attachment-size">
                                                    {file.size >= 1024 * 1024
                                                        ? `${(file.size / (1024 * 1024)).toFixed(1)} MB`
                                                        : `${Math.max(1, Math.round(file.size / 1024))} KB`}
                                                </span>
                                                <button
                                                    type="button"
                                                    className="cca-chat-attachment-remove"
                                                    onClick={() => handleRemoveChatAttachment(idx)}
                                                    title="Remove attachment"
                                                    aria-label={`Remove ${file.name}`}
                                                >
                                                    <FiX size={11} />
                                                </button>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                <div className="cca-exact-chat-input-box">
                                    <input
                                        ref={chatFileInputRef}
                                        type="file"
                                        accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
                                        multiple
                                        style={{ display: 'none' }}
                                        onChange={handleChatFileSelect}
                                    />
                                    <div className="cca-exact-chat-input-row">
                                        <div className="cca-chat-input-actions-left">
                                            <button
                                                type="button"
                                                className="cca-chat-ico-btn"
                                                title={chatDisabled ? chatPlaceholder : 'Attach PDF or image report'}
                                                onClick={() => !chatDisabled && chatFileInputRef.current?.click()}
                                                disabled={chatDisabled || isChatLoading}
                                            >
                                                <FiPaperclip size={17} />
                                            </button>
                                            <button
                                                type="button"
                                                className={`cca-chat-ico-btn ${isMicListening ? 'mic-active' : ''}`}
                                                title={isMicListening ? 'Stop voice dictation (Listening...)' : 'Voice dictation'}
                                                onClick={handleToggleMic}
                                                disabled={chatDisabled}
                                            >
                                                <FiMic size={17} />
                                            </button>
                                        </div>

                                        <textarea
                                            rows={1}
                                            className="cca-exact-chat-input"
                                            placeholder={chatPlaceholder}
                                            value={chatInput}
                                            onChange={(e) => setChatInput(e.target.value)}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' && !e.shiftKey) {
                                                    e.preventDefault();
                                                    if (!chatDisabled && (chatInput.trim() || chatAttachments.length > 0) && !isChatLoading) {
                                                        handleChatSend();
                                                    }
                                                }
                                            }}
                                            disabled={chatDisabled}
                                        />

                                        {isMicListening && (
                                            <span className="cca-mic-listening-pill">
                                                <span className="cca-mic-dot" /> Listening
                                            </span>
                                        )}

                                        <button
                                            type="button"
                                            className="cca-exact-btn-send"
                                            onClick={() => handleChatSend()}
                                            disabled={(!chatInput.trim() && chatAttachments.length === 0) || isChatLoading || chatDisabled}
                                            title={chatDisabled ? chatPlaceholder : 'Send message'}
                                        >
                                            <FiSend size={15} />
                                        </button>
                                    </div>

                                    <div className="cca-exact-chat-footer-disclaimer">
                                        <span>✨ Medical365 AI</span> • Advisory clinical insights. Final decisions rest with the treating physician.
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* ── Document Preview Modal ── */}
            {previewDoc && (
                <div className="cca-doc-preview-modal-overlay" onClick={() => setPreviewDoc(null)}>
                    <div className="cca-doc-preview-modal" onClick={e => e.stopPropagation()}>
                        <div className="cca-doc-preview-header">
                            <div className="cca-doc-preview-title">
                                <span className="cca-doc-preview-icon">
                                    {isImageMime(previewDoc.mimeType, previewDoc.url) ? '🖼️' : '📄'}
                                </span>
                                <div>
                                    <h4>{previewDoc.fileName || previewDoc.name || 'Medical Document Preview'}</h4>
                                    <span>{previewDoc.docType || (isPdfMime(previewDoc.mimeType, previewDoc.url) ? 'PDF Document' : 'Medical Image')}</span>
                                </div>
                            </div>
                            <div className="cca-doc-preview-actions">
                                <a
                                    href={previewDoc.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="cca-btn-preview-ext"
                                    title="Open original file in new tab"
                                >
                                    <FiExternalLink size={14} /> Open
                                </a>
                                <button type="button" className="cca-btn-preview-close" onClick={() => setPreviewDoc(null)}>
                                    <FiX size={18} />
                                </button>
                            </div>
                        </div>

                        <div className="cca-doc-preview-canvas" data-lenis-prevent>
                            {isImageMime(previewDoc.mimeType, previewDoc.url) ? (
                                <img
                                    src={previewDoc.url}
                                    alt="Medical Report"
                                    className="cca-doc-preview-img"
                                />
                            ) : (
                                <iframe
                                    src={previewDoc.url}
                                    title="PDF Document Preview"
                                    className="cca-doc-preview-iframe"
                                />
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AIAssistant;
