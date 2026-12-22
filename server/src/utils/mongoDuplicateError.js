/**
 * Parse MongoDB duplicate-key error (code 11000 / 11001) into a short,
 * user-friendly message without leaking internal collection or index details.
 */
function formatDuplicateKeyError(err) {
    if (!err) return null;
    const rawMsg = String(err.message || '');
    const isDup = err.code === 11000 || err.code === 11001 || /E11000 duplicate key/i.test(rawMsg);
    if (!isDup) return null;

    const mapField = (fieldKey) => {
        const lower = String(fieldKey || '').trim().toLowerCase();
        if (['phone', 'mobile', 'phonenumber', 'mobileno', 'contactnumber', 'alternatephone'].includes(lower)) {
            return 'Duplicate phone number';
        }
        if (['email', 'abhaemail'].includes(lower)) {
            return 'Duplicate email ID';
        }
        if (['aadhaar', 'aadhar', 'aadhaarnumber', 'aadharnumber'].includes(lower)) {
            return 'Duplicate Aadhaar number';
        }
        if (lower === 'username') {
            return 'Duplicate username';
        }
        if (['employeeid', 'empid', 'staffid', 'userid'].includes(lower)) {
            return 'Duplicate employee ID';
        }
        if (['abhanumber', 'abdm.abhanumber'].includes(lower)) {
            return 'Duplicate ABHA number';
        }
        if (['abhaaddress', 'abdm.abhaaddress'].includes(lower)) {
            return 'Duplicate ABHA address';
        }
        if (lower === 'gstin') {
            return 'Duplicate GSTIN';
        }
        const shortName = String(fieldKey).split('.').pop().replace(/([A-Z])/g, ' $1').trim();
        if (!shortName) return 'Duplicate record already exists';
        return `Duplicate ${shortName.charAt(0).toUpperCase() + shortName.slice(1)}`;
    };

    const patternKeys = Object.keys(err.keyPattern || err.keyValue || {}).filter((k) => k !== 'hospitalId');
    if (patternKeys.length > 0) {
        return mapField(patternKeys[0]);
    }

    if (/\b(?:phone|mobile)\b/i.test(rawMsg)) return 'Duplicate phone number';
    if (/\bemail\b/i.test(rawMsg)) return 'Duplicate email ID';
    if (/\baadha?r(?:Number)?\b/i.test(rawMsg)) return 'Duplicate Aadhaar number';
    if (/\busername\b/i.test(rawMsg)) return 'Duplicate username';
    if (/\b(?:employeeId|empId|staffId)\b/i.test(rawMsg)) return 'Duplicate employee ID';

    return 'Duplicate record already exists';
}

module.exports = { formatDuplicateKeyError };
