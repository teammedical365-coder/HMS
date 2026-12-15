import React, { useEffect, useState } from 'react';
import { abdmPhase3API } from '../../utils/abdmApi';
import toast from 'react-hot-toast';
import {
    FiShield,
    FiCheckCircle,
    FiAlertCircle,
    FiRefreshCw,
    FiSearch,
    FiX,
    FiArrowRight,
    FiCreditCard,
    FiDownload,
} from 'react-icons/fi';
import AbdmConsentBlock from './AbdmConsentBlock';
import AbdmAadhaarInput from './AbdmAadhaarInput';
import {
    ABHA_ADDRESS_EXISTS_MESSAGE,
    ABHA_ADDRESS_POLICY_RULES,
    ABHA_EMPTY_MOBILE_SEARCH_MESSAGE,
    INITIAL_ABDM_DECLARATIONS,
    MOBILE_INVALID_MESSAGE,
    getLoggedInWorkerName,
    hasLiveMobileError,
    isAbdmConsentComplete,
    isAbhaAddressAlreadyExistsError,
    validateAadhaarNumber,
    validateAbhaAddressPolicy,
    validateMobileNumber,
} from '../../utils/abdmValidation';
import './AbdmSection.css';

const MODE_TABS = [
    { key: 'create', label: 'Create ABHA' },
    { key: 'link', label: 'ABHA Number' },
    { key: 'address', label: 'ABHA Address' },
    { key: 'aadhaar_login', label: 'Aadhaar Check' },
    { key: 'find_mobile', label: 'Find by Mobile' },
];

