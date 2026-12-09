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
} from 'react-icons/fi';
import AbdmConsentBlock from './AbdmConsentBlock';
import AbdmAadhaarInput from './AbdmAadhaarInput';
import {
    ABHA_EMPTY_MOBILE_SEARCH_MESSAGE,
    INITIAL_ABDM_DECLARATIONS,
    MOBILE_INVALID_MESSAGE,
    getLoggedInWorkerName,
    hasLiveMobileError,
    isAbdmConsentComplete,
    validateAadhaarNumber,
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

    // Verified result preview
    const [verifiedData, setVerifiedData] = useState(null);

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
        if (onVerifiedChange) onVerifiedChange(null);
    };

    const switchTab = (nextMode) => {
        setMode(nextMode);
        setAuthMethod(nextMode === 'address' ? 'MOBILE_OTP' : 'AADHAAR_OTP');
        setStep(1);
        setErrorMessage('');
        setInfoBanner('');
        setOtp('');
        setTxnId('');
        setMobileAccounts([]);
        setSelectedIndex('');
        setMobileFieldTouched(false);
        setMobileSearchEmpty(false);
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
                toast.success('ABDM OTP sent successfully');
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
                toast.success('ABDM OTP resent');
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
                const nextVerified = shouldAutoApply ? { ...res, _demographicsApplied: true } : res;
                setAadhaarNumber(''); // Never retain Aadhaar in client state after verification
                setVerifiedData(nextVerified);
                setStep(3);
                if (shouldAutoApply && onApplyDemographics && res.verifiedAbha?.suggestedFormFill) {
                    onApplyDemographics(res.verifiedAbha.suggestedFormFill);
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
                        onClick={() => setExpanded((prev) => !prev)}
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
                                        <input
                                            type="text"
                                            className="abdm-input"
                                            placeholder="patientname@abdm or @sbx"
                                            value={abhaAddress}
                                            onChange={(e) => setAbhaAddress(e.target.value)}
                                        />
                                        <select className="abdm-input" style={{ marginTop: '8px' }} value={authMethod} onChange={(e) => setAuthMethod(e.target.value)}>
                                            <option value="MOBILE_OTP">Mobile OTP</option>
                                            <option value="AADHAAR_OTP">Aadhaar OTP</option>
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
                            <div className="abdm-form-group">
                                <label className="abdm-input-label">Enter 6-Digit ABDM OTP</label>
                                <div className="abdm-inline-row">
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
                                    <button type="button" className="abdm-btn abdm-btn-outline abdm-btn-sm" onClick={() => setStep(1)} disabled={loading}>
                                        Back
                                    </button>
                                </div>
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
                                        {verifiedData.verifiedAbha.maskedAbhaNumber || '—'} | {verifiedData.verifiedAbha.maskedAbhaAddress || '—'}
                                    </span>
                                </div>
                                <div className="abdm-field-box">
                                    <span className="abdm-field-label">Verified Demographics</span>
                                    <span className="abdm-field-val">
                                        {verifiedData.verifiedAbha.gender || '—'} · {verifiedData.verifiedAbha.dob || verifiedData.verifiedAbha.yearOfBirth || '—'}
                                    </span>
                                </div>
                            </div>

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
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default AbdmRegistrationWidget;
