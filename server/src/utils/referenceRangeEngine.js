/**
 * Reference Range Evaluation Engine — Medical365 LMS
 * Clinical-grade server-side reference range matching, abnormal flag evaluation,
 * and critical/panic value threshold detection based on patient age, gender, and configured catalogue intervals.
 */

function toTotalDays(val, unit = 'Years') {
    const n = Number(val) || 0;
    const u = String(unit || 'Years').trim().toLowerCase();
    if (u.startsWith('d')) return n;
    if (u.startsWith('m')) return n * 30.4375;
    return n * 365.25;
}

/**
 * Normalizes patient age into years, months, and days.
 * Supports DOB or explicit { age, ageUnit }.
 */
function normalizePatientDemographics(patient = {}) {
    let days = 0;
    let months = 0;
    let years = 0;

    if (patient.dob) {
        const birthDate = new Date(patient.dob);
        const now = new Date();
        if (!isNaN(birthDate.getTime())) {
            const diffTime = Math.max(0, now - birthDate);
            days = Math.floor(diffTime / (1000 * 60 * 60 * 24));
            months = Number((days / 30.4375).toFixed(2));
            years = Math.floor(days / 365.25);
        }
    } else {
        const rawAge = patient.age != null ? Number(patient.age) : null;
        const unit = String(patient.ageUnit || 'Years').trim();
        if (rawAge != null && !Number.isNaN(rawAge)) {
            days = Math.round(toTotalDays(rawAge, unit));
            months = Number((days / 30.4375).toFixed(2));
            years = unit.toLowerCase().startsWith('y') ? rawAge : Number((days / 365.25).toFixed(2));
        }
    }

    const rawGender = String(patient.gender || 'Both').trim().toLowerCase();
    let gender = 'Any';
    if (rawGender.startsWith('m')) gender = 'Male';
    else if (rawGender.startsWith('f')) gender = 'Female';
    else if (rawGender === 'other') gender = 'Other';

    return { years, months, days, gender, hasExplicitAge: Boolean(patient.dob || patient.age != null) };
}

function normalizeRangeGender(g) {
    const s = String(g || 'Both').trim().toLowerCase();
    if (s === 'male' || s === 'm') return 'Male';
    if (s === 'female' || s === 'f') return 'Female';
    if (s === 'other') return 'Other';
    return 'Both';
}

/**
 * Matches the applicable reference range from a parameter's configured ranges.
 * Never applies an adult interval automatically to a newborn or child.
 * Prefers gender-specific and narrower age-bracket matches over catch-all ranges.
 */
function findMatchingReferenceRange(referenceRanges = [], demo) {
    if (!Array.isArray(referenceRanges) || referenceRanges.length === 0) {
        return null;
    }

    const candidates = referenceRanges
        .map((range) => {
            const unit = range.ageUnit || 'Years';
            const minVal = range.minAge != null && range.minAge !== '' ? Number(range.minAge) : 0;
            const maxVal = range.maxAge != null && range.maxAge !== '' ? Number(range.maxAge) : 120;
            const minDays = toTotalDays(minVal, unit);
            const maxDays = maxVal >= 120 && String(unit).toLowerCase().startsWith('y')
                ? toTotalDays(200, 'Years')
                : toTotalDays(maxVal, unit);
            const normGender = normalizeRangeGender(range.gender);
            return { range, minDays, maxDays, spanDays: Math.max(0, maxDays - minDays), normGender };
        })
        .filter((item) => {
            if (demo.days < item.minDays || demo.days > item.maxDays) return false;
            if (item.normGender === 'Both') return true;
            if (demo.gender === 'Any') return false;
            return item.normGender === demo.gender;
        });

    if (candidates.length === 0) {
        return null;
    }

    candidates.sort((a, b) => {
        const aExact = a.normGender === demo.gender ? 0 : 1;
        const bExact = b.normGender === demo.gender ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return a.spanDays - b.spanDays;
    });

    return candidates[0].range;
}

function normalizeResultType(parameter = {}) {
    const raw = String(parameter.resultType || parameter.dataType || 'NUMERIC').trim().toUpperCase();
    if (raw === 'NUMERIC') return 'NUMERIC';
    if (raw === 'QUALITATIVE') return 'QUALITATIVE';
    if (raw === 'DROPDOWN' || raw === 'CHOICE') return 'DROPDOWN';
    if (raw === 'BOOLEAN') return 'BOOLEAN';
    return 'TEXT';
}

/**
 * Evaluates a single parameter's entered value against clinical master data.
 */
