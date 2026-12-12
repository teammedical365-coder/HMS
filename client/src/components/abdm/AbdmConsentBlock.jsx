import React from 'react';
import {
    ABDM_CONFIRMATION_TEMPLATES,
    ABDM_PRIVATE_DECLARATIONS_EN,
    ABDM_PRIVATE_TERMS_EN,
} from '../../utils/abdmValidation';

/**
 * Shared ABDM Consent v1.4 component (PRIVATE Entity, CRT_ABHA_102).
 * Renders verbatim Terms and Conditions + "I Agree", all 5 declarations (with #2 unchecked for Aadhaar flow),
 * and separate dynamically populated healthcare worker & beneficiary confirmations.
 */
const AbdmConsentBlock = ({
    language = 'en',
    onLanguageChange,
    consentTemplate = null,
    termsAccepted = false,
    onTermsChange,
    declarations = {},
    onDeclarationChange,
    workerName = '',
    workerConfirmed = false,
    onWorkerConfirmedChange,
    beneficiaryName = '',
    beneficiaryConfirmed = false,
    onBeneficiaryConfirmedChange,
    recordedConsent = null,
}) => {
    const termsText = consentTemplate?.termsAndConditions || ABDM_PRIVATE_TERMS_EN;
    const declList =
        Array.isArray(consentTemplate?.declarations) && consentTemplate.declarations.length === 5
            ? consentTemplate.declarations
            : ABDM_PRIVATE_DECLARATIONS_EN;

    const resolvedWorkerName = String(workerName || '').trim() || 'Authorized Healthcare Worker';
    const resolvedBeneficiaryName = String(beneficiaryName || '').trim() || 'Beneficiary';

    const workerTpl =
        consentTemplate?.confirmations?.workerTemplate || ABDM_CONFIRMATION_TEMPLATES.workerTemplate;
    const beneficiaryTpl =
        consentTemplate?.confirmations?.beneficiaryTemplate || ABDM_CONFIRMATION_TEMPLATES.beneficiaryTemplate;

    const workerText = workerTpl.replace('{{workerName}}', resolvedWorkerName);
    const beneficiaryText = beneficiaryTpl.replace('{{beneficiaryName}}', resolvedBeneficiaryName);

    return (
        <div className="abdm-consent-box" data-testid="abdm-consent-v14-box">
            <div className="abdm-consent-header">
                <p className="abdm-consent-title">
                    {consentTemplate?.title || 'ABDM Consent Agreement v1.4 (Mandatory)'}
                </p>
                {typeof onLanguageChange === 'function' && (
                    <select
                        className="abdm-consent-lang"
                        value={language}
                        onChange={(e) => onLanguageChange(e.target.value)}
                        aria-label="Consent language"
                    >
                        {[
                            { code: 'en', label: 'English' },
                            { code: 'hi', label: 'हिन्दी (Hindi)' },
                            { code: 'bn', label: 'বাংলা (Bengali)' },
                            { code: 'ta', label: 'தமிழ் (Tamil)' },
                            { code: 'te', label: 'తెలుగు (Telugu)' },
                            { code: 'mr', label: 'मराठी (Marathi)' },
                            { code: 'gu', label: 'ગુજરાતી (Gujarati)' },
                            { code: 'kn', label: 'ಕನ್ನಡ (Kannada)' },
                            { code: 'ml', label: 'മലയാളം (Malayalam)' },
                            { code: 'pa', label: 'ਪੰਜਾਬੀ (Punjabi)' },
                            { code: 'or', label: 'ଓଡ଼ିଆ (Odia)' },
                            { code: 'as', label: 'অসমীয়া (Assamese)' },
                        ]
                            .filter((item) => !Array.isArray(consentTemplate?.supportedLanguages) || consentTemplate.supportedLanguages.includes(item.code))
                            .map((item) => (
                                <option key={item.code} value={item.code}>{item.label}</option>
                            ))}
                    </select>
                )}
            </div>

            {/* Word-for-word ABDM Terms and Conditions (code: abha-enrollment, v1.4) */}
            <div className="abdm-terms-wrapper">
                <div className="abdm-terms-heading">{consentTemplate?.termsHeading || 'Terms and Conditions'}</div>
                <div className="abdm-terms-scroll consent-text" data-testid="abdm-consent-terms-text">
                    {termsText}
                </div>
                <label className="abdm-consent-check" style={{ fontWeight: 600 }}>
                    <input
                        type="checkbox"
                        checked={Boolean(termsAccepted)}
                        onChange={(e) => onTermsChange && onTermsChange(e.target.checked)}
                    />
                    <span>I Agree — I have read and accept the ABDM ABHA Terms and Conditions above.</span>
                </label>
            </div>

            {/* All 5 Mandatory/Flow Declarations (PRIVATE wording, no "government" in declarations) */}
            <div className="abdm-declarations-section">
                <div className="abdm-declarations-heading">
                    {consentTemplate?.declarationsHeading || 'I hereby declare that:'}
                </div>
                {declList.map((d) => {
                    const isChecked = Boolean(declarations[d.key]);
                    const isAltDocChecked = d.key === 'alternateDocumentOptIn' && isChecked;
                    return (
                        <div key={d.key}>
                            <label className="abdm-consent-check">
                                <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={(e) => onDeclarationChange && onDeclarationChange(d.key, e.target.checked)}
                                />
                                <span>{d.label}</span>
                            </label>
                            {isAltDocChecked && (
                                <div className="abdm-field-error" data-testid="abdm-alt-doc-warning">
                                    Alternate document enrolment is not active in Aadhaar OTP flow. Uncheck this option to continue with Aadhaar OTP.
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            {/* Separate Visible Healthcare Worker & Beneficiary Confirmations (non-editable dynamic names) */}
            <div className="abdm-confirmations-box" data-testid="abdm-consent-confirmations">
                <label className="abdm-consent-check">
                    <input
                        type="checkbox"
                        checked={Boolean(workerConfirmed)}
                        onChange={(e) => onWorkerConfirmedChange && onWorkerConfirmedChange(e.target.checked)}
                    />
                    <span>
                        {workerText}{' '}
                        <em className="abdm-role-pill">Worker: {resolvedWorkerName}</em>
                    </span>
                </label>
                <label className="abdm-consent-check">
                    <input
                        type="checkbox"
                        checked={Boolean(beneficiaryConfirmed)}
                        onChange={(e) => onBeneficiaryConfirmedChange && onBeneficiaryConfirmedChange(e.target.checked)}
                    />
                    <span>
                        {beneficiaryText}{' '}
                        <em className="abdm-role-pill">Beneficiary: {resolvedBeneficiaryName}</em>
                    </span>
                </label>
            </div>

            {recordedConsent?.grantedAt && (
                <div className="abdm-timestamp-note" data-testid="abdm-consent-timestamp">
                    Consent v{recordedConsent.consentVersion || '1.4'} recorded at{' '}
                    {new Date(recordedConsent.grantedAt).toLocaleString()} (Worker: {recordedConsent.workerName || resolvedWorkerName}; Beneficiary: {recordedConsent.beneficiaryName || resolvedBeneficiaryName}).
                </div>
            )}
        </div>
    );
};

export default AbdmConsentBlock;
