import React, { useEffect, useMemo, useRef, useState } from 'react';
import { abdmPhase3API } from '../../utils/abdmApi';
import { getCurrentAuthUser, resolveNormalizedAbhaRole } from '../../utils/abdmAccess';
import toast from 'react-hot-toast';
import {
    FiShield,
    FiCheckCircle,
    FiAlertCircle,
    FiX,
    FiLink2,
    FiPlusCircle,
    FiArrowRight,
    FiRefreshCw,
    FiDownload,
    FiCreditCard,
    FiSmartphone,
    FiSearch,
    FiTrash2,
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
    { key: 'link', label: 'ABHA Number' },
    { key: 'address', label: 'ABHA Address' },
    { key: 'aadhaar_login', label: 'Aadhaar Check' },
    { key: 'find_mobile', label: 'Find by Mobile' },
    { key: 'create', label: 'Create ABHA' },
];

const AbdmSection = ({
    patient,
    onPatientUpdate,
    compact = false,
    loadingStatus = false,
    statusError = '',
    portalContext = 'auto',
    authUser = null,
}) => {
    const abdm = patient?.abdm || {};
    const isVerified = Boolean(abdm.isVerified);
    const patientId = patient?._id || patient?.id;
    const isPatientPortal = useMemo(() => {
        if (portalContext === 'patient') return true;
        if (portalContext === 'staff') return false;
        const resolvedUser = authUser || getCurrentAuthUser({ context: 'auto' });
        const roleCompact = resolveNormalizedAbhaRole(resolvedUser).replace(/[\s_&-]+/g, '');
        return roleCompact === 'patient';
    }, [portalContext, authUser]);
    const apiRequestOpts = useMemo(
        () => (isPatientPortal ? { authScope: 'patient' } : {}),
        [isPatientPortal]
    );

    // Modal & flow state
    // modalMode: 'link' | 'create' | 'address' | 'aadhaar_login' | 'find_mobile' | 'update_mobile' | 'custom_address' | 'unlink' | null
    const [modalMode, setModalMode] = useState(null);
    const [step, setStep] = useState(1); // 1 = input, 2 = OTP, 3 = post-create setup
    const [loading, setLoading] = useState(false);
    const [errorMessage, setErrorMessage] = useState('');
    const [infoBanner, setInfoBanner] = useState('');

    // Form inputs (never stored in localStorage/sessionStorage)
    const [abhaIdentifier, setAbhaIdentifier] = useState('');
    const [abhaAddressInput, setAbhaAddressInput] = useState('');
    const [authMethod, setAuthMethod] = useState('AADHAAR_OTP');
    const [aadhaarInput, setAadhaarInput] = useState('');
    const [txnId, setTxnId] = useState('');
    const [otp, setOtp] = useState('');
    const [mobileInput, setMobileInput] = useState(patient?.phone || patient?.mobile || '');
    const [emailInput, setEmailInput] = useState(patient?.email || '');

    // OTP Resend tracking
    const [resendCooldown, setResendCooldown] = useState(0);
    const [resendCount, setResendCount] = useState(0);
    const [maxResends, setMaxResends] = useState(2);

    // Search & address discovery state
    const [addressInfo, setAddressInfo] = useState(null);
    const [mobileSearchResults, setMobileSearchResults] = useState([]);
    const [mobileSearchEmpty, setMobileSearchEmpty] = useState(false);
    const [selectedAccountIndex, setSelectedAccountIndex] = useState('');
    const [addressSuggestions, setAddressSuggestions] = useState([]);
    const [customAbhaAddress, setCustomAbhaAddress] = useState('');
    const [customAddressConflict, setCustomAddressConflict] = useState(false);
    const customAddressInputRef = useRef(null);
    const [postCreateMobileOtpTxn, setPostCreateMobileOtpTxn] = useState('');
    const [postCreateMobileOtp, setPostCreateMobileOtp] = useState('');
    const [postCreateEmailOtpTxn, setPostCreateEmailOtpTxn] = useState('');
    const [postCreateEmailOtp, setPostCreateEmailOtp] = useState('');

    // Consent v1.4 state
    const [consentLanguage, setConsentLanguage] = useState('en');
    const [consentTemplate, setConsentTemplate] = useState(null);
    const [consentAccepted, setConsentAccepted] = useState(false);
    const [declarations, setDeclarations] = useState(INITIAL_ABDM_DECLARATIONS);
    const [workerConfirmed, setWorkerConfirmed] = useState(false);
    const [beneficiaryConfirmed, setBeneficiaryConfirmed] = useState(false);
    const [recordedConsent, setRecordedConsent] = useState(null);
    const [mobileFieldTouched, setMobileFieldTouched] = useState(false);

    const workerName = getLoggedInWorkerName();
    const beneficiaryName = patient?.name || '';

    // Media preview & unlink state
    const [mediaModal, setMediaModal] = useState(null); // { kind: 'card'|'qr', url, title, filename, contentType, isPdf }
    const [liveProfile, setLiveProfile] = useState(null);
    const [loadingLiveProfile, setLoadingLiveProfile] = useState(false);
    const [otpHintMessage, setOtpHintMessage] = useState('');
    const [lookupResult, setLookupResult] = useState(null);
    const [secondaryMobileCooldown, setSecondaryMobileCooldown] = useState(0);
    const [secondaryEmailCooldown, setSecondaryEmailCooldown] = useState(0);
    const [customAddressSavedMsg, setCustomAddressSavedMsg] = useState('');
    const [unlinkReason, setUnlinkReason] = useState('');
    const [requiresMobilePrompt, setRequiresMobilePrompt] = useState(false);
    const [reauthNeededMessage, setReauthNeededMessage] = useState('');
    const [reviewConflict, setReviewConflict] = useState(null);
    const [reviewReason, setReviewReason] = useState('');
    const [skipped, setSkipped] = useState(false);
    const [showConsentHistory, setShowConsentHistory] = useState(false);
    const [consentHistory, setConsentHistory] = useState([]);
    const [loadingHistory, setLoadingHistory] = useState(false);
    const [withdrawReason, setWithdrawReason] = useState('');

    // Countdown tick for resend OTP
    useEffect(() => {
        if (resendCooldown <= 0) return undefined;
        const timer = setTimeout(() => setResendCooldown((prev) => Math.max(0, prev - 1)), 1000);
        return () => clearTimeout(timer);
    }, [resendCooldown]);

    useEffect(() => {
        if (secondaryMobileCooldown <= 0) return undefined;
        const timer = setTimeout(() => setSecondaryMobileCooldown((prev) => Math.max(0, prev - 1)), 1000);
        return () => clearTimeout(timer);
    }, [secondaryMobileCooldown]);

    useEffect(() => {
        if (secondaryEmailCooldown <= 0) return undefined;
        const timer = setTimeout(() => setSecondaryEmailCooldown((prev) => Math.max(0, prev - 1)), 1000);
        return () => clearTimeout(timer);
    }, [secondaryEmailCooldown]);

    // Revoke Blob object URL when media modal closes/unmounts
    useEffect(() => {
        const currentUrl = mediaModal?.url;
        return () => {
            if (currentUrl) URL.revokeObjectURL(currentUrl);
        };
    }, [mediaModal?.url]);

    const resetTransientInputs = () => {
        setErrorMessage('');
        setInfoBanner('');
        setAbhaIdentifier('');
        setAbhaAddressInput('');
        setAadhaarInput('');
        setOtp('');
        setTxnId('');
        setResendCooldown(0);
        setResendCount(0);
        setMaxResends(2);
        setAddressInfo(null);
        setMobileSearchResults([]);
        setMobileSearchEmpty(false);
        setSelectedAccountIndex('');
        setAddressSuggestions([]);
        setCustomAbhaAddress('');
        setCustomAddressConflict(false);
        setPostCreateMobileOtpTxn('');
        setPostCreateMobileOtp('');
        setPostCreateEmailOtpTxn('');
        setPostCreateEmailOtp('');
        setOtpHintMessage('');
        setLookupResult(null);
        setSecondaryMobileCooldown(0);
        setSecondaryEmailCooldown(0);
        setCustomAddressSavedMsg('');
        setConsentAccepted(false);
        setDeclarations(INITIAL_ABDM_DECLARATIONS);
        setWorkerConfirmed(false);
        setBeneficiaryConfirmed(false);
        setRecordedConsent(null);
        setMobileFieldTouched(false);
        setUnlinkReason('');
        setReviewConflict(null);
        setReviewReason('');
    };

    const patientContactsRef = useRef({
        mobile: patient?.phone || patient?.mobile || '',
        email: patient?.email || '',
    });

    useEffect(() => {
        patientContactsRef.current = {
            mobile: patient?.phone || patient?.mobile || '',
            email: patient?.email || '',
        };
    }, [patient?.phone, patient?.mobile, patient?.email]);

    // Reset transient modal/wizard state when switching between patients while mounted
    useEffect(() => {
        let cancelled = false;
        const resetTimer = setTimeout(() => {
            if (cancelled) return;
            setModalMode(null);
            setStep(1);
            setLoading(false);
            setLoadingHistory(false);
            setMediaModal(null);
            setSkipped(false);
            setShowConsentHistory(false);
            setConsentHistory([]);
            setWithdrawReason('');
            setRequiresMobilePrompt(false);
            setReauthNeededMessage('');
            setMobileInput(patientContactsRef.current.mobile);
            setEmailInput(patientContactsRef.current.email);
            resetTransientInputs();
        }, 0);
        return () => {
            cancelled = true;
            clearTimeout(resetTimer);
        };
    }, [patientId]);

    const loadConsentTemplate = async (lang = 'en') => {
        try {
            const res = await abdmPhase3API.getConsentTemplate(lang, apiRequestOpts);
            if (res?.success) setConsentTemplate(res);
        } catch {
            // Fall back cleanly to built-in v1.4 template copy
        }
    };

    const openModal = (mode) => {
        resetTransientInputs();
        setModalMode(mode);
        setStep(1);
        setMobileInput(patient?.phone || patient?.mobile || '');
        setEmailInput(patient?.email || '');
        setAuthMethod(mode === 'address' ? 'MOBILE_OTP' : 'AADHAAR_OTP');
        if (['create', 'link', 'address', 'aadhaar_login', 'find_mobile', 'update_mobile'].includes(mode)) {
            loadConsentTemplate(consentLanguage);
        }
    };

    const switchModeTab = (nextMode) => {
        setLoading(false);
        setErrorMessage('');
        setInfoBanner('');
        setReviewConflict(null);
        setReviewReason('');
        setStep(1);
        setAbhaIdentifier('');
        setAbhaAddressInput('');
        setAadhaarInput('');
        setOtp('');
        setTxnId('');
        setResendCooldown(0);
        setResendCount(0);
        setAddressInfo(null);
        setMobileSearchResults([]);
        setMobileSearchEmpty(false);
        setAddressSuggestions([]);
        setCustomAbhaAddress('');
        setCustomAddressConflict(false);
        setSelectedAccountIndex('');
        setPostCreateMobileOtpTxn('');
        setPostCreateMobileOtp('');
        setPostCreateEmailOtpTxn('');
        setPostCreateEmailOtp('');
        setRecordedConsent(null);
        setMobileFieldTouched(false);
        setModalMode(nextMode);
        setAuthMethod(nextMode === 'address' ? 'MOBILE_OTP' : 'AADHAAR_OTP');
    };

    const handleBackToInputStep = () => {
        setStep(1);
        setLoading(false);
        setOtp('');
        setTxnId('');
        setResendCooldown(0);
        setResendCount(0);
        setErrorMessage('');
        setInfoBanner('');
        setReviewConflict(null);
        setReviewReason('');
        setRecordedConsent(null);
    };

    const closeModal = () => {
        setModalMode(null);
        setStep(1);
        setLoading(false);
        resetTransientInputs();
    };

    const closeMediaModal = () => {
        setMediaModal(null);
    };

    const handleLanguageChange = (lang) => {
        setConsentLanguage(lang);
        loadConsentTemplate(lang);
    };

    const isConsentComplete = () =>
        isAbdmConsentComplete({
            termsAccepted: consentAccepted,
            declarations,
            workerConfirmed,
            beneficiaryConfirmed,
        });

    const submitConsentRecord = async (purpose) => {
        if (!isConsentComplete()) {
            throw new Error('Please review the ABDM v1.4 Terms and Conditions ("I Agree"), check all mandatory declarations (leaving the alternate-document declaration unchecked for Aadhaar OTP), and complete both worker and beneficiary confirmations.');
        }
        const tenantHospitalId = patient?.hospitalId || patient?.clinicId || undefined;
        const saved = await abdmPhase3API.recordConsent({
            patientId,
            ...(tenantHospitalId ? { hospitalId: tenantHospitalId } : {}),
            purpose,
            language: consentLanguage,
            termsAccepted: consentAccepted,
            declarations,
            workerName,
            workerConfirmed,
            beneficiaryName,
            beneficiaryConfirmed,
        }, apiRequestOpts);
        if (saved?.success) setRecordedConsent(saved);
        return saved;
    };

    const handleSkip = () => {
        setSkipped(true);
        toast('ABHA linking skipped for now. You can link anytime.', { icon: 'ℹ️' });
    };

    const loadConsentHistory = async () => {
        if (!patientId) return;
        setLoadingHistory(true);
        try {
            const res = await abdmPhase3API.getConsentHistory(patientId, '', apiRequestOpts);
            if (res?.success) setConsentHistory(res.history || []);
        } catch (err) {
            toast.error(extractErrMsg(err, 'Could not load ABDM consent history'));
        } finally {
            setLoadingHistory(false);
        }
    };

    const handleToggleConsentHistory = () => {
        const next = !showConsentHistory;
        setShowConsentHistory(next);
        if (next) loadConsentHistory();
    };

    const handleWithdrawConsentRecord = async (consentId) => {
        const reason = withdrawReason.trim() || 'Patient requested ABDM consent withdrawal';
        if (reason.length < 5) {
            toast.error('Enter a withdrawal reason (min 5 characters)');
            return;
        }
        setLoadingHistory(true);
        try {
            const res = await abdmPhase3API.withdrawConsent({ patientId, consentId, reason }, apiRequestOpts);
            if (res?.success) {
                toast.success('Consent withdrawn and logged to immutable audit trail');
                setWithdrawReason('');
                await loadConsentHistory();
            }
        } catch (err) {
            toast.error(extractErrMsg(err, 'Failed to withdraw consent'));
        } finally {
            setLoadingHistory(false);
        }
    };

    const extractErrMsg = (err, fallback) =>
        err?.parsedMessage || err?.response?.data?.message || err?.message || fallback;

    const handleVerifyFailure = (err, fallback) => {
        const data = err?.response?.data;
        if (data && (data.code === 'ABHA_IDENTITY_MISMATCH' || data.code === 'ABHA_MANUAL_REVIEW_REQUIRED')) {
            setReviewConflict({
                code: data.code,
                decision: data.decision,
                reasons: data.reasons || [],
                reviewId: data.reviewId || null,
                comparison: data.comparison || null,
                message: data.message,
            });
            setErrorMessage(data.message);
            return;
        }
        setErrorMessage(extractErrMsg(err, fallback));
    };

    const handleResolveConflictReview = async (decision) => {
        if (!reviewConflict?.reviewId) {
            setReviewConflict(null);
            return;
        }
        if (reviewReason.trim().length < 5) {
            setErrorMessage('Enter a documented review reason (min 5 characters) before adjudicating identity review.');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.resolveReview(reviewConflict.reviewId, {
                decision,
                reason: reviewReason.trim(),
            });
            if (res?.success) {
                if (decision === 'APPROVED') {
                    toast.success('Manual identity review approved & ABHA linked!');
                    closeModal();
                    if (onPatientUpdate && res.abha) onPatientUpdate(res.abha);
                } else {
                    toast('Incorrect ABHA link rejected cleanly.', { icon: '🛡️' });
                    closeModal();
                }
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to record manual review decision'));
        } finally {
            setLoading(false);
        }
    };

    const handleStartOtpSuccess = (res, toastText) => {
        setTxnId(res.txnId);
        setStep(2);
        setResendCooldown(60);
        setResendCount(0);
        setOtp('');
        setOtpHintMessage(res.message || toastText || 'OTP sent by ABDM');
        toast.success(res.message || toastText);
    };

    const handleSyncLiveProfile = async () => {
        if (!patientId) return;
        setLoadingLiveProfile(true);
        setReauthNeededMessage('');
        try {
            const res = await abdmPhase3API.getProfile(patientId, apiRequestOpts);
            if (res?.success && res.profile) {
                setLiveProfile(res.profile);
                if (onPatientUpdate) {
                    onPatientUpdate({
                        ...abdm,
                        abhaName: res.profile.name || abdm.abhaName,
                        abhaGender: res.profile.gender || abdm.abhaGender,
                        fullDob: res.profile.dob || abdm.fullDob,
                        abhaYearOfBirth: res.profile.yearOfBirth || abdm.abhaYearOfBirth,
                        dayOfBirth: res.profile.dayOfBirth || abdm.dayOfBirth,
                        monthOfBirth: res.profile.monthOfBirth || abdm.monthOfBirth,
                        maskedAbhaNumber: res.profile.maskedAbhaNumber || abdm.maskedAbhaNumber,
                        maskedAbhaAddress: res.profile.maskedAbhaAddress || abdm.maskedAbhaAddress,
                        preferredAbhaAddress: res.profile.preferredAbhaAddress || abdm.preferredAbhaAddress,
                        abhaAddressList: res.profile.abhaAddressList || abdm.abhaAddressList,
                        maskedAbhaMobile: res.profile.maskedMobile || abdm.maskedAbhaMobile,
                        abhaEmail: res.profile.email || abdm.abhaEmail,
                        abhaAddressText: res.profile.address || abdm.abhaAddressText,
                        stateName: res.profile.stateName || abdm.stateName,
                        districtName: res.profile.districtName || abdm.districtName,
                        pincode: res.profile.pincode || abdm.pincode,
                        kycVerified: res.profile.kycVerified,
                        lastSyncedAt: res.syncedAt,
                    });
                }
                toast.success('Synced live ABHA profile from ABDM');
            }
        } catch (err) {
            const code = err?.response?.data?.code;
            const msg = extractErrMsg(err, 'Could not sync live ABHA profile');
            if (code === 'ABHA_REAUTH_REQUIRED' || err?.response?.status === 409) {
                setReauthNeededMessage(msg);
            }
            toast.error(msg);
        } finally {
            setLoadingLiveProfile(false);
        }
    };

    // ── B2: Link Existing by ABHA Number ─────────────────────────────────────
    const handleStartLink = async (e) => {
        e.preventDefault();
        const digits = String(abhaIdentifier || '').replace(/\D/g, '');
        if (digits.length !== 14) {
            setErrorMessage('Please enter a valid 14-digit ABHA Number (use ABHA Address tab for @abdm handles).');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const consentRes = await submitConsentRecord('ABHA_VERIFICATION');
            const res = await abdmPhase3API.startLink({
                patientId,
                abhaIdentifier: abhaIdentifier.trim(),
                authMethod,
                consentRecordId: consentRes?.consentId,
                reverify: isVerified,
            }, apiRequestOpts);
            if (res.success) {
                handleStartOtpSuccess(res, 'ABDM OTP sent successfully');
            } else {
                setErrorMessage(res.message || 'Failed to initiate ABDM linking');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to connect to ABDM Gateway'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyLink = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Please enter the 6-digit OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.verifyLink({
                patientId,
                txnId,
                otp: otp.trim(),
            }, apiRequestOpts);
            if (res.success) {
                toast.success('ABHA successfully linked & verified!');
                setReauthNeededMessage('');
                setRequiresMobilePrompt(Boolean(res.requiresMobileUpdate));
                closeModal();
                if (onPatientUpdate) onPatientUpdate(res.abha);
            } else {
                setErrorMessage(res.message || 'Failed to verify OTP');
            }
        } catch (err) {
            handleVerifyFailure(err, 'OTP verification failed');
        } finally {
            setLoading(false);
        }
    };

    // ── B1: Create New ABHA (Aadhaar OTP) ────────────────────────────────────
    const handleStartCreate = async (e) => {
        e.preventDefault();
        const aadhaarCheck = validateAadhaarNumber(aadhaarInput);
        if (!aadhaarCheck.valid) {
            setErrorMessage(aadhaarCheck.error);
            return;
        }
        const mobCheck = validateMobileNumber(mobileInput);
        if (!mobCheck.valid) {
            setMobileFieldTouched(true);
            setErrorMessage(mobCheck.error);
            return;
        }
        if (!isConsentComplete()) {
            setErrorMessage('Please accept the ABDM Consent v1.4 Terms ("I Agree"), mandatory declarations, and worker/beneficiary confirmations before requesting OTP.');
            return;
        }

        setLoading(true);
        setErrorMessage('');
        try {
            const consentRes = await submitConsentRecord('ABHA_CREATION_AADHAAR_OTP');
            const res = await abdmPhase3API.startCreate({
                patientId,
                aadhaarNumber: aadhaarCheck.value,
                consentRecordId: consentRes?.consentId,
            }, apiRequestOpts);
            if (res.success) {
                handleStartOtpSuccess(res, 'Aadhaar OTP generated by ABDM');
            } else {
                setErrorMessage(res.message || 'Failed to initiate ABHA creation');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to connect to ABDM Gateway'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyCreate = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Please enter the 6-digit OTP');
            return;
        }
        const mobCheck = validateMobileNumber(mobileInput);
        if (!mobCheck.valid) {
            setErrorMessage(mobCheck.error);
            return;
        }
        const cleanMobile = mobCheck.value;

        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.verifyCreate({
                patientId,
                txnId,
                otp: otp.trim(),
                mobile: cleanMobile,
            }, apiRequestOpts);
            if (res.success) {
                toast.success('ABHA created and linked to patient!');
                setAadhaarInput(''); // Drop Aadhaar immediately after verification
                setOtp('');
                setResendCooldown(0);
                setResendCount(0);
                setTxnId(res.txnId || txnId);
                setRequiresMobilePrompt(Boolean(res.requiresMobileOtp));
                if (onPatientUpdate) onPatientUpdate(res.abha);
                setStep(3);
                try {
                    const sugRes = await abdmPhase3API.getCreateSuggestions(patientId, res.txnId || txnId, apiRequestOpts);
                    if (sugRes?.success) setAddressSuggestions(sugRes.abhaAddressList || []);
                } catch {
                    // Suggestions are optional post-enrolment convenience
                }
            } else {
                setErrorMessage(res.message || 'Failed to verify OTP');
            }
        } catch (err) {
            handleVerifyFailure(err, 'OTP verification failed');
        } finally {
            setLoading(false);
        }
    };

    // B1 Post-Create Setup Actions
    const handleSendEnrolMobileOtp = async () => {
        const cleanMobile = String(mobileInput || '').replace(/\D/g, '').slice(-10);
        if (cleanMobile.length !== 10) {
            setErrorMessage('Enter a valid 10-digit mobile number');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.startCreateMobile({
                patientId,
                txnId,
                mobile: cleanMobile,
            }, apiRequestOpts);
            if (res?.success) {
                setPostCreateMobileOtpTxn(res.txnId);
                setSecondaryMobileCooldown(60);
                toast.success(res.message || 'Secondary mobile verification OTP sent');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to send secondary mobile OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleResendEnrolMobileOtp = async () => {
        if (secondaryMobileCooldown > 0 || !postCreateMobileOtpTxn) return;
        const cleanMobile = String(mobileInput || '').replace(/\D/g, '').slice(-10);
        if (cleanMobile.length !== 10) return;
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.resendCreateMobile({
                patientId,
                txnId: postCreateMobileOtpTxn,
                mobile: cleanMobile,
            }, apiRequestOpts);
            if (res?.success) {
                setSecondaryMobileCooldown(60);
                toast.success(res.message || 'Secondary mobile OTP resent');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to resend secondary mobile OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyEnrolMobileOtp = async () => {
        if (!/^\d{6}$/.test(postCreateMobileOtp.trim())) {
            setErrorMessage('Enter the 6-digit mobile OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const cleanMobile = String(mobileInput || '').replace(/\D/g, '').slice(-10);
            const res = await abdmPhase3API.verifyCreateMobile({
                patientId,
                txnId: postCreateMobileOtpTxn,
                otp: postCreateMobileOtp.trim(),
                mobile: cleanMobile,
            }, apiRequestOpts);
            if (res.success) {
                toast.success('Mobile number verified on ABHA');
                setPostCreateMobileOtpTxn('');
                setPostCreateMobileOtp('');
                setRequiresMobilePrompt(false);
                if (onPatientUpdate) {
                    onPatientUpdate({ ...abdm, mobileVerified: true, ...(res.maskedMobile ? { maskedAbhaMobile: res.maskedMobile } : {}) });
                }
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Mobile OTP verification failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleSendEnrolEmailOtp = async () => {
        const cleanEmail = String(emailInput || '').trim();
        if (!cleanEmail.includes('@')) {
            setErrorMessage('Enter a valid email address');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.startCreateEmail({
                patientId,
                txnId,
                email: cleanEmail,
            }, apiRequestOpts);
            if (res.success) {
                setPostCreateEmailOtpTxn(res.txnId);
                setSecondaryEmailCooldown(60);
                toast.success(res.message || 'Email verification OTP sent');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to send email OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleResendEnrolEmailOtp = async () => {
        if (secondaryEmailCooldown > 0 || !postCreateEmailOtpTxn) return;
        const cleanEmail = String(emailInput || '').trim();
        if (!cleanEmail.includes('@')) return;
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.resendCreateEmail({
                patientId,
                txnId: postCreateEmailOtpTxn,
                email: cleanEmail,
            }, apiRequestOpts);
            if (res?.success) {
                setSecondaryEmailCooldown(60);
                toast.success(res.message || 'Email OTP resent');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to resend email OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyEnrolEmailOtp = async () => {
        if (!/^\d{6}$/.test(postCreateEmailOtp.trim())) {
            setErrorMessage('Enter the 6-digit email OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.verifyCreateEmail({
                patientId,
                txnId: postCreateEmailOtpTxn,
                otp: postCreateEmailOtp.trim(),
                email: String(emailInput || '').trim().toLowerCase(),
            }, apiRequestOpts);
            if (res.success) {
                toast.success('Email verified on ABHA profile');
                setPostCreateEmailOtpTxn('');
                setPostCreateEmailOtp('');
                if (onPatientUpdate && res.email) {
                    onPatientUpdate({ ...abdm, abhaEmail: res.email, emailVerified: true });
                }
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Email OTP verification failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleSaveCustomAddress = async (e) => {
        e.preventDefault();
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
            const res = await abdmPhase3API.createAbhaAddress({
                patientId,
                txnId,
                abhaAddress: policyCheck.normalized,
                preferred: 1,
            }, apiRequestOpts);
            if (res.success) {
                toast.success('Preferred ABHA Address saved');
                setCustomAddressSavedMsg(`Saved preferred ABHA Address: ${res.preferredAbhaAddress || res.maskedAbhaAddress}`);
                if (onPatientUpdate) {
                    onPatientUpdate({
                        ...abdm,
                        maskedAbhaAddress: res.maskedAbhaAddress,
                        preferredAbhaAddress: res.preferredAbhaAddress,
                        abhaAddressList: res.abhaAddressList,
                        ...(res.maskedAbhaNumber ? { maskedAbhaNumber: res.maskedAbhaNumber } : {}),
                    });
                }
            }
        } catch (err) {
            if (isAbhaAddressAlreadyExistsError(err)) {
                setCustomAddressConflict(true);
                setErrorMessage(ABHA_ADDRESS_EXISTS_MESSAGE);
            } else {
                setCustomAddressConflict(false);
                setErrorMessage(extractErrMsg(err, 'Could not save ABHA address'));
            }
        } finally {
            setLoading(false);
        }
    };

    // ── B3: Link via ABHA Address (PHR Login) ────────────────────────────────
    const handleSearchAddress = async () => {
        const cleanAddr = abhaAddressInput.trim();
        if (!cleanAddr.includes('@')) {
            setErrorMessage('Enter a valid ABHA Address (e.g. name@abdm or name@sbx)');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.searchAddress({ abhaAddress: cleanAddr }, apiRequestOpts);
            setAddressInfo(res);
            if (res && res.exists === false) {
                setErrorMessage(res.message || 'No ABHA profile found for this ABHA Address.');
            } else if (Array.isArray(res.authMethods) && res.authMethods.length > 0 && !res.authMethods.includes(authMethod)) {
                setAuthMethod(res.authMethods[0]);
            }
            if (res.alreadyLinkedInFacility) {
                setErrorMessage(`This ABHA Address is already linked to another patient${res.existingPatient?.name ? ` (${res.existingPatient.name} · MRN: ${res.existingPatient.mrn})` : ''} in this facility.`);
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'ABHA Address lookup failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleStartAddress = async (e) => {
        e.preventDefault();
        const cleanAddr = abhaAddressInput.trim();
        if (!cleanAddr.includes('@')) {
            setErrorMessage('Enter a valid ABHA Address (e.g. name@abdm or name@sbx)');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const consentRes = await submitConsentRecord('ABHA_VERIFICATION');
            const res = await abdmPhase3API.startAddress({
                patientId,
                abhaAddress: cleanAddr,
                authMethod,
                consentRecordId: consentRes?.consentId,
                reverify: isVerified,
            }, apiRequestOpts);
            if (res.success) {
                handleStartOtpSuccess(res, 'OTP sent for ABHA Address verification');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to request ABHA Address OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyAddress = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Please enter the 6-digit OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setReviewConflict(null);
        try {
            const res = await abdmPhase3API.verifyAddress({ patientId, txnId, otp: otp.trim() }, apiRequestOpts);
            if (res.success) {
                toast.success('ABHA Address linked & verified!');
                setReauthNeededMessage('');
                setRequiresMobilePrompt(Boolean(res.requiresMobileUpdate));
                closeModal();
                if (onPatientUpdate) onPatientUpdate(res.abha);
            }
        } catch (err) {
            handleVerifyFailure(err, 'ABHA Address OTP verification failed');
        } finally {
            setLoading(false);
        }
    };

    // ── B5: Aadhaar Login Check (+ ABDM-1114 Create Fallback) ────────────────
    const handleStartAadhaarLogin = async (e) => {
        e.preventDefault();
        const aadhaarCheck = validateAadhaarNumber(aadhaarInput);
        if (!aadhaarCheck.valid) {
            setErrorMessage(aadhaarCheck.error);
            return;
        }
        if (!isConsentComplete()) {
            setErrorMessage('Please accept the ABDM Consent v1.4 Terms ("I Agree"), mandatory declarations, and worker/beneficiary confirmations before requesting OTP.');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setInfoBanner('');
        try {
            const consentRes = await submitConsentRecord('ABHA_VERIFICATION');
            const res = await abdmPhase3API.startAadhaarLogin({
                patientId,
                aadhaarNumber: aadhaarCheck.value,
                consentRecordId: consentRes?.consentId,
                reverify: isVerified,
            }, apiRequestOpts);
            if (res.accountExists === false) {
                setModalMode('create');
                setStep(1);
                setInfoBanner(res.message || 'No existing ABHA found for this Aadhaar. You can create one below.');
                return;
            }
            if (res.success) {
                handleStartOtpSuccess(res, 'Aadhaar verification OTP sent by ABDM');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to check existing ABHA with Aadhaar'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyAadhaarLogin = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Please enter the 6-digit OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setReviewConflict(null);
        try {
            const res = await abdmPhase3API.verifyAadhaarLogin({ patientId, txnId, otp: otp.trim() }, apiRequestOpts);
            if (res.accountExists === false) {
                setModalMode('create');
                setStep(1);
                setTxnId('');
                setOtp('');
                setInfoBanner(res.message || 'No existing ABHA account found. Proceed to create ABHA.');
                return;
            }
            if (res.success) {
                toast.success('Existing ABHA verified and linked!');
                setAadhaarInput('');
                setReauthNeededMessage('');
                setRequiresMobilePrompt(Boolean(res.requiresMobileUpdate));
                closeModal();
                if (onPatientUpdate) onPatientUpdate(res.abha);
            }
        } catch (err) {
            handleVerifyFailure(err, 'Aadhaar login verification failed');
        } finally {
            setLoading(false);
        }
    };

    // ── B4: Find / Recover by Mobile ─────────────────────────────────────────
    const handleSearchMobile = async (e) => {
        e.preventDefault();
        setMobileFieldTouched(true);
        const mobCheck = validateMobileNumber(mobileInput);
        if (!mobCheck.valid) {
            setErrorMessage(mobCheck.error);
            setMobileSearchResults([]);
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setInfoBanner('');
        setMobileSearchResults([]);
        setMobileSearchEmpty(false);
        try {
            const res = await abdmPhase3API.searchMobile({ patientId, mobile: mobCheck.value }, apiRequestOpts);
            setTxnId(res.txnId || '');
            const list = res.accounts || [];
            setMobileSearchResults(list);
            if (list.length > 0) {
                setSelectedAccountIndex(String(list[0].index));
            } else {
                setMobileSearchEmpty(true);
                setInfoBanner(ABHA_EMPTY_MOBILE_SEARCH_MESSAGE);
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Mobile ABHA search failed'));
        } finally {
            setLoading(false);
        }
    };

    const handleStartFindMobileOtp = async () => {
        if (!txnId || !selectedAccountIndex) {
            setErrorMessage('Select an ABHA account from the search results first.');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const consentRes = await submitConsentRecord('ABHA_VERIFICATION');
            const res = await abdmPhase3API.startFindMobile({
                patientId,
                txnId,
                index: selectedAccountIndex,
                consentRecordId: consentRes?.consentId,
            }, apiRequestOpts);
            if (res.success) {
                handleStartOtpSuccess(res, 'Verification OTP sent to mobile');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to initiate OTP for selected ABHA'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyFindMobile = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Please enter the 6-digit OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        setReviewConflict(null);
        try {
            const res = await abdmPhase3API.verifyFindMobile({ patientId, txnId, otp: otp.trim() }, apiRequestOpts);
            if (res.success) {
                toast.success('Recovered ABHA linked & verified!');
                setRequiresMobilePrompt(Boolean(res.requiresMobileUpdate));
                closeModal();
                if (onPatientUpdate) onPatientUpdate(res.abha);
            }
        } catch (err) {
            handleVerifyFailure(err, 'OTP verification failed');
        } finally {
            setLoading(false);
        }
    };

    // ── Shared Resend OTP Handler ────────────────────────────────────────────
    const handleResendOtp = async () => {
        if (resendCooldown > 0 || loading) return;
        setLoading(true);
        setErrorMessage('');
        try {
            let res;
            if (modalMode === 'create') {
                res = await abdmPhase3API.resendCreate({
                    patientId,
                    txnId,
                    aadhaarNumber: aadhaarInput.trim(),
                }, apiRequestOpts);
            } else if (modalMode === 'link') {
                res = await abdmPhase3API.resendLink({
                    patientId,
                    txnId,
                    abhaIdentifier: abhaIdentifier.trim(),
                    authMethod,
                    reverify: isVerified,
                }, apiRequestOpts);
            } else if (modalMode === 'address') {
                res = await abdmPhase3API.resendAddress({
                    patientId,
                    txnId,
                    abhaAddress: abhaAddressInput.trim(),
                    authMethod,
                    reverify: isVerified,
                }, apiRequestOpts);
            } else if (modalMode === 'aadhaar_login') {
                res = await abdmPhase3API.resendAadhaarLogin({
                    patientId,
                    txnId,
                    aadhaarNumber: aadhaarInput.trim(),
                    reverify: isVerified,
                }, apiRequestOpts);
            } else if (modalMode === 'find_mobile') {
                res = await abdmPhase3API.resendFindMobile({
                    patientId,
                    txnId,
                    index: selectedAccountIndex,
                }, apiRequestOpts);
            } else if (modalMode === 'update_mobile') {
                res = await abdmPhase3API.resendUpdateMobile({
                    patientId,
                    txnId,
                    mobile: String(mobileInput || '').replace(/\D/g, '').slice(-10),
                }, apiRequestOpts);
            }
            if (res?.success) {
                setTxnId(res.txnId || txnId);
                setResendCount(res.resendCount ?? resendCount + 1);
                setMaxResends(res.maxResends ?? maxResends);
                setResendCooldown(60);
                if (res.message) setOtpHintMessage(res.message);
                toast.success(res.message || 'OTP resent by ABDM');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Could not resend OTP'));
        } finally {
            setLoading(false);
        }
    };

    // ── Verified Actions: Card (PDF/PNG), QR, Update Mobile, Lookup, Unlink ──
    const handleLookupFacilityAbha = async ({ abhaNumber = '', abhaAddress = '' } = {}) => {
        setLookupResult(null);
        try {
            const res = await abdmPhase3API.lookupPatient({ abhaNumber, abhaAddress }, apiRequestOpts);
            setLookupResult(res);
            if (res?.found && res.patient && String(res.patient._id) !== String(patientId)) {
                setErrorMessage(`ABHA already linked in facility to ${res.patient.name} (MRN: ${res.patient.mrn}).`);
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Facility ABHA lookup failed'));
        }
    };

    const handleOpenMedia = async (kind, format = 'auto') => {
        setLoading(true);
        setErrorMessage('');
        setReauthNeededMessage('');
        try {
            const blob = kind === 'qr'
                ? await abdmPhase3API.fetchAbhaQrBlob(patientId, apiRequestOpts)
                : await abdmPhase3API.fetchAbhaCardBlob(patientId, { ...apiRequestOpts, format });
            const blobType = String(blob?.type || '').toLowerCase();
            const isPdf = blobType.includes('pdf') || (kind === 'card' && format === 'pdf' && !blobType.includes('image/'));
            const ext = isPdf ? 'pdf' : (blobType.includes('jpeg') ? 'jpg' : (blobType.includes('svg') ? 'svg' : 'png'));
            const url = URL.createObjectURL(blob);
            setMediaModal((prev) => {
                if (prev?.url) URL.revokeObjectURL(prev.url);
                return {
                    kind,
                    url,
                    format,
                    isPdf,
                    contentType: blob?.type || (isPdf ? 'application/pdf' : 'image/png'),
                    title: kind === 'qr' ? 'Official ABHA QR Code' : `Official ABHA Card (${isPdf ? 'PDF' : 'Image'})`,
                    filename: kind === 'qr' ? `abha-qr-${patientId}.${ext}` : `abha-card-${patientId}.${ext}`,
                };
            });
        } catch (err) {
            const code = err?.parsedCode || err?.response?.data?.code;
            const msg = extractErrMsg(err, 'ABHA session token unavailable. Re-verify OTP to fetch card/QR.');
            if (code === 'ABHA_REAUTH_REQUIRED' || err?.response?.status === 409) {
                setReauthNeededMessage(msg);
            }
            toast.error(msg);
        } finally {
            setLoading(false);
        }
    };

    const handleStartUpdateMobile = async (e) => {
        e.preventDefault();
        const cleanMobile = String(mobileInput || '').replace(/\D/g, '').slice(-10);
        if (cleanMobile.length !== 10) {
            setErrorMessage('Enter a valid 10-digit mobile number');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const consentRes = await submitConsentRecord('MOBILE_UPDATE');
            const res = await abdmPhase3API.startUpdateMobile({ patientId, mobile: cleanMobile, consentRecordId: consentRes?.consentId }, apiRequestOpts);
            if (res.success) {
                handleStartOtpSuccess(res, 'Mobile update OTP sent');
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to request mobile update OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyUpdateMobile = async (e) => {
        e.preventDefault();
        if (!/^\d{6}$/.test(otp.trim())) {
            setErrorMessage('Please enter the 6-digit OTP');
            return;
        }
        setLoading(true);
        setErrorMessage('');
        try {
            const cleanMobile = String(mobileInput || '').replace(/\D/g, '').slice(-10);
            const res = await abdmPhase3API.verifyUpdateMobile({ patientId, txnId, otp: otp.trim(), mobile: cleanMobile }, apiRequestOpts);
            if (res.success) {
                toast.success('ABHA mobile number updated!');
                setRequiresMobilePrompt(false);
                if (onPatientUpdate) {
                    onPatientUpdate({ ...abdm, mobileVerified: true, ...(res.maskedMobile ? { maskedAbhaMobile: res.maskedMobile } : {}) });
                }
                closeModal();
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to verify mobile update OTP'));
        } finally {
            setLoading(false);
        }
    };

    const handleConfirmUnlink = async (e) => {
        e.preventDefault();
        setLoading(true);
        setErrorMessage('');
        try {
            const res = await abdmPhase3API.unlinkAbha({
                patientId,
                reason: unlinkReason.trim() || 'Requested by authorized facility/patient',
            }, apiRequestOpts);
            if (res.success) {
                toast.success('ABHA unlinked cleanly');
                setRequiresMobilePrompt(false);
                closeModal();
                if (onPatientUpdate) onPatientUpdate(res.abdm);
            }
        } catch (err) {
            setErrorMessage(extractErrMsg(err, 'Failed to unlink ABHA'));
        } finally {
            setLoading(false);
        }
    };

    const renderConsentBlock = () => (
        <AbdmConsentBlock
            language={consentLanguage}
            onLanguageChange={handleLanguageChange}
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
    );

    const getModalTitle = () => {
        if (modalMode === 'link') return 'Link Existing ABHA (14-Digit Number)';
        if (modalMode === 'address') return 'Link ABHA via ABHA Address';
        if (modalMode === 'aadhaar_login') return 'Check / Verify ABHA via Aadhaar';
        if (modalMode === 'find_mobile') return 'Find / Recover ABHA by Mobile';
        if (modalMode === 'create') return step === 3 ? 'Complete New ABHA Profile' : 'Create New ABHA (Aadhaar OTP)';
        if (modalMode === 'update_mobile') return 'Update ABHA Registered Mobile';
        if (modalMode === 'unlink') return 'Unlink ABHA from Patient';
        return 'ABHA Verification';
    };

    const handleStep2Submit = (e) => {
        if (modalMode === 'link') return handleVerifyLink(e);
        if (modalMode === 'create') return handleVerifyCreate(e);
        if (modalMode === 'address') return handleVerifyAddress(e);
        if (modalMode === 'aadhaar_login') return handleVerifyAadhaarLogin(e);
        if (modalMode === 'find_mobile') return handleVerifyFindMobile(e);
        if (modalMode === 'update_mobile') return handleVerifyUpdateMobile(e);
        return e.preventDefault();
    };

    return (
        <div className={`abdm-section-card ${compact ? 'abdm-compact' : ''}`}>
            <div className="abdm-section-header">
                <div className="abdm-title-wrapper">
                    <span className="abdm-gov-logo">
                        <FiShield />
                    </span>
                    <div>
                        <h4 className="abdm-heading">Ayushman Bharat Health Account (ABHA)</h4>
                        <p className="abdm-subheading">Government of India ABDM National Digital Health Ecosystem</p>
                    </div>
                </div>

                {isVerified ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span className="abdm-badge abdm-badge-verified">
                            <FiCheckCircle /> ABHA Status: Verified
                        </span>
                        {abdm.identityStatus && (
                            <span
                                className={`abdm-badge ${abdm.identityStatus === 'MATCHED' ? 'abdm-badge-verified' : 'abdm-badge-unlinked'}`}
                                style={abdm.identityStatus === 'MATCHED' ? undefined : { background: '#fffbeb', color: '#b45309', borderColor: '#fde68a' }}
                            >
                                Identity: {abdm.identityStatus}
                            </span>
                        )}
                    </div>
                ) : (
                    <span className="abdm-badge abdm-badge-unlinked">
                        <FiAlertCircle /> ABHA Status: Not Linked
                    </span>
                )}
            </div>

            {loadingStatus ? (
                <div className="abdm-unlinked-wrapper">
                    <div className="abdm-unlinked-info">Loading ABHA verification status...</div>
                </div>
            ) : statusError ? (
                <div className="abdm-alert-box abdm-alert-warning" style={{ marginBottom: 0 }}>
                    <FiAlertCircle style={{ marginRight: '6px' }} />
                    {statusError}
                </div>
            ) : isVerified ? (
                <div>
                    {requiresMobilePrompt && (
                        <div className="abdm-alert-box abdm-alert-info" style={{ marginBottom: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                            <span>ABHA registered mobile differs from the local patient mobile. Update ABHA mobile to match local phone?</span>
                            <div style={{ display: 'flex', gap: '6px' }}>
                                <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={() => openModal('update_mobile')}>
                                    Yes, Update ABHA Mobile
                                </button>
                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => setRequiresMobilePrompt(false)}>
                                    No, Keep As-Is
                                </button>
                            </div>
                        </div>
                    )}
                    {!abdm.kycVerified && (
                        <div className="abdm-alert-box abdm-alert-info" style={{ marginBottom: '12px' }}>
                            Non-eKYC ABHA linked: some ABHA Card endpoints require eKYC verification or an active PHR session.
                        </div>
                    )}
                    {reauthNeededMessage && (
                        <div className="abdm-alert-box abdm-alert-warning" style={{ marginBottom: '12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                            <span>
                                <FiAlertCircle style={{ marginRight: '6px' }} />
                                {reauthNeededMessage}
                            </span>
                            <button
                                type="button"
                                className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                onClick={() => openModal('link')}
                            >
                                <FiRefreshCw /> Re-Verify ABHA OTP
                            </button>
                        </div>
                    )}
                    <div className="abdm-verified-grid">
                        <div className="abdm-field-box">
                            <span className="abdm-field-label">ABHA Holder Name</span>
                            <span className="abdm-field-val">
                                {liveProfile?.name || abdm.abhaName || patient?.name || 'Verified'}
                            </span>
                        </div>
                        <div className="abdm-field-box">
                            <span className="abdm-field-label">ABHA Number</span>
                            <span className="abdm-field-val">
                                {liveProfile?.maskedAbhaNumber || abdm.maskedAbhaNumber || (abdm.abhaNumber ? `**-****-****-${abdm.abhaNumber.slice(-4)}` : 'Not Issued')}
                            </span>
                        </div>
                        <div className="abdm-field-box">
                            <span className="abdm-field-label">ABHA Address</span>
                            <span className="abdm-field-val">
                                {liveProfile?.maskedAbhaAddress || abdm.maskedAbhaAddress || abdm.abhaAddress || 'Not Set'}
                            </span>
                        </div>
                        <div className="abdm-field-box">
                            <span className="abdm-field-label">DOB &amp; Gender</span>
                            <span className="abdm-field-val">
                                {liveProfile?.dob || abdm.fullDob || abdm.abhaYearOfBirth || '—'} · {liveProfile?.gender || abdm.abhaGender || '—'}
                            </span>
                        </div>
                        <div className="abdm-field-box">
                            <span className="abdm-field-label">ABHA Contact</span>
                            <span className="abdm-field-val">
                                {liveProfile?.maskedMobile || abdm.maskedAbhaMobile || '—'}
                                {(liveProfile?.email || abdm.abhaEmail) ? ` · ${liveProfile?.email || abdm.abhaEmail}` : ''}
                            </span>
                        </div>
                        <div className="abdm-field-box">
                            <span className="abdm-field-label">Verification Date &amp; eKYC</span>
                            <span className="abdm-field-val">
                                {abdm.verifiedAt ? new Date(abdm.verifiedAt).toLocaleDateString('en-IN') : 'Verified'} · {abdm.kycVerified ? 'eKYC Verified' : 'Self-Declared'}
                            </span>
                        </div>
                    </div>

                    {(liveProfile?.address || abdm.abhaAddressText || liveProfile?.stateName || abdm.stateName) && (
                        <div style={{ marginTop: '8px', padding: '8px 10px', borderRadius: '8px', background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: '0.8rem', color: '#334155' }}>
                            <strong>ABDM Address:</strong>{' '}
                            {[liveProfile?.address || abdm.abhaAddressText, liveProfile?.districtName || abdm.districtName, liveProfile?.stateName || abdm.stateName, liveProfile?.pincode || abdm.pincode].filter(Boolean).join(', ')}
                        </div>
                    )}

                    <div className="abdm-verified-actions">
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                            onClick={() => handleOpenMedia('card', 'auto')}
                            disabled={loading}
                        >
                            <FiCreditCard /> View ABHA Card (PDF/PNG)
                        </button>
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                            onClick={() => handleOpenMedia('qr')}
                            disabled={loading}
                        >
                            <FiDownload /> View ABHA QR
                        </button>
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                            onClick={handleSyncLiveProfile}
                            disabled={loading || loadingLiveProfile}
                        >
                            <FiRefreshCw /> {loadingLiveProfile ? 'Syncing Profile...' : 'Sync Live Profile'}
                        </button>
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                            onClick={() => openModal('update_mobile')}
                            disabled={loading}
                        >
                            <FiSmartphone /> Update ABHA Mobile
                        </button>
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                            onClick={() => openModal('link')}
                            disabled={loading}
                        >
                            <FiRefreshCw /> Refresh ABHA Session
                        </button>
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                            onClick={handleToggleConsentHistory}
                            disabled={loading}
                        >
                            <FiShield /> {showConsentHistory ? 'Hide Consent Audit' : 'Consent Audit & Withdrawal'}
                        </button>
                        <button
                            type="button"
                            className="abdm-btn abdm-btn-danger-outline abdm-btn-sm"
                            onClick={() => openModal('unlink')}
                            disabled={loading}
                        >
                            <FiTrash2 /> Unlink ABHA
                        </button>
                    </div>

                    <div className="abdm-verified-footer">
                        <FiCheckCircle /> Linked securely with Medical365 Patient MRN: <strong>{patient?.patientId || patient?.mrn || patient?.patientUid || 'N/A'}</strong>
                    </div>

                    {showConsentHistory && (
                        <div className="abdm-consent-card" style={{ marginTop: '12px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', gap: '8px', flexWrap: 'wrap' }}>
                                <strong style={{ fontSize: '0.86rem', color: '#0f172a' }}>ABDM Consent v1.4 Audit Trail</strong>
                                <input
                                    type="text"
                                    className="abdm-input"
                                    style={{ maxWidth: '280px', padding: '5px 8px', fontSize: '0.8rem' }}
                                    placeholder="Optional withdrawal reason (min 5 chars)"
                                    value={withdrawReason}
                                    onChange={(e) => setWithdrawReason(e.target.value)}
                                />
                            </div>
                            {loadingHistory ? (
                                <p style={{ fontSize: '0.82rem', color: '#64748b', margin: 0 }}>Loading consent audit history...</p>
                            ) : consentHistory.length === 0 ? (
                                <p style={{ fontSize: '0.82rem', color: '#64748b', margin: 0 }}>No recorded Consent v1.4 events for this patient yet.</p>
                            ) : (
                                <div style={{ display: 'grid', gap: '6px' }}>
                                    {consentHistory.slice(0, 6).map((c) => (
                                        <div
                                            key={c.consentId}
                                            style={{
                                                display: 'flex',
                                                justifyContent: 'space-between',
                                                alignItems: 'center',
                                                gap: '8px',
                                                flexWrap: 'wrap',
                                                background: '#ffffff',
                                                border: '1px solid #e2e8f0',
                                                borderRadius: '8px',
                                                padding: '8px 10px',
                                                fontSize: '0.8rem',
                                            }}
                                        >
                                            <div>
                                                <strong>{c.purpose}</strong> (v{c.consentVersion}, {String(c.language || 'en').toUpperCase()}) ·{' '}
                                                <span style={{ fontWeight: 700, color: c.effectiveStatus === 'ACTIVE' ? '#047857' : '#b91c1c' }}>
                                                    {c.effectiveStatus}
                                                </span>
                                                <div style={{ color: '#64748b', fontSize: '0.75rem' }}>
                                                    {c.grantedAt ? `Granted: ${new Date(c.grantedAt).toLocaleString()}` : ''}
                                                    {c.expiresAt ? ` · Expires: ${new Date(c.expiresAt).toLocaleDateString()}` : ''}
                                                    {c.withdrawnAt ? ` · Withdrawn: ${new Date(c.withdrawnAt).toLocaleString()}` : ''}
                                                </div>
                                            </div>
                                            {c.status === 'GRANTED' && c.effectiveStatus === 'ACTIVE' && (
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-danger-outline abdm-btn-sm"
                                                    onClick={() => handleWithdrawConsentRecord(c.consentId)}
                                                    disabled={loadingHistory}
                                                >
                                                    Withdraw Consent
                                                </button>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            ) : (
                <div className="abdm-unlinked-wrapper">
                    <div className="abdm-unlinked-info">
                        Link or create the patient's Ayushman Bharat Health Account using ABHA Number, ABHA Address, Aadhaar, or Registered Mobile.
                    </div>
                    <div className="abdm-actions-group">
                        <button type="button" className="abdm-btn abdm-btn-primary" onClick={() => openModal('link')}>
                            <FiLink2 /> Link Existing ABHA
                        </button>
                        <button type="button" className="abdm-btn abdm-btn-secondary" onClick={() => openModal('create')}>
                            <FiPlusCircle /> Create ABHA
                        </button>
                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={() => openModal('find_mobile')}>
                            <FiSearch /> Find by Mobile
                        </button>
                        {!skipped && (
                            <button type="button" className="abdm-btn abdm-btn-outline" onClick={handleSkip}>
                                Skip for Now
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Main Workflow Modal */}
            {modalMode && (
                <div className="abdm-modal-overlay" onClick={closeModal}>
                    <div className="abdm-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="abdm-modal-header">
                            <h3 className="abdm-modal-title">{getModalTitle()}</h3>
                            <button type="button" className="abdm-modal-close-btn" onClick={closeModal}>
                                <FiX />
                            </button>
                        </div>

                        <div className="abdm-modal-body">
                            {step === 1 && !['update_mobile', 'unlink'].includes(modalMode) && (
                                <div className="abdm-mode-tabs">
                                    {(isPatientPortal
                                        ? MODE_TABS.filter((t) => (isVerified ? ['link', 'address', 'aadhaar_login'] : ['link', 'address', 'aadhaar_login', 'find_mobile', 'create']).includes(t.key))
                                        : (isVerified
                                            ? MODE_TABS.filter((t) => ['link', 'address', 'aadhaar_login'].includes(t.key))
                                            : MODE_TABS)
                                    ).map((t) => (
                                        <button
                                            key={t.key}
                                            type="button"
                                            className={`abdm-mode-tab ${modalMode === t.key ? 'active' : ''}`}
                                            onClick={() => switchModeTab(t.key)}
                                        >
                                            {t.label}
                                        </button>
                                    ))}
                                </div>
                            )}

                            {infoBanner && (
                                <div className="abdm-alert-box abdm-alert-info">{infoBanner}</div>
                            )}

                            {errorMessage && (
                                <div className="abdm-alert-box abdm-alert-warning">
                                    <FiAlertCircle style={{ marginRight: '6px' }} />
                                    {errorMessage}
                                </div>
                            )}

                            {reviewConflict && (
                                <div
                                    className="abdm-consent-card"
                                    style={{ borderColor: '#f59e0b', background: '#fffbeb', marginBottom: '14px' }}
                                >
                                    <div style={{ fontWeight: 700, color: '#92400e', fontSize: '0.88rem', marginBottom: '6px' }}>
                                        Identity Verification Hold: {reviewConflict.decision || reviewConflict.code}
                                    </div>
                                    {Array.isArray(reviewConflict.reasons) && reviewConflict.reasons.length > 0 && (
                                        <ul style={{ margin: '0 0 8px 18px', padding: 0, fontSize: '0.82rem', color: '#78350f' }}>
                                            {reviewConflict.reasons.map((reasonText, idx) => (
                                                <li key={idx}>{reasonText}</li>
                                            ))}
                                        </ul>
                                    )}
                                    {reviewConflict.comparison && (
                                        <div
                                            style={{
                                                display: 'grid',
                                                gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                                                gap: '8px',
                                                marginBottom: '10px',
                                            }}
                                        >
                                            <div className="abdm-field-box" style={{ background: '#ffffff' }}>
                                                <span className="abdm-field-label">Medical365 Patient Record</span>
                                                <span className="abdm-field-val" style={{ fontSize: '0.82rem' }}>
                                                    {reviewConflict.comparison.patientSnapshot?.name || 'N/A'}
                                                    <br />
                                                    {reviewConflict.comparison.patientSnapshot?.gender || '—'} · {reviewConflict.comparison.patientSnapshot?.dob || reviewConflict.comparison.patientSnapshot?.yearOfBirth || '—'}
                                                </span>
                                            </div>
                                            <div className="abdm-field-box" style={{ background: '#ffffff' }}>
                                                <span className="abdm-field-label">ABDM Verified Holder</span>
                                                <span className="abdm-field-val" style={{ fontSize: '0.82rem' }}>
                                                    {reviewConflict.comparison.abdmSnapshot?.name || 'N/A'}
                                                    <br />
                                                    {reviewConflict.comparison.abdmSnapshot?.gender || '—'} · {reviewConflict.comparison.abdmSnapshot?.dob || reviewConflict.comparison.abdmSnapshot?.yearOfBirth || '—'}
                                                </span>
                                            </div>
                                        </div>
                                    )}
                                    {reviewConflict.reviewId && !isPatientPortal ? (
                                        <div>
                                            <input
                                                type="text"
                                                className="abdm-input"
                                                placeholder="Enter documented review reason (min 5 chars)..."
                                                value={reviewReason}
                                                onChange={(e) => setReviewReason(e.target.value)}
                                                style={{ marginBottom: '8px', background: '#ffffff' }}
                                            />
                                            <div className="abdm-action-row" style={{ marginTop: 0 }}>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-danger abdm-btn-sm"
                                                    onClick={() => handleResolveConflictReview('REJECTED')}
                                                    disabled={loading}
                                                >
                                                    Reject & Keep Existing
                                                </button>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                    onClick={() => handleResolveConflictReview('APPROVED')}
                                                    disabled={loading || reviewReason.trim().length < 5}
                                                >
                                                    Approve Link Override
                                                </button>
                                            </div>
                                        </div>
                                    ) : reviewConflict.reviewId && isPatientPortal ? (
                                        <p style={{ margin: 0, fontSize: '0.82rem', color: '#78350f' }}>
                                            This verification has been queued for hospital reception/admin identity review. Please contact your facility desk with valid photo ID to complete linking.
                                        </p>
                                    ) : (
                                        <button
                                            type="button"
                                            className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                            onClick={() => setReviewConflict(null)}
                                        >
                                            Dismiss Notice
                                        </button>
                                    )}
                                </div>
                            )}

                            {/* Step 1: Link by 14-digit ABHA Number */}
                            {step === 1 && modalMode === 'link' && (
                                <form onSubmit={handleStartLink}>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">14-Digit ABHA Number</label>
                                        <div className="abdm-inline-row">
                                            <input
                                                type="text"
                                                className="abdm-input"
                                                placeholder="XX-XXXX-XXXX-XXXX"
                                                value={abhaIdentifier}
                                                onChange={(e) => {
                                                    setAbhaIdentifier(e.target.value);
                                                    setLookupResult(null);
                                                }}
                                                required
                                                autoFocus
                                            />
                                            {!isPatientPortal && (
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-outline"
                                                    onClick={() => handleLookupFacilityAbha({ abhaNumber: abhaIdentifier.trim() })}
                                                    disabled={loading || String(abhaIdentifier).replace(/\D/g, '').length !== 14}
                                                >
                                                    Lookup Patient
                                                </button>
                                            )}
                                        </div>
                                        {lookupResult && (
                                            <p className="abdm-input-hint">
                                                {lookupResult.found
                                                    ? `Existing in facility: ${lookupResult.patient?.name} (${lookupResult.patient?.mrn})`
                                                    : 'Not yet linked to any patient in this facility.'}
                                            </p>
                                        )}
                                    </div>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">Authentication Mode</label>
                                        <select className="abdm-input" value={authMethod} onChange={(e) => setAuthMethod(e.target.value)}>
                                            <option value="AADHAAR_OTP">Aadhaar OTP (Registered Mobile)</option>
                                            <option value="MOBILE_OTP">Mobile OTP (ABHA Registered Mobile)</option>
                                        </select>
                                    </div>
                                    {renderConsentBlock()}
                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                        <button type="submit" className="abdm-btn abdm-btn-primary" disabled={loading}>
                                            {loading ? 'Requesting OTP...' : 'Request ABDM OTP'} <FiArrowRight />
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 1: Link via ABHA Address (PHR Login) */}
                            {step === 1 && modalMode === 'address' && (
                                <form onSubmit={handleStartAddress}>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">ABHA Address</label>
                                        <div className="abdm-inline-row">
                                            <input
                                                type="text"
                                                className="abdm-input"
                                                placeholder="patientname@abdm or @sbx"
                                                value={abhaAddressInput}
                                                onChange={(e) => {
                                                    setAbhaAddressInput(e.target.value);
                                                    setAddressInfo(null);
                                                }}
                                                required
                                                autoFocus
                                            />
                                            <button type="button" className="abdm-btn abdm-btn-outline" onClick={handleSearchAddress} disabled={loading}>
                                                Check
                                            </button>
                                        </div>
                                        {addressInfo && (
                                            <p className="abdm-input-hint">
                                                {addressInfo.exists === false
                                                    ? 'Status: NOT_FOUND — Verify the ABHA Address spelling.'
                                                    : <>Status: <strong>{addressInfo.status}</strong> {addressInfo.maskedAbhaNumber ? `| ABHA: ${addressInfo.maskedAbhaNumber}` : ''} {addressInfo.authMethods?.length ? `| Methods: ${addressInfo.authMethods.join(', ')}` : ''}</>}
                                            </p>
                                        )}
                                    </div>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">Authentication Mode</label>
                                        <select className="abdm-input" value={authMethod} onChange={(e) => setAuthMethod(e.target.value)}>
                                            {(!addressInfo?.authMethods?.length || addressInfo.authMethods.includes('MOBILE_OTP')) && (
                                                <option value="MOBILE_OTP">Mobile OTP (ABHA Registered Mobile)</option>
                                            )}
                                            {(!addressInfo?.authMethods?.length || addressInfo.authMethods.includes('AADHAAR_OTP')) && (
                                                <option value="AADHAAR_OTP">Aadhaar OTP</option>
                                            )}
                                        </select>
                                    </div>
                                    {renderConsentBlock()}
                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                        <button type="submit" className="abdm-btn abdm-btn-primary" disabled={loading}>
                                            {loading ? 'Requesting OTP...' : 'Request Address OTP'} <FiArrowRight />
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 1: Check / Login via Aadhaar */}
                            {step === 1 && modalMode === 'aadhaar_login' && (
                                <form onSubmit={handleStartAadhaarLogin} noValidate>
                                    <AbdmAadhaarInput
                                        id="abdm-profile-aadhaar-login"
                                        label="Patient 12-Digit Aadhaar Number"
                                        value={aadhaarInput}
                                        onChange={setAadhaarInput}
                                        hintText="Checks if an existing ABHA exists for this Aadhaar; automatically falls back to Create ABHA if not found (ABDM-1114)."
                                        autoFocus
                                    />
                                    {renderConsentBlock()}
                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                        <button type="submit" className="abdm-btn abdm-btn-primary" disabled={loading}>
                                            {loading ? 'Checking ABHA...' : 'Verify Existing with Aadhaar'} <FiArrowRight />
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 1: Find / Recover by Mobile */}
                            {step === 1 && modalMode === 'find_mobile' && (
                                <form onSubmit={handleSearchMobile} noValidate>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label" htmlFor="abdm-profile-find-mobile">10-Digit Mobile Number</label>
                                        <div className="abdm-inline-row">
                                            <input
                                                id="abdm-profile-find-mobile"
                                                type="tel"
                                                inputMode="numeric"
                                                className={`abdm-input ${(hasLiveMobileError(mobileInput) || (mobileFieldTouched && !validateMobileNumber(mobileInput).valid)) ? 'abdm-input-error' : ''}`}
                                                placeholder="10-digit Mobile Number"
                                                value={mobileInput}
                                                onChange={(e) => {
                                                    setMobileSearchEmpty(false);
                                                    setMobileInput(e.target.value);
                                                }}
                                                onBlur={() => setMobileFieldTouched(true)}
                                                autoFocus
                                            />
                                            <button type="submit" className="abdm-btn abdm-btn-secondary" disabled={loading}>
                                                {loading ? 'Searching...' : 'Search'}
                                            </button>
                                        </div>
                                        {(hasLiveMobileError(mobileInput) || (mobileFieldTouched && !validateMobileNumber(mobileInput).valid)) && (
                                            <p className="abdm-field-error" role="alert">
                                                {MOBILE_INVALID_MESSAGE}
                                            </p>
                                        )}
                                    </div>

                                    {mobileSearchEmpty && mobileSearchResults.length === 0 && (
                                        <div className="abdm-modal-footer" style={{ justifyContent: 'flex-start', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
                                            <button
                                                type="button"
                                                className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                onClick={() => switchModeTab('create')}
                                            >
                                                Create ABHA
                                            </button>
                                            <button
                                                type="button"
                                                className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                onClick={() => {
                                                    setMobileSearchEmpty(false);
                                                    setInfoBanner('');
                                                    setErrorMessage('');
                                                    setMobileInput('');
                                                }}
                                            >
                                                Try Another Mobile
                                            </button>
                                            <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={closeModal}>Cancel</button>
                                        </div>
                                    )}

                                    {mobileSearchResults.length > 0 && (
                                        <>
                                            <div className="abdm-account-list">
                                                {mobileSearchResults.map((acc) => (
                                                    <label
                                                        key={acc.index}
                                                        className={`abdm-account-option ${selectedAccountIndex === String(acc.index) ? 'selected' : ''}`}
                                                    >
                                                        <input
                                                            type="radio"
                                                            name="selectedAbhaAccount"
                                                            checked={selectedAccountIndex === String(acc.index)}
                                                            onChange={() => setSelectedAccountIndex(String(acc.index))}
                                                        />
                                                        <div>
                                                            <div style={{ fontWeight: 600, fontSize: '13.5px' }}>{acc.name}</div>
                                                            <div style={{ fontSize: '12px', color: '#475569' }}>
                                                                {acc.maskedAbhaNumber} {acc.maskedAbhaAddress ? `| ${acc.maskedAbhaAddress}` : ''}
                                                            </div>
                                                        </div>
                                                    </label>
                                                ))}
                                            </div>
                                            {renderConsentBlock()}
                                            <div className="abdm-modal-footer">
                                                <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-primary"
                                                    onClick={handleStartFindMobileOtp}
                                                    disabled={loading}
                                                >
                                                    {loading ? 'Sending OTP...' : 'Send Recovery OTP'} <FiArrowRight />
                                                </button>
                                            </div>
                                        </>
                                    )}
                                </form>
                            )}

                            {/* Step 1: Create ABHA */}
                            {step === 1 && modalMode === 'create' && (
                                <form onSubmit={handleStartCreate} noValidate>
                                    <AbdmAadhaarInput
                                        id="abdm-profile-aadhaar-create"
                                        label="Patient Aadhaar Number"
                                        value={aadhaarInput}
                                        onChange={setAadhaarInput}
                                        autoFocus
                                    />
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label" htmlFor="abdm-profile-create-mobile">Mobile Number for ABHA (10 Digits)</label>
                                        <input
                                            id="abdm-profile-create-mobile"
                                            type="tel"
                                            inputMode="numeric"
                                            className={`abdm-input ${(hasLiveMobileError(mobileInput) || (mobileFieldTouched && !validateMobileNumber(mobileInput).valid)) ? 'abdm-input-error' : ''}`}
                                            placeholder="10-digit Mobile Number"
                                            value={mobileInput}
                                            onChange={(e) => setMobileInput(e.target.value)}
                                            onBlur={() => setMobileFieldTouched(true)}
                                        />
                                        {(hasLiveMobileError(mobileInput) || (mobileFieldTouched && !validateMobileNumber(mobileInput).valid)) && (
                                            <p className="abdm-field-error" role="alert">
                                                {MOBILE_INVALID_MESSAGE}
                                            </p>
                                        )}
                                    </div>
                                    {renderConsentBlock()}
                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                        <button type="submit" className="abdm-btn abdm-btn-primary" disabled={loading}>
                                            {loading ? 'Generating OTP...' : 'Generate Aadhaar OTP'} <FiArrowRight />
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 1: Verified Profile -> Update ABHA Mobile */}
                            {step === 1 && modalMode === 'update_mobile' && (
                                <form onSubmit={handleStartUpdateMobile}>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">New 10-Digit Mobile Number for ABHA</label>
                                        <input
                                            type="tel"
                                            className="abdm-input"
                                            maxLength="10"
                                            placeholder="10-digit Mobile Number"
                                            value={mobileInput}
                                            onChange={(e) => setMobileInput(e.target.value.replace(/\D/g, ''))}
                                            required
                                            autoFocus
                                        />
                                    </div>
                                    {renderConsentBlock()}
                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                        <button type="submit" className="abdm-btn abdm-btn-primary" disabled={loading}>
                                            {loading ? 'Sending OTP...' : 'Send Mobile OTP'} <FiArrowRight />
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 1: Verified Profile -> Unlink ABHA Confirmation */}
                            {modalMode === 'unlink' && (
                                <form onSubmit={handleConfirmUnlink}>
                                    <div className="abdm-alert-box abdm-alert-warning">
                                        Unlinking detaches this patient's ABHA from Medical365 and clears active ABDM session tokens while preserving all clinical records and consent audit history.
                                    </div>
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">Reason for Unlinking (Optional)</label>
                                        <input
                                            type="text"
                                            className="abdm-input"
                                            placeholder="e.g. Linked to incorrect patient or patient requested unlink"
                                            value={unlinkReason}
                                            onChange={(e) => setUnlinkReason(e.target.value)}
                                        />
                                    </div>
                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeModal}>Cancel</button>
                                        <button type="submit" className="abdm-btn abdm-btn-danger-outline" disabled={loading}>
                                            {loading ? 'Unlinking...' : 'Confirm Unlink ABHA'}
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 2: OTP Verification (All OTP Workflows) */}
                            {step === 2 && (
                                <form onSubmit={handleStep2Submit}>
                                    {otpHintMessage && (
                                        <div className="abdm-alert-box abdm-alert-info" style={{ marginBottom: '12px' }}>
                                            {otpHintMessage}
                                        </div>
                                    )}
                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">Enter 6-Digit ABDM OTP</label>
                                        <input
                                            type="text"
                                            className="abdm-input"
                                            maxLength="6"
                                            placeholder="••••••"
                                            value={otp}
                                            onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                                            style={{ letterSpacing: '4px', fontSize: '18px', textAlign: 'center' }}
                                            required
                                            autoFocus
                                        />
                                        <div className="abdm-resend-bar">
                                            <span>
                                                Resends used: {resendCount}/{maxResends}
                                            </span>
                                            <div style={{ display: 'flex', gap: '8px' }}>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                    onClick={handleResendOtp}
                                                    disabled={loading || resendCooldown > 0 || resendCount >= maxResends}
                                                >
                                                    <FiRefreshCw />
                                                    {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend OTP'}
                                                </button>
                                                <button
                                                    type="button"
                                                    className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                    onClick={handleBackToInputStep}
                                                    disabled={loading}
                                                >
                                                    Restart Flow
                                                </button>
                                            </div>
                                        </div>
                                    </div>

                                    {modalMode === 'create' && (
                                        <div className="abdm-form-group">
                                            <label className="abdm-input-label">Linked Mobile Number</label>
                                            <input
                                                type="tel"
                                                inputMode="numeric"
                                                className="abdm-input"
                                                placeholder="10-digit Mobile Number"
                                                value={mobileInput}
                                                onChange={(e) => setMobileInput(e.target.value)}
                                            />
                                        </div>
                                    )}

                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-outline" onClick={handleBackToInputStep} disabled={loading}>
                                            Back
                                        </button>
                                        <button type="submit" className="abdm-btn abdm-btn-primary" disabled={loading || otp.length !== 6}>
                                            {loading ? 'Verifying with ABDM...' : 'Verify OTP'}
                                        </button>
                                    </div>
                                </form>
                            )}

                            {/* Step 3: Post-Create Custom ABHA Address & Optional Verification */}
                            {step === 3 && modalMode === 'create' && (
                                <div>
                                    <div className="abdm-alert-box abdm-alert-info">
                                        ABHA created and linked! You may optionally set a custom preferred ABHA Address or verify secondary contact details.
                                    </div>

                                    {addressSuggestions.length > 0 && (
                                        <div className="abdm-form-group">
                                            <label className="abdm-input-label">Suggested ABHA Addresses</label>
                                            <div className="abdm-suggestion-chips">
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
                                        </div>
                                    )}

                                    <form onSubmit={handleSaveCustomAddress} className="abdm-form-group" noValidate>
                                        <label className="abdm-input-label" htmlFor="abdm-custom-address-input">Set Preferred ABHA Address</label>
                                        {(() => {
                                            const policyCheck = validateAbhaAddressPolicy(customAbhaAddress);
                                            return (
                                                <>
                                                    <div className="abdm-inline-row">
                                                        <input
                                                            ref={customAddressInputRef}
                                                            id="abdm-custom-address-input"
                                                            type="text"
                                                            className={`abdm-input ${!policyCheck.empty && !policyCheck.valid ? 'abdm-input-error' : ''}`}
                                                            placeholder="customname@sbx or handle (8–18 chars)"
                                                            value={customAbhaAddress}
                                                            onChange={(e) => {
                                                                setCustomAbhaAddress(e.target.value);
                                                                setCustomAddressConflict(false);
                                                                setErrorMessage('');
                                                            }}
                                                        />
                                                        <button
                                                            type="submit"
                                                            className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                            disabled={loading || !policyCheck.valid}
                                                        >
                                                            Save Address
                                                        </button>
                                                    </div>

                                                    <div
                                                        className="abdm-address-policy-box"
                                                        style={{
                                                            marginTop: '8px',
                                                            padding: '10px 12px',
                                                            borderRadius: '8px',
                                                            border: '1px solid #e2e8f0',
                                                            background: '#f8fafc',
                                                            fontSize: '12px',
                                                        }}
                                                    >
                                                        <div style={{ fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
                                                            ABHA Address Policy Rules
                                                        </div>
                                                        <ul style={{ margin: 0, paddingLeft: '16px', listStyle: 'none' }}>
                                                            {ABHA_ADDRESS_POLICY_RULES.map((rule) => {
                                                                const met = !policyCheck.empty && Boolean(policyCheck.rules[rule.key]);
                                                                return (
                                                                    <li
                                                                        key={rule.key}
                                                                        style={{
                                                                            color: met ? '#15803d' : '#b91c1c',
                                                                            fontWeight: met ? 600 : 500,
                                                                            marginBottom: '2px',
                                                                        }}
                                                                    >
                                                                        {met ? '✓' : '✗'} {rule.label}
                                                                    </li>
                                                                );
                                                            })}
                                                        </ul>
                                                    </div>

                                                    {customAddressConflict && (
                                                        <div
                                                            className="abdm-alert-box abdm-alert-warning"
                                                            style={{ marginTop: '10px' }}
                                                            role="alert"
                                                        >
                                                            <div style={{ fontWeight: 700, marginBottom: '4px' }}>
                                                                {ABHA_ADDRESS_EXISTS_MESSAGE}
                                                            </div>
                                                            <div style={{ fontSize: '12.5px', marginBottom: '8px' }}>
                                                                {abdm?.maskedAbhaAddress
                                                                    ? `Current linked ABHA address: ${abdm.maskedAbhaAddress}. Choose how to continue:`
                                                                    : 'You may proceed with the existing assigned ABHA address or enter a different custom ABHA address.'}
                                                            </div>
                                                            <div className="abdm-action-row" style={{ marginTop: 0, gap: '8px', flexWrap: 'wrap' }}>
                                                                <button
                                                                    type="button"
                                                                    className="abdm-btn abdm-btn-primary abdm-btn-sm"
                                                                    onClick={() => {
                                                                        setCustomAddressConflict(false);
                                                                        setErrorMessage('');
                                                                        toast.success('Proceeding with existing ABHA address.');
                                                                        closeModal();
                                                                    }}
                                                                >
                                                                    Proceed with Existing ABHA Address
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className="abdm-btn abdm-btn-outline abdm-btn-sm"
                                                                    onClick={() => {
                                                                        setCustomAddressConflict(false);
                                                                        setErrorMessage('');
                                                                        setCustomAbhaAddress('');
                                                                        setTimeout(() => customAddressInputRef.current?.focus(), 0);
                                                                    }}
                                                                >
                                                                    Create New ABHA Address
                                                                </button>
                                                            </div>
                                                        </div>
                                                    )}
                                                </>
                                            );
                                        })()}
                                    </form>

                                    {customAddressSavedMsg && (
                                        <div className="abdm-alert-box abdm-alert-info" style={{ marginTop: '8px', background: '#ecfdf5', color: '#065f46', borderColor: '#a7f3d0' }}>
                                            {customAddressSavedMsg}
                                        </div>
                                    )}

                                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
                                        <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenMedia('card', 'auto')} disabled={loading}>
                                            <FiCreditCard /> Preview ABHA Card (PDF/PNG)
                                        </button>
                                        <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenMedia('qr')} disabled={loading}>
                                            <FiDownload /> Preview ABHA QR
                                        </button>
                                    </div>

                                    {requiresMobilePrompt && (
                                        <div className="abdm-form-group">
                                            <label className="abdm-input-label">Verify Secondary Mobile Number</label>
                                            {!postCreateMobileOtpTxn ? (
                                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleSendEnrolMobileOtp} disabled={loading}>
                                                    Send Mobile OTP to {mobileInput}
                                                </button>
                                            ) : (
                                                <div className="abdm-inline-row" style={{ flexWrap: 'wrap' }}>
                                                    <input
                                                        type="text"
                                                        className="abdm-input"
                                                        maxLength="6"
                                                        placeholder="6-digit OTP"
                                                        value={postCreateMobileOtp}
                                                        onChange={(e) => setPostCreateMobileOtp(e.target.value.replace(/\D/g, ''))}
                                                    />
                                                    <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={handleVerifyEnrolMobileOtp} disabled={loading}>
                                                        Verify Mobile
                                                    </button>
                                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleResendEnrolMobileOtp} disabled={loading || secondaryMobileCooldown > 0}>
                                                        {secondaryMobileCooldown > 0 ? `Resend (${secondaryMobileCooldown}s)` : 'Resend OTP'}
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <div className="abdm-form-group">
                                        <label className="abdm-input-label">Optional: Verify Email Address</label>
                                        {!postCreateEmailOtpTxn ? (
                                            <div className="abdm-inline-row">
                                                <input
                                                    type="email"
                                                    className="abdm-input"
                                                    placeholder="patient@example.com"
                                                    value={emailInput}
                                                    onChange={(e) => setEmailInput(e.target.value)}
                                                />
                                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleSendEnrolEmailOtp} disabled={loading}>
                                                    Send Email OTP
                                                </button>
                                            </div>
                                        ) : (
                                            <div className="abdm-inline-row" style={{ flexWrap: 'wrap' }}>
                                                <input
                                                    type="text"
                                                    className="abdm-input"
                                                    maxLength="6"
                                                    placeholder="6-digit Email OTP"
                                                    value={postCreateEmailOtp}
                                                    onChange={(e) => setPostCreateEmailOtp(e.target.value.replace(/\D/g, ''))}
                                                />
                                                <button type="button" className="abdm-btn abdm-btn-primary abdm-btn-sm" onClick={handleVerifyEnrolEmailOtp} disabled={loading}>
                                                    Verify Email
                                                </button>
                                                <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={handleResendEnrolEmailOtp} disabled={loading || secondaryEmailCooldown > 0}>
                                                    {secondaryEmailCooldown > 0 ? `Resend (${secondaryEmailCooldown}s)` : 'Resend OTP'}
                                                </button>
                                            </div>
                                        )}
                                    </div>

                                    <div className="abdm-modal-footer">
                                        <button type="button" className="abdm-btn abdm-btn-primary" onClick={closeModal}>
                                            Finish & Done
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* ABHA Card / QR Preview Modal */}
            {mediaModal && (
                <div className="abdm-modal-overlay" onClick={closeMediaModal}>
                    <div className="abdm-modal-card" style={{ maxWidth: mediaModal.isPdf ? '780px' : undefined }} onClick={(e) => e.stopPropagation()}>
                        <div className="abdm-modal-header">
                            <h3 className="abdm-modal-title">{mediaModal.title}</h3>
                            <button type="button" className="abdm-modal-close-btn" onClick={closeMediaModal}>
                                <FiX />
                            </button>
                        </div>
                        <div className="abdm-modal-body abdm-media-preview">
                            {mediaModal.kind === 'card' && (
                                <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginBottom: '10px', flexWrap: 'wrap' }}>
                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenMedia('card', 'pdf')} disabled={loading}>
                                        Load Official PDF
                                    </button>
                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => handleOpenMedia('card', 'png')} disabled={loading}>
                                        Load Official Image (PNG)
                                    </button>
                                </div>
                            )}
                            {mediaModal.isPdf ? (
                                <iframe
                                    title={mediaModal.title}
                                    src={mediaModal.url}
                                    style={{ width: '100%', height: '480px', border: '1px solid #e2e8f0', borderRadius: '8px', background: '#f8fafc' }}
                                />
                            ) : (
                                <img src={mediaModal.url} alt={mediaModal.title} />
                            )}
                        </div>
                        <div className="abdm-modal-footer">
                            <button type="button" className="abdm-btn abdm-btn-outline" onClick={closeMediaModal}>Close</button>
                            <a href={mediaModal.url} download={mediaModal.filename} className="abdm-btn abdm-btn-primary" style={{ textDecoration: 'none' }}>
                                <FiDownload /> Download {mediaModal.isPdf ? 'PDF' : 'Image'}
                            </a>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AbdmSection;