function evaluateParameter({ parameter, enteredValue, patient }) {
    const resultType = normalizeResultType(parameter);
    const dataType = resultType === 'NUMERIC'
        ? 'Numeric'
        : (resultType === 'DROPDOWN' || resultType === 'QUALITATIVE' || resultType === 'BOOLEAN')
            ? 'Choice'
            : 'Text';
    const unit = parameter.unit || '';
    const demo = normalizePatientDemographics(patient);
    const hasConfiguredRanges = Array.isArray(parameter.referenceRanges) && parameter.referenceRanges.length > 0;
    const range = findMatchingReferenceRange(parameter.referenceRanges, demo);

    let abnormalFlag = 'NORMAL';
    let criticalFlag = false;
    let numericValue = null;
    let referenceRangeText = '';
    let referenceRangeSnapshot = null;
    let rangeWarning = '';

    if (range) {
        referenceRangeSnapshot = {
            minAge: range.minAge,
            maxAge: range.maxAge,
            ageUnit: range.ageUnit || 'Years',
            gender: normalizeRangeGender(range.gender) === 'Both' ? 'Both' : normalizeRangeGender(range.gender),
            ageBracketLabel: range.ageBracketLabel || '',
            normalMin: range.normalMin,
            normalMax: range.normalMax,
            criticalLow: range.criticalLow,
            criticalHigh: range.criticalHigh,
            unit: range.unit || unit,
            interpretationNotes: range.interpretationNotes || ''
        };

        if (range.normalMin != null && range.normalMax != null) {
            referenceRangeText = `${range.normalMin} - ${range.normalMax}`;
        } else if (range.normalMin != null) {
            referenceRangeText = `>= ${range.normalMin}`;
        } else if (range.normalMax != null) {
            referenceRangeText = `<= ${range.normalMax}`;
        } else {
            referenceRangeText = range.interpretationNotes || 'See Notes';
        }
    } else if (resultType === 'NUMERIC') {
        referenceRangeText = 'No Matching Interval';
        abnormalFlag = 'RANGE_NOT_CONFIGURED';
        rangeWarning = hasConfiguredRanges
            ? `No matching reference interval configured for patient (${demo.years >= 1 ? `${demo.years} Y` : `${demo.days} D`} / ${demo.gender}).`
            : 'No biological reference interval configured in catalogue.';
    } else {
        referenceRangeText = parameter.defaultValue || '—';
    }

    const strVal = enteredValue != null ? String(enteredValue).trim() : '';

    if (strVal === '') {
        return {
            enteredValue: '',
            numericValue: null,
            unit,
            dataType,
            resultType,
            referenceRangeSnapshot,
            referenceRangeText,
            abnormalFlag: range ? 'NORMAL' : (resultType === 'NUMERIC' ? 'RANGE_NOT_CONFIGURED' : 'NOT_APPLICABLE'),
            criticalFlag: false,
            rangeWarning
        };
    }

    if (resultType === 'NUMERIC') {
        const parsed = Number(strVal);
        if (!Number.isNaN(parsed)) {
            numericValue = parsed;
            if (range) {
                if (range.criticalLow != null && parsed < Number(range.criticalLow)) {
                    criticalFlag = true;
                    abnormalFlag = 'CRITICAL LOW';
                } else if (range.criticalHigh != null && parsed > Number(range.criticalHigh)) {
                    criticalFlag = true;
                    abnormalFlag = 'CRITICAL HIGH';
                } else if (range.normalMin != null && parsed < Number(range.normalMin)) {
                    abnormalFlag = 'LOW';
                } else if (range.normalMax != null && parsed > Number(range.normalMax)) {
                    abnormalFlag = 'HIGH';
                } else {
                    abnormalFlag = 'NORMAL';
                }
            } else {
                abnormalFlag = 'RANGE_NOT_CONFIGURED';
            }
        }
    } else if (resultType === 'QUALITATIVE' || resultType === 'DROPDOWN' || resultType === 'BOOLEAN') {
        const lower = strVal.toLowerCase();
        if (['positive', 'reactive', 'present', 'detected', 'abnormal'].includes(lower)) {
            abnormalFlag = 'ABNORMAL';
        } else if (['negative', 'non-reactive', 'non reactive', 'absent', 'not detected', 'normal', 'no'].includes(lower)) {
            abnormalFlag = 'NORMAL';
        } else {
            abnormalFlag = 'NORMAL';
        }
    } else {
        abnormalFlag = 'NOT_APPLICABLE';
    }

    return {
        enteredValue: strVal,
        numericValue,
        unit,
        dataType,
        resultType,
        referenceRangeSnapshot,
        referenceRangeText,
        abnormalFlag,
        criticalFlag,
        rangeWarning
    };
}

module.exports = {
    normalizePatientDemographics,
    findMatchingReferenceRange,
    normalizeResultType,
    evaluateParameter
};