function makeSessionId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `reg_${crypto.randomUUID()}`;
    }
    return `reg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Reusable Pre-Registration ABHA Screening & Creation Widget for Hospital & Clinic Intake.
 * Optional and non-blocking: patient registration succeeds normally without ABHA.
 * Compares ABDM-verified demographics against registration form entries to block wrong-person links.
 */
const AbdmRegistrationWidget = ({
    formDemographics = {}, // { name, gender, dob, age, mobile }
    onVerifiedChange,      // ({ sessionId, verifiedAbha, existingPatient, identityCheck }) => void
    onApplyDemographics,   // (suggestedFormFill) => void
    onSelectExistingPatient, // (existingPatient) => void
}) => {
    const [expanded, setExpanded] = useState(false);
    const [sessionId, setSessionId] = useState(() => makeSessionId());
    const [mode, setMode] = useState('link');
    const [step, setStep] = useState(1); // 1 = input, 2 = otp, 3 = verified preview
    const [loading, setLoading] = useState(false);
    const [errorMessage, setErrorMessage] = useState('');
    const [infoBanner, setInfoBanner] = useState('');

    // Form fields
    const [aadhaarNumber, setAadhaarNumber] = useState('');
    const [abhaIdentifier, setAbhaIdentifier] = useState('');
    const [abhaAddress, setAbhaAddress] = useState('');
    const [authMethod, setAuthMethod] = useState('AADHAAR_OTP');
    const [mobile, setMobile] = useState('');
    const [mobileAccounts, setMobileAccounts] = useState([]);
    const [selectedIndex, setSelectedIndex] = useState('');
    const [txnId, setTxnId] = useState('');
    const [otp, setOtp] = useState('');
    const [resendCooldown, setResendCooldown] = useState(0);
    const [resendCount, setResendCount] = useState(0);

    // Consent
    const [language, setLanguage] = useState('en');
    const [consentTemplate, setConsentTemplate] = useState(null);
    const [consentAccepted, setConsentAccepted] = useState(false);
    const [declarations, setDeclarations] = useState(INITIAL_ABDM_DECLARATIONS);
    const [workerConfirmed, setWorkerConfirmed] = useState(false);
    const [beneficiaryConfirmed, setBeneficiaryConfirmed] = useState(false);
    const [recordedConsent, setRecordedConsent] = useState(null);
    const [mobileEdited, setMobileEdited] = useState(false);
    const [mobileFieldTouched, setMobileFieldTouched] = useState(false);
    const [mobileSearchEmpty, setMobileSearchEmpty] = useState(false);

    const workerName = getLoggedInWorkerName();
    const beneficiaryName = formDemographics?.name || '';
    const currentMobile = mobileEdited ? mobile : (formDemographics?.mobile || '');

    // Verified result preview & Pre-Reg post-create enhancements
    const [verifiedData, setVerifiedData] = useState(null);
    const [otpHintMessage, setOtpHintMessage] = useState('');
    const [addressSearchInfo, setAddressSearchInfo] = useState(null);
    const [enrolTxnId, setEnrolTxnId] = useState('');
    const [addressSuggestions, setAddressSuggestions] = useState([]);
    const [customAbhaAddress, setCustomAbhaAddress] = useState('');
    const [customAddressConflict, setCustomAddressConflict] = useState(false);
    const [customAddressSavedMsg, setCustomAddressSavedMsg] = useState('');
    const [preRegEmail, setPreRegEmail] = useState('');
    const [preRegEmailTxn, setPreRegEmailTxn] = useState('');
    const [preRegEmailOtp, setPreRegEmailOtp] = useState('');
    const [preRegMobileTxn, setPreRegMobileTxn] = useState('');
    const [preRegMobileOtp, setPreRegMobileOtp] = useState('');
    const [mediaModal, setMediaModal] = useState(null);

    useEffect(() => {
        const currentUrl = mediaModal?.url;
        return () => {
            if (currentUrl) URL.revokeObjectURL(currentUrl);
        };
    }, [mediaModal?.url]);

    useEffect(() => {
        if (resendCooldown <= 0) return undefined;
        const timer = setTimeout(() => setResendCooldown((prev) => Math.max(0, prev - 1)), 1000);
        return () => clearTimeout(timer);
    }, [resendCooldown]);

    useEffect(() => {
        if (!expanded) return;
        let cancelled = false;
        abdmPhase3API.getConsentTemplate(language)
            .then((res) => {
                if (!cancelled && res?.success) setConsentTemplate(res);
            })
            .catch(() => {
                // Fall back cleanly to built-in PRIVATE v1.4 template
            });
        return () => {
            cancelled = true;
        };
    }, [expanded, language]);

    const extractErr = (err, fallback) =>
        err?.response?.data?.message || err?.message || fallback;

    const isConsentOk = () =>
        isAbdmConsentComplete({
            termsAccepted: consentAccepted,
            declarations,
            workerConfirmed,
            beneficiaryConfirmed,
        });

    const resetWidget = () => {
        const nextId = makeSessionId();
        setSessionId(nextId);
        setStep(1);
        setErrorMessage('');
        setInfoBanner('');
        setAadhaarNumber('');
        setAbhaIdentifier('');
        setAbhaAddress('');
        setOtp('');
        setTxnId('');
        setMobileAccounts([]);
        setSelectedIndex('');
        setResendCooldown(0);
        setResendCount(0);
        setConsentAccepted(false);
        setDeclarations(INITIAL_ABDM_DECLARATIONS);
        setWorkerConfirmed(false);
        setBeneficiaryConfirmed(false);
        setRecordedConsent(null);
        setMobile('');
        setMobileEdited(false);
        setMobileFieldTouched(false);
        setMobileSearchEmpty(false);
        setVerifiedData(null);
        setOtpHintMessage('');
        setAddressSearchInfo(null);
        setEnrolTxnId('');
        setAddressSuggestions([]);
        setCustomAbhaAddress('');
        setCustomAddressConflict(false);
        setCustomAddressSavedMsg('');
        setPreRegEmail('');
        setPreRegEmailTxn('');
        setPreRegEmailOtp('');
        setPreRegMobileTxn('');
        setPreRegMobileOtp('');
        setMediaModal(null);
        if (onVerifiedChange) onVerifiedChange(null);
    };

    const switchTab = (nextMode) => {
        setMode(nextMode);
        setAuthMethod(nextMode === 'address' ? 'MOBILE_OTP' : 'AADHAAR_OTP');
        setStep(1);
        setLoading(false);
        setErrorMessage('');
        setInfoBanner('');
        setAddressSearchInfo(null);
        setOtpHintMessage('');
        setAadhaarNumber('');
        setAbhaIdentifier('');
        setAbhaAddress('');
        setOtp('');
        setTxnId('');
        setResendCooldown(0);
        setResendCount(0);
        setRecordedConsent(null);
        setMobileAccounts([]);
        setSelectedIndex('');
        setMobileFieldTouched(false);
        setMobileSearchEmpty(false);
    };

    const handleBackToStep1 = () => {
        setStep(1);
        setLoading(false);
        setOtp('');
        setTxnId('');
        setResendCooldown(0);
        setResendCount(0);
        setErrorMessage('');
        setInfoBanner('');
        setRecordedConsent(null);
        setMobileSearchEmpty(false);
    };

    const handleToggleExpanded = () => {
        setExpanded((prev) => {
            const next = !prev;
            if (!next && !verifiedData) {
                setStep(1);
                setLoading(false);
                setOtp('');
                setTxnId('');
                setResendCooldown(0);
                setResendCount(0);
                setAadhaarNumber('');
                setErrorMessage('');
                setInfoBanner('');
            }
            return next;
        });
    };

    const recordPreRegConsent = async (purpose) => {
        if (!isConsentOk()) {
            throw new Error('Please review ABDM Consent v1.4 Terms ("I Agree"), check all mandatory declarations (leaving alternate-document declaration unchecked for Aadhaar OTP), and complete both worker and beneficiary confirmations.');
        }
        const saved = await abdmPhase3API.recordConsent({
            sessionId,
            purpose,
            language,
            termsAccepted: consentAccepted,
            declarations,
            workerName,
            workerConfirmed,
            beneficiaryName,
            beneficiaryConfirmed,
        });
        if (saved?.success) setRecordedConsent(saved);
        return saved;
    };

    const handleSearchMobile = async () => {
        setMobileFieldTouched(true);
        setMobileSearchEmpty(false);
        const mobCheck = validateMobileNumber(currentMobile);
        if (!mobCheck.valid) {
            setErrorMessage(mobCheck.error);
            setMobileAccounts([]);
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setInfoBanner('');
        try {
            const res = await abdmPhase3API.searchMobile({ mobile: mobCheck.value });
            setTxnId(res.txnId || '');
            const list = res.accounts || [];
            setMobileAccounts(list);
            if (list.length > 0) {
                setSelectedIndex(String(list[0].index));
            } else {
                setMobileSearchEmpty(true);
                setInfoBanner(ABHA_EMPTY_MOBILE_SEARCH_MESSAGE);
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Mobile ABHA search failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleSearchAddress = async () => {
        const cleanAddr = String(abhaAddress || '').trim();
        if (!cleanAddr.includes('@')) {
            setErrorMessage('Enter a valid ABHA Address (e.g. name@abdm or name@sbx)');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setAddressSearchInfo(null);
        try {
            const res = await abdmPhase3API.searchAddress({ abhaAddress: cleanAddr });
            setAddressSearchInfo(res);
            if (res && res.exists === false) {
                setErrorMessage(res.message || 'No ABHA profile found for this ABHA Address.');
            } else if (Array.isArray(res.authMethods) && res.authMethods.length > 0 && !res.authMethods.includes(authMethod)) {
                setAuthMethod(res.authMethods[0]);
            }
            if (res.alreadyLinkedInFacility) {
                setErrorMessage(`This ABHA Address is already linked to another patient${res.existingPatient?.name ? ` (${res.existingPatient.name} · MRN: ${res.existingPatient.mrn})` : ''} in this facility.`);
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'ABHA Address check failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleStartOtp = async (e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        setErrorMessage('');
        setInfoBanner('');

        // Strict pre-API input validation BEFORE recording consent or dispatching ABDM requests
        let resolvedAadhaar = aadhaarNumber.trim();
        let resolvedMobile = String(currentMobile || '').trim();
        if (mode === 'create' || mode === 'aadhaar_login') {
            const aadhaarCheck = validateAadhaarNumber(aadhaarNumber);
            if (!aadhaarCheck.valid) {
                setErrorMessage(aadhaarCheck.error);
                return;
            }
            resolvedAadhaar = aadhaarCheck.value;
        }
        if (mode === 'create') {
            const mobCheck = validateMobileNumber(resolvedMobile);
            if (!mobCheck.valid) {
                setMobileFieldTouched(true);
                setErrorMessage(mobCheck.error);
                return;
            }
            resolvedMobile = mobCheck.value;
        }
        if (mode === 'link') {
            const digits = String(abhaIdentifier || '').replace(/\D/g, '');
            if (digits.length !== 14) {
                setErrorMessage('Enter the 14-digit ABHA number');
                return;
            }
        }
        if (mode === 'address') {
            const addr = String(abhaAddress || '').trim();
            if (!addr.includes('@')) {
                setErrorMessage('Valid ABHA Address is required');
                return;
            }
        }
        if (mode === 'find_mobile' && (!txnId || !selectedIndex)) {
            setErrorMessage('Search mobile number and select an ABHA account first.');
            return;
        }
        if (!isConsentOk()) {
            setErrorMessage('Please accept ABDM Consent v1.4 Terms ("I Agree"), mandatory declarations, and worker/beneficiary confirmations before requesting OTP.');
            return;
        }

        setLoading(true);
        try {
            const purpose = mode === 'create' ? 'ABHA_CREATION_AADHAAR_OTP' : 'ABHA_VERIFICATION';
            const consentRes = await recordPreRegConsent(purpose);

            const res = await abdmPhase3API.startPreReg({
                sessionId,
                mode,
                aadhaarNumber: resolvedAadhaar,
                abhaIdentifier: abhaIdentifier.trim(),
                abhaAddress: abhaAddress.trim(),
                mobile: resolvedMobile,
                authMethod,
                txnId: mode === 'find_mobile' ? txnId : undefined,
                index: mode === 'find_mobile' ? selectedIndex : undefined,
                consentRecordId: consentRes?.consentId,
            });

            if (res.accountExists === false) {
                setMode('create');
                setStep(1);
                setInfoBanner(res.message || 'No existing ABHA found for this Aadhaar. Switched to Create ABHA.');
                return;
            }
            if (res.success) {
                setTxnId(res.txnId);
                setStep(2);
                setResendCooldown(60);
                setResendCount(0);
                setOtp('');
                setOtpHintMessage(res.message || 'ABDM OTP sent successfully');
                toast.success(res.message || 'ABDM OTP sent successfully');
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Failed to request ABDM OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleResendOtp = async () => {
        if (resendCooldown > 0 || loading) return;
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.resendPreReg({
                sessionId,
                txnId,
                mode,
                aadhaarNumber: aadhaarNumber.trim(),
                abhaIdentifier: abhaIdentifier.trim(),
                abhaAddress: abhaAddress.trim(),
                authMethod,
                index: selectedIndex,
            });
            if (res?.success) {
                setTxnId(res.txnId || txnId);
                setResendCount(res.resendCount ?? resendCount + 1);
                setResendCooldown(60);
                if (res.message) setOtpHintMessage(res.message);
                toast.success(res.message || 'ABDM OTP resent');
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Could not resend OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyOtp = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Enter the 6-digit OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const cleanMob = String(currentMobile || '').replace(/\D/g, '').slice(-10);
            const res = await abdmPhase3API.verifyPreReg({
                sessionId,
                txnId,
                otp: otp.trim(),
                mobile: cleanMob,
                mode,
                formDetails: {
                    name: formDemographics?.name || '',
                    gender: formDemographics?.gender || '',
                    dob: formDemographics?.dob || '',
                    age: formDemographics?.age || '',
                    phone: formDemographics?.mobile || cleanMob,
                },
            });

            if (res.accountExists === false) {
                setMode('create');
                setStep(1);
                setTxnId('');
                setOtp('');
                setInfoBanner(res.message || 'No ABHA found; switched to Create ABHA.');
                return;
            }
            if (res.success && res.verified) {
                const shouldAutoApply = !res.existingPatient && (!res.identityCheck || res.identityCheck.allowAutoLink !== false);
                const enteredAadhaarDigits = String(aadhaarNumber || '').replace(/\D/g, '');
                const apiSuggestedFill = res.verifiedAbha?.suggestedFormFill || null;
                const apiAadhaarDigits = String(apiSuggestedFill?.aadhaarNumber || '').replace(/[\s-]/g, '');
                const resolvedAadhaar = (/^\d{12}$/.test(apiAadhaarDigits))
                    ? apiAadhaarDigits
                    : ((mode === 'create' || mode === 'aadhaar_login') && /^\d{12}$/.test(enteredAadhaarDigits)
                        ? enteredAadhaarDigits
                        : '');
                const resolvedFill = apiSuggestedFill
                    ? {
                        ...apiSuggestedFill,
                        aadhaarNumber: resolvedAadhaar,
                        maskedAadhaar: apiSuggestedFill.maskedAadhaar || res.verifiedAbha?.maskedAadhaar || (resolvedAadhaar ? `XXXX XXXX ${resolvedAadhaar.slice(-4)}` : ''),
                        isAadhaarVerified: Boolean(apiSuggestedFill.isAadhaarVerified || resolvedAadhaar),
                    }
                    : null;
                const enrichedRes = {
                    ...res,
                    verifiedAbha: res.verifiedAbha
                        ? {
                            ...res.verifiedAbha,
                            maskedAadhaar: res.verifiedAbha.maskedAadhaar || resolvedFill?.maskedAadhaar || null,
                            isAadhaarVerified: Boolean(res.verifiedAbha.isAadhaarVerified || resolvedFill?.isAadhaarVerified),
                            suggestedFormFill: resolvedFill || res.verifiedAbha.suggestedFormFill,
                        }
                        : res.verifiedAbha,
                };
                const nextVerified = shouldAutoApply ? { ...enrichedRes, _demographicsApplied: true } : enrichedRes;
                const verifiedEnrolTxn = mode === 'create' ? (res.txnId || txnId) : '';
                setAadhaarNumber(''); // Clear OTP widget Aadhaar input after capturing into registration form fill
                setOtp('');
                setTxnId('');
                setEnrolTxnId(verifiedEnrolTxn);
                setResendCooldown(0);
                setResendCount(0);
                setErrorMessage('');
                setOtpHintMessage('');
                setVerifiedData(nextVerified);
                setStep(3);
                if (mode === 'create' && verifiedEnrolTxn) {
                    abdmPhase3API.getPreRegSuggestions(sessionId, verifiedEnrolTxn)
                        .then((sug) => {
                            if (sug?.success) setAddressSuggestions(sug.abhaAddressList || []);
                        })
                        .catch(() => {});
                }
                if (shouldAutoApply && onApplyDemographics && resolvedFill) {
                    onApplyDemographics(resolvedFill);
                }
                if (onVerifiedChange) onVerifiedChange(nextVerified);
                toast.success('ABHA verified with ABDM!');
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'OTP verification failed'));
        } finally {
            setLoading(false);
        }
    };

    const handlePreRegSaveCustomAddress = async () => {
        const policyCheck = validateAbhaAddressPolicy(customAbhaAddress);
        if (!policyCheck.valid) {
            setCustomAddressConflict(false);
            setErrorMessage(policyCheck.error);
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setCustomAddressConflict(false);
        setCustomAddressSavedMsg('');
        try {
            const res = await abdmPhase3API.createPreRegAbhaAddress({
                sessionId,
                txnId: enrolTxnId || undefined,
                abhaAddress: policyCheck.normalized,
                preferred: 1,
            });
            if (res?.success) {
                toast.success('Custom ABHA address saved for pre-registration!');
                setCustomAddressSavedMsg(`Preferred ABHA Address set: ${res.preferredAbhaAddress || res.maskedAbhaAddress}`);
                setVerifiedData((prev) => {
                    if (!prev) return prev;
                    const updated = {
                        ...prev,
                        verifiedAbha: {
                            ...prev.verifiedAbha,
                            maskedAbhaAddress: res.maskedAbhaAddress || prev.verifiedAbha?.maskedAbhaAddress,
                            preferredAbhaAddress: res.preferredAbhaAddress,
                            abhaAddressList: res.abhaAddressList || prev.verifiedAbha?.abhaAddressList,
                            ...(res.maskedAbhaNumber ? { maskedAbhaNumber: res.maskedAbhaNumber } : {}),
                        },
                    };
                    if (onVerifiedChange) onVerifiedChange(updated);
                    return updated;
                });
            }
        } catch (err) {
            if (isAbhaAddressAlreadyExistsError(err)) {
                setCustomAddressConflict(true);
                setErrorMessage(ABHA_ADDRESS_EXISTS_MESSAGE);
            } else {
                setErrorMessage(extractErr(err, 'Could not save custom ABHA address'));
            }
        } finally {
            setLoading(false);
        }
    };

    const handlePreRegSendMobileOtp = async () => {
        const mob = String(currentMobile || '').replace(/\D/g, '').slice(-10);
        if (mob.length !== 10) {
            setErrorMessage('Enter a valid 10-digit mobile number');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.startPreRegMobile({ sessionId, txnId: enrolTxnId || undefined, mobile: mob });
            if (res?.success) {
                setPreRegMobileTxn(res.txnId);
                toast.success(res.message || 'Secondary mobile OTP sent');
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Failed to send secondary mobile OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handlePreRegVerifyMobileOtp = async () => {
        if (!/^\d{6}$/.test(preRegMobileOtp.trim())) {
            setErrorMessage('Enter 6-digit secondary mobile OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.verifyPreRegMobile({
                sessionId,
                txnId: preRegMobileTxn,
                otp: preRegMobileOtp.trim(),
                mobile: String(currentMobile || '').replace(/\D/g, '').slice(-10),
            });
            if (res?.success) {
                toast.success('Secondary mobile verified on ABHA');
                setPreRegMobileTxn('');
                setPreRegMobileOtp('');
                if (res.maskedMobile) {
                    setVerifiedData((prev) => prev ? { ...prev, verifiedAbha: { ...prev.verifiedAbha, maskedMobile: res.maskedMobile } } : prev);
                }
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Secondary mobile OTP verification failed'));
        } finally {
            setLoading(false);
        }
    };

    const handlePreRegSendEmailOtp = async () => {
        const cleanEmail = String(preRegEmail || '').trim().toLowerCase();
        if (!cleanEmail.includes('@')) {
            setErrorMessage('Enter a valid email address');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.startPreRegEmail({ sessionId, txnId: enrolTxnId || undefined, email: cleanEmail });
            if (res?.success) {
                setPreRegEmailTxn(res.txnId);
                toast.success(res.message || 'Email OTP sent');
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Failed to send email OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handlePreRegVerifyEmailOtp = async () => {
        if (!/^\d{6}$/.test(preRegEmailOtp.trim())) {
            setErrorMessage('Enter 6-digit email OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.verifyPreRegEmail({
                sessionId,
                txnId: preRegEmailTxn,
                otp: preRegEmailOtp.trim(),
                email: String(preRegEmail || '').trim().toLowerCase(),
            });
            if (res?.success) {
                toast.success('Email verified on ABHA profile');
                setPreRegEmailTxn('');
                setPreRegEmailOtp('');
            }
        } catch (err) {
            setErrorMessage(extractErr(err, 'Email OTP verification failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleOpenPreRegMedia = async (kind, format = 'auto') => {
        setLoading(true);
        setErrorMessage('');
        try {
            const blob = kind === 'qr'
                ? await abdmPhase3API.fetchPreRegQrBlob(sessionId)
                : await abdmPhase3API.fetchPreRegCardBlob(sessionId, format);
            const blobType = String(blob?.type || '').toLowerCase();
            const isPdf = blobType.includes('pdf') || (kind === 'card' && format === 'pdf' && !blobType.includes('image/'));
            const ext = isPdf ? 'pdf' : 'png';
            const url = URL.createObjectURL(blob);
            setMediaModal((prev) => {
                if (prev?.url) URL.revokeObjectURL(prev.url);
                return {
                    kind,
                    url,
                    format,
                    isPdf,
                    title: kind === 'qr' ? 'Pre-Registration ABHA QR' : `Pre-Registration ABHA Card (${isPdf ? 'PDF' : 'PNG'})`,
                    filename: kind === 'qr' ? `abha-qr.${ext}` : `abha-card.${ext}`,
                };
            });
        } catch (err) {
            setErrorMessage(extractErr(err, 'Could not load ABHA card/QR for pre-registration session'));
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="abdm-section-card" style={{ marginBottom: '18px', borderColor: '#bfdbfe' }}>
            <div className="abdm-section-header" style={{ marginBottom: expanded || verifiedData ? '14px' : 0, paddingBottom: expanded || verifiedData ? '12px' : 0, borderBottom: expanded || verifiedData ? '1px solid #f1f5f9' : 'none' }}>
                <div className="abdm-title-wrapper">
                    <span className="abdm-gov-logo"><FiShield /></span>
                    <div>
                        <h4 className="abdm-heading">
                            ABHA / ABDM Integration (Optional)
                            {verifiedData?.verified && (
                                <span className="abdm-badge abdm-badge-verified" style={{ marginLeft: '6px' }}>
                                    <FiCheckCircle /> Pre-Verified
                                </span>
                            )}
                        </h4>
                        <p className="abdm-subheading">
                            Link existing ABHA, verify with Aadhaar, or create new ABHA. Patient can also register normally without ABHA.
                        </p>
                    </div>
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    {verifiedData && (
                        <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={resetWidget}>
                            <FiX /> Clear ABHA
                        </button>
                    )}
                    <button
                        type="button"
                        className="abdm-btn abdm-btn-outline abdm-btn-sm"
                        onClick={handleToggleExpanded}
                    >
                        {expanded ? 'Hide ABHA Panel' : (verifiedData ? 'View Verified ABHA' : 'Verify / Create ABHA')}
                    </button>
                </div>
            </div>

            {expanded && (
                <div>
                    {step < 3 && (
                        <div className="abdm-mode-tabs">
                            {MODE_TABS.map((t) => (
                                <button
                                    key={t.key}
                                    type="button"
                                    className={`abdm-mode-tab ${mode === t.key ? 'active' : ''}`}
                                    onClick={() => switchTab(t.key)}
                                >
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    )}

                    {infoBanner && <div className="abdm-alert-box abdm-alert-info">{infoBanner}</div>}
                    {errorMessage && (
                        <div className="abdm-alert-box abdm-alert-warning">
                            <FiAlertCircle style={{ marginRight: '6px' }} /> {errorMessage}
                        </div>
                    )}

                    {step === 1 && (
                        <div>
                            <div className="abdm-form-group">
                                {mode === 'link' && (
                                    <>
                                        <label className="abdm-input-label">14-Digit ABHA Number</label>
                                        <input
                                            type="text"
                                            className="abdm-input"
                                            placeholder="XX-XXXX-XXXX-XXXX"
                                            value={abhaIdentifier}
                                            onChange={(e) => setAbhaIdentifier(e.target.value)}
                                        />
                                        <select className="abdm-input" style={{ marginTop: '8px' }} value={authMethod} onChange={(e) => setAuthMethod(e.target.value)}>
                                            <option value="AADHAAR_OTP">Aadhaar OTP (Registered Mobile)</option>
                                            <option value="MOBILE_OTP">Mobile OTP (ABHA Registered Mobile)</option>
                                        </select>
                                    </>
                                )}

                                {mode === 'address' && (
                                    <>
                                        <label className="abdm-input-label">ABHA Address</label>
                                        <div className="abdm-inline-row">
                                            <input
                                                type="text"
                                                className="abdm-input"
                                                placeholder="patientname@abdm or @sbx"
                                                value={abhaAddress}
                                                onChange={(e) => {
                                                    setAbhaAddress(e.target.value);
                                                    setAddressSearchInfo(null);
                                                }}
                                            />
                                            <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleSearchAddress} disabled={loading}>
                                                <FiSearch /> Check
                                            </button>
                                        </div>
                                        {addressSearchInfo && (
                                            <p className="abdm-input-hint">
                                                {addressSearchInfo.exists === false
                                                    ? 'Status: NOT_FOUND'
                                                    : <>Status: <strong>{addressSearchInfo.status}</strong> {addressSearchInfo.maskedAbhaNumber ? `| ABHA: ${addressSearchInfo.maskedAbhaNumber}` : ''} {addressSearchInfo.authMethods?.length ? `| Methods: ${addressSearchInfo.authMethods.join(', ')}` : ''}</>}
                                            </p>
                                        )}
                                        <select className="abdm-input" style={{ marginTop: '8px' }} value={authMethod} onChange={(e) => setAuthMethod(e.target.value)}>
                                            {(!addressSearchInfo?.authMethods?.length || addressSearchInfo.authMethods.includes('MOBILE_OTP')) && (
                                                <option value="MOBILE_OTP">Mobile OTP</option>
                                            )}
                                            {(!addressSearchInfo?.authMethods?.length || addressSearchInfo.authMethods.includes('AADHAAR_OTP')) && (
                                                <option value="AADHAAR_OTP">Aadhaar OTP</option>
                                            )}
                                        </select>
                                    </>
                                )}

                                {(mode === 'create' || mode === 'aadhaar_login') && (
                                    <>
                                        <AbdmAadhaarInput
                                            id={`abdm-prereg-aadhaar-${mode}`}
                                            label="12-Digit Aadhaar Number"
                                            value={aadhaarNumber}
                                            onChange={setAadhaarNumber}
                                        />
                                        {mode === 'create' && (
                                            <div className="abdm-form-group">
                                                <label className="abdm-input-label" htmlFor="abdm-prereg-create-mobile">10-Digit Mobile for ABHA Profile</label>
                                                <input
                                                    id="abdm-prereg-create-mobile"
                                                    type="tel"
                                                    inputMode="numeric"
                                                    className={`abdm-input ${(hasLiveMobileError(currentMobile) || (mobileFieldTouched && !validateMobileNumber(currentMobile).valid)) ? 'abdm-input-error' : ''}`}
                                                    placeholder="10-digit Mobile Number"
                                                    value={currentMobile}
                                                    onChange={(e) => {
                                                        setMobileEdited(true);
                                                        setMobile(e.target.value);
                                                    }}
                                                    onBlur={() => setMobileFieldTouched(true)}
                                                />
                                                {(hasLiveMobileError(currentMobile) || (mobileFieldTouched && !validateMobileNumber(currentMobile).valid)) && (
                                                    <p className="abdm-field-error" role="alert">
                                                        {MOBILE_INVALID_MESSAGE}
                                                    </p>
                                                )}
                                            </div>
                                        )}
                                    </>
                                )}

                                {mode === 'find_mobile' && (
                                    <>
                                        <label className="abdm-input-label" htmlFor="abdm-prereg-find-mobile">Search Forgotten ABHA by 10-Digit Mobile</label>
                                        <div className="abdm-inline-row">
                                            <input
                                                id="abdm-prereg-find-mobile"
                                                type="tel"
                                                inputMode="numeric"
                                                className={`abdm-input ${(hasLiveMobileError(currentMobile) || (mobileFieldTouched && !validateMobileNumber(currentMobile).valid)) ? 'abdm-input-error' : ''}`}
                                                placeholder="10-digit Mobile Number"
                                                value={currentMobile}
                                                onChange={(e) => {
                                                    setMobileEdited(true);
                                                    setMobileSearchEmpty(false);
                                                    setMobile(e.target.value);
                                                }}
                                                onBlur={() => setMobileFieldTouched(true)}
                                            />
                                            <button type="button" className="abdm-btn abdm-btn-secondary abdm-btn-sm" onClick={handleSearchMobile} disabled={loading}>
                                                <FiSearch /> Search
                                            </button>
                                        </div>
                                        {(hasLiveMobileError(currentMobile) || (mobileFieldTouched && !validateMobileNumber(currentMobile).valid)) && (
                                            <p className="abdm-field-error" role="alert">
                                                {MOBILE_INVALID_MESSAGE}
                                            </p>
                                        )}
                                        {mobileSearchEmpty && mobileAccounts.length === 0 && (
                                            <div className="abdm-action-row" style={{ marginTop: '10px', gap: '8px', flexWrap: 'wrap' }}>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                    onClick={() => switchTab('create')}
                                                >
                                                    Create ABHA
                                                </button>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                    onClick={() => {
                                                        setMobile('');
                                                        setMobileEdited(true);
                                                        setMobileSearchEmpty(false);
                                                        setInfoBanner('');
                                                        setErrorMessage('');
                                                    }}
                                                >
                                                    Try Another Mobile
                                                </button>
                                            </div>
                                        )}
                                        {mobileAccounts.length > 0 && (
                                            <div className="abdm-account-list">
                                                {mobileAccounts.map((acc) => (
                                                    <label key={acc.index} className={`abdm-account-option ${selectedIndex === String(acc.index) ? 'selected' : ''}`}>
                                                        <input
                                                            type="radio"
                                                            name="preRegFindMobileAcc"
                                                            checked={selectedIndex === String(acc.index)}
                                                            onChange={() => setSelectedIndex(String(acc.index))}
                                                        />
                                                        <div>
                                                            <div style={{ fontWeight: 600, fontSize: '13px' }}>{acc.name}</div>
                                                            <div style={{ fontSize: '12px', color: '#475569' }}>
                                                                {acc.maskedAbhaNumber} {acc.maskedAbhaAddress ? `| ${acc.maskedAbhaAddress}` : ''}
                                                            </div>
                                                        </div>
                                                    </label>
                                                ))}
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>

                            <AbdmConsentBlock
                                language={language}
                                onLanguageChange={setLanguage}
                                consentTemplate={consentTemplate}
                                termsAccepted={consentAccepted}
                                onTermsChange={setConsentAccepted}
                                declarations={declarations}
                                onDeclarationChange={(key, checked) =>
                                    setDeclarations((prev) => ({ ...prev, [key]: checked }))
                                }
                                workerName={workerName}
                                workerConfirmed={workerConfirmed}
                                onWorkerConfirmedChange={setWorkerConfirmed}
                                beneficiaryName={beneficiaryName}
                                beneficiaryConfirmed={beneficiaryConfirmed}
                                onBeneficiaryConfirmedChange={setBeneficiaryConfirmed}
                                recordedConsent={recordedConsent}
                            />

                            {(mode !== 'find_mobile' || mobileAccounts.length > 0) && (
                                <button
                                    type="button"
                                    className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                    onClick={handleStartOtp}
                                    disabled={loading}
                                >
                                    {loading ? 'Requesting OTP...' : 'Send ABDM OTP'} <FiArrowRight />
                                </button>
                            )}
                        </div>
                    )}

                    {step === 2 && (
                        <div>
                            {otpHintMessage && (
                                <div className="abdm-alert-box abdm-alert-info" style={{ marginBottom: '10px' }}>
                                    {otpHintMessage}
                                </div>
                            )}
                            <div className="abdm-form-group">
                                <label className="abdm-input-label">Enter 6-Digit ABDM OTP</label>
                                <div className="abdm-inline-row" style={{ flexWrap: 'wrap' }}>
                                    <input
                                        type="text"
                                        className="abdm-input"
                                        maxLength="6"
                                        placeholder="••••••"
                                        value={otp}
                                        onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                                        style={{ maxWidth: '180px', letterSpacing: '4px', textAlign: 'center', fontWeight: 700 }}
                                    />
                                    <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={handleVerifyOtp} disabled={loading || otp.length !== 6}>
                                        {loading ? 'Verifying...' : 'Verify OTP'}
                                    </button>
                                    <button
                                        type="button"
                                        className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                        onClick={handleResendOtp}
                                        disabled={loading || resendCooldown > 0 || resendCount >= 2}
                                    >
                                        <FiRefreshCw /> {resendCooldown > 0 ? `Resend (${resendCooldown}s)` : 'Resend OTP'}
                                    </button>
                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleBackToStep1} disabled={loading}>
                                        Back
                                    </button>
                                </div>
                                <p className="abdm-input-hint" style={{ marginTop: '6px' }}>
                                    Resends used: {resendCount}/2
                                </p>
                            </div>
                        </div>
                    )}

                    {step === 3 && verifiedData?.verifiedAbha && (
                        <div>
                            <div className="abdm-verified-grid" style={{ marginBottom: '10px' }}>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">ABDM Holder Name</span>
                                    <span className="abdm-field-val">{verifiedData.verifiedAbha.abhaName || 'N/A'}</span>
                                </div>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">ABHA Number / Address</span>
                                    <span className="abdm-field-val">
                                        {verifiedData.verifiedAbha.maskedAbhaNumber || '—'} | {verifiedData.verifiedAbha.preferredAbhaAddress || verifiedData.verifiedAbha.maskedAbhaAddress || '—'}
                                    </span>
                                </div>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">Verified Demographics</span>
                                    <span className="abdm-field-val">
                                        {verifiedData.verifiedAbha.gender || '—'} · {verifiedData.verifiedAbha.dob || verifiedData.verifiedAbha.yearOfBirth || '—'} · {verifiedData.verifiedAbha.kycVerified ? 'eKYC Verified' : 'Self-Declared'}
                                    </span>
                                </div>
                                {(verifiedData.verifiedAbha.maskedMobile || verifiedData.verifiedAbha.email || verifiedData.verifiedAbha.stateName) && (
                                    <div className="abdm-field-box">
                                        <span className="abdm-field-label">Contact &amp; Location</span>
                                        <span className="abdm-field-val">
                                            {[verifiedData.verifiedAbha.maskedMobile, verifiedData.verifiedAbha.email, verifiedData.verifiedAbha.districtName, verifiedData.verifiedAbha.stateName, verifiedData.verifiedAbha.pincode].filter(Boolean).join(' · ')}
                                        </span>
                                    </div>
                                )}
                            </div>

                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenPreRegMedia('card', 'auto')} disabled={loading}>
                                    <FiCreditCard /> Preview ABHA Card (PDF/PNG)
                                </button>
                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenPreRegMedia('qr')} disabled={loading}>
                                    <FiDownload /> Preview ABHA QR
                                </button>
                            </div>

                            {mode === 'create' && (
                                <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '10px 12px', marginBottom: '10px', background: '#f8fafc' }}>
                                    <div style={{ fontWeight: 700, fontSize: '0.84rem', marginBottom: '6px', color: '#0f172a' }}>
                                        Pre-Registration Custom ABHA Address &amp; Optional Verification
                                    </div>
                                    {addressSuggestions.length > 0 && (
                                        <div className="abdm-suggestion-chips" style={{ marginBottom: '8px' }}>
                                            {addressSuggestions.map((s) => (
                                                <button
                                                    key={s}
                                                    type="button"
                                                    className="abdm-chip-btn"
                                                    onClick={() => {
                                                        setCustomAbhaAddress(s);
                                                        setCustomAddressConflict(false);
                                                        setErrorMessage('');
                                                    }}
                                                >
                                                    {s}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                    {(() => {
                                        const policy = validateAbhaAddressPolicy(customAbhaAddress);
                                        return (
                                            <div className="abdm-form-group" style={{ marginBottom: '8px' }}>
                                                <div className="abdm-inline-row">
                                                    <input
                                                        type="text"
                                                        className={`abdm-input ${!policy.empty && !policy.valid ? 'abdm-input-error' : ''}`}
                                                        placeholder="customname@sbx (8-18 chars)"
                                                        value={customAbhaAddress}
                                                        onChange={(e) => {
                                                            setCustomAbhaAddress(e.target.value);
                                                            setCustomAddressConflict(false);
                                                        }}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                        onClick={handlePreRegSaveCustomAddress}
                                                        disabled={loading || !policy.valid}
                                                    >
                                                        Save Address
                                                    </button>
                                                </div>
                                                {!policy.empty && !policy.valid && (
                                                    <p className="abdm-field-error">{policy.error}</p>
                                                )}
                                                {customAddressConflict && (
                                                    <p className="abdm-field-error">
                                                        {ABHA_ADDRESS_EXISTS_MESSAGE} {ABHA_ADDRESS_POLICY_RULES[0].label}
                                                    </p>
                                                )}
                                                {customAddressSavedMsg && (
                                                    <p className="abdm-input-hint" style={{ color: '#047857', fontWeight: 600 }}>{customAddressSavedMsg}</p>
                                                )}
                                            </div>
                                        );
                                    })()}
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' }}>
                                        <div>
                                            {!preRegMobileTxn ? (
                                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handlePreRegSendMobileOtp} disabled={loading}>
                                                    Verify Secondary Mobile OTP ({currentMobile || '—'})
                                                </button>
                                            ) : (
                                                <div className="abdm-inline-row">
                                                    <input
                                                        type="text"
                                                        className="abdm-input"
                                                        maxLength="6"
                                                        placeholder="Mobile OTP"
                                                        value={preRegMobileOtp}
                                                        onChange={(e) => setPreRegMobileOtp(e.target.value.replace(/\D/g, ''))}
                                                    />
                                                    <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={handlePreRegVerifyMobileOtp} disabled={loading}>
                                                        Verify
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                        <div>
                                            {!preRegEmailTxn ? (
                                                <div className="abdm-inline-row">
                                                    <input
                                                        type="email"
                                                        className="abdm-input"
                                                        placeholder="Optional email to verify"
                                                        value={preRegEmail}
                                                        onChange={(e) => setPreRegEmail(e.target.value)}
                                                    />
                                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handlePreRegSendEmailOtp} disabled={loading}>
                                                        Email OTP
                                                    </button>
                                                </div>
                                            ) : (
                                                <div className="abdm-inline-row">
                                                    <input
                                                        type="text"
                                                        className="abdm-input"
                                                        maxLength="6"
                                                        placeholder="Email OTP"
                                                        value={preRegEmailOtp}
                                                        onChange={(e) => setPreRegEmailOtp(e.target.value.replace(/\D/g, ''))}
                                                    />
                                                    <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={handlePreRegVerifyEmailOtp} disabled={loading}>
                                                        Verify
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            )}

                            {verifiedData.existingPatient && (
                                <div className="abdm-alert-box abdm-alert-warning" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                                    <span>
                                        This ABHA is already linked in this facility to <strong>{verifiedData.existingPatient.name}</strong> (MRN: {verifiedData.existingPatient.mrn}).
                                    </span>
                                    {onSelectExistingPatient && (
                                        <button
                                            type="button"
                                            className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                            onClick={() => onSelectExistingPatient(verifiedData.existingPatient)}
                                        >
                                            Select Existing Patient
                                        </button>
                                    )}
                                </div>
                            )}

                            {verifiedData.identityCheck && !verifiedData.identityCheck.allowAutoLink && (
                                <div className="abdm-alert-box abdm-alert-warning" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                                    <span>
                                        <strong>Identity Mismatch ({verifiedData.identityCheck.decision}):</strong>{' '}
                                        {(verifiedData.identityCheck.reasons || []).join('; ')}.{' '}
                                        Registration can proceed safely without ABHA, or align the form with the verified ABHA holder.
                                    </span>
                                    {!verifiedData.existingPatient && onApplyDemographics && verifiedData.verifiedAbha?.suggestedFormFill && (
                                        <button
                                            type="button"
                                            className="abdm-btn abdm-btn-secondary abdm-btn-sm"
                                            onClick={() => {
                                                const updated = { ...verifiedData, _demographicsApplied: true };
                                                onApplyDemographics(verifiedData.verifiedAbha.suggestedFormFill);
                                                setVerifiedData(updated);
                                                if (onVerifiedChange) onVerifiedChange(updated);
                                            }}
                                        >
                                            Apply &amp; Lock Verified Demographics
                                        </button>
                                    )}
                                </div>
                            )}

                            {(!verifiedData.identityCheck || verifiedData.identityCheck.allowAutoLink) && !verifiedData.existingPatient && (
                                <div className="abdm-alert-box abdm-alert-info" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                                    <span>
                                        ABHA verified — verified demographic fields are locked read-only and will link automatically upon patient registration. Click Clear ABHA above to unlock.
                                    </span>
                                    {onApplyDemographics && verifiedData.verifiedAbha.suggestedFormFill && (
                                        <button
                                            type="button"
                                            className="abdm-btn abdm-btn-secondary abdm-btn-sm"
                                            onClick={() => {
                                                const updated = { ...verifiedData, _demographicsApplied: true };
                                                onApplyDemographics(verifiedData.verifiedAbha.suggestedFormFill);
                                                setVerifiedData(updated);
                                                if (onVerifiedChange) onVerifiedChange(updated);
                                            }}
                                        >
                                            Fill Verified Demographics into Form
                                        </button>
                                    )}
                                </div>
                            )}
                            {mediaModal && (
                                <div className="abdm-modal-overlay" onClick={() => setMediaModal(null)}>
                                    <div className="abdm-modal-card" style={{ maxWidth: mediaModal.isPdf ? '760px' : undefined }} onClick={(e) => e.stopPropagation()}>
                                        <div className="abdm-modal-header">
                                            <h3 className="abdm-modal-title">{mediaModal.title}</h3>
                                            <button type="button" className="abdm-modal-close-btn" onClick={() => setMediaModal(null)}>
                                                <FiX />
                                            </button>
                                        </div>
                                        <div className="abdm-modal-body abdm-media-preview">
                                            {mediaModal.kind === 'card' && (
                                                <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginBottom: '8px' }}>
                                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenPreRegMedia('card', 'pdf')} disabled={loading}>
                                                        Load PDF
                                                    </button>
                                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenPreRegMedia('card', 'png')} disabled={loading}>
                                                        Load PNG
                                                    </button>
                                                </div>
                                            )}
                                            {mediaModal.isPdf ? (
                                                <iframe title={mediaModal.title} src={mediaModal.url} style={{ width: '100%', height: '460px', border: '1px solid #e2e8f0', borderRadius: '8px' }} />
                                            ) : (
                                                <img src={mediaModal.url} alt={mediaModal.title} />
                                            )}
                                        </div>
                                        <div className="abdm-modal-footer">
                                            <button type="button" className="abdm-btn abdm-btn-outline" onClick={() => setMediaModal(null)}>Close</button>
                                            <a href={mediaModal.url} download={mediaModal.filename} className="abdm-btn abdm-btn-primary" style={{ textDecoration: 'none' }}>
                                                <FiDownload /> Download {mediaModal.isPdf ? 'PDF' : 'Image'}
                                            </a>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default AbdmRegistrationWidget;
