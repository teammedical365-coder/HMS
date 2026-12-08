import React, { useState } from 'react';
import { FiEye, FiEyeOff } from 'react-icons/fi';
import {
    AADHAAR_INVALID_MESSAGE,
    formatMaskedAadhaarPreview,
    hasLiveAadhaarError,
    validateAadhaarNumber,
} from '../../utils/abdmValidation';

/**
 * Masked Aadhaar input without silent length truncation or character stripping.
 * Rejects <12 digits, >12 digits, letters, and special characters cleanly before any API call.
 */
const AbdmAadhaarInput = ({
    id,
    label = '12-Digit Aadhaar Number',
    value = '',
    onChange,
    placeholder = 'Enter 12-digit Aadhaar Number',
    hintText = 'Aadhaar is masked on screen, RSA encrypted before transit, and never persisted by Medical365.',
    autoFocus = false,
}) => {
    const [revealed, setRevealed] = useState(false);
    const [blurred, setBlurred] = useState(false);

    const liveInvalid = hasLiveAadhaarError(value);
    const blurInvalid = blurred && value !== '' && !validateAadhaarNumber(value).valid;
    const showInvalid = liveInvalid || blurInvalid;
    const maskedPreview = formatMaskedAadhaarPreview(value);

    const handleValueChange = (e) => {
        const raw = e.target.value;
        if (onChange) onChange(raw);
    };

    return (
        <div className="abdm-form-group">
            {label && (
                <label className="abdm-input-label" htmlFor={id}>
                    {label}
                </label>
            )}
            <div className="abdm-aadhaar-wrap">
                <input
                    id={id}
                    type={revealed ? 'text' : 'password'}
                    inputMode="numeric"
                    autoComplete="off"
                    className={`abdm-input ${showInvalid ? 'abdm-input-error' : ''}`}
                    placeholder={placeholder}
                    value={value}
                    onChange={handleValueChange}
                    onBlur={() => setBlurred(true)}
                    autoFocus={autoFocus}
                    aria-invalid={showInvalid}
                />
                <button
                    type="button"
                    className="abdm-eye-btn"
                    onClick={() => setRevealed((prev) => !prev)}
                    aria-label={revealed ? 'Hide Aadhaar number' : 'Show Aadhaar number'}
                    title={revealed ? 'Mask Aadhaar' : 'Unmask Aadhaar'}
                >
                    {revealed ? <FiEyeOff /> : <FiEye />}
                </button>
            </div>
            {showInvalid ? (
                <p className="abdm-field-error" role="alert">
                    {AADHAAR_INVALID_MESSAGE}
                </p>
            ) : maskedPreview ? (
                <p className="abdm-input-hint" data-testid="abdm-aadhaar-masked-preview">
                    Masked Aadhaar: <strong>{maskedPreview}</strong>
                </p>
            ) : hintText ? (
                <p className="abdm-input-hint">{hintText}</p>
            ) : null}
        </div>
    );
};

export default AbdmAadhaarInput;
