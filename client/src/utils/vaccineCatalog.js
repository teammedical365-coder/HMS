// Shared Vaccine Categories & Presets for Doctor Consultation and Assistant Immunization Drawer

export const VACCINE_CATEGORIES = [
    {
        key: 'Polio (OPV / fIPV)',
        label: 'Polio (OPV / fIPV)',
        keywords: ['opv', 'polio', 'ipv', 'fipv', 'bopv'],
        presets: [
            'OPV-0',
            'OPV-1',
            'OPV-2',
            'OPV-3',
            'OPV Booster',
            'IPV-1 (fIPV)',
            'IPV-2 (fIPV)',
            'IPV Booster'
        ]
    },
    {
        key: 'Birth Vaccines (BCG / Hep-B)',
        label: 'Birth Vaccines (BCG / Hep-B)',
        keywords: ['bcg', 'hep-b', 'hep b', 'hepatitis b', 'hbv'],
        presets: [
            'BCG',
            'Hepatitis B (Birth Dose)'
        ]
    },
    {
        key: 'Primary UIP (Pentavalent / Rotavirus / PCV)',
        label: 'Primary UIP (Pentavalent / Rotavirus / PCV)',
        keywords: ['penta', 'pentavalent', 'rota', 'rotavirus', 'pcv', 'pneumococcal', 'hib'],
        presets: [
            'Pentavalent-1',
            'Pentavalent-2',
            'Pentavalent-3',
            'Rotavirus-1',
            'Rotavirus-2',
            'Rotavirus-3',
            'PCV-1',
            'PCV-2',
            'PCV Booster'
        ]
    },
    {
        key: 'Measles / Rubella (MR / MMR)',
        label: 'Measles / Rubella (MR / MMR)',
        keywords: ['measles', 'rubella', 'mr-1', 'mr-2', 'mr ', 'mmr'],
        presets: [
            'MR-1 (Measles-Rubella)',
            'MR-2 (Measles-Rubella)',
            'MMR-1',
            'MMR-2'
        ]
    },
    {
        key: 'Boosters (DPT / Td / Vitamin A)',
        label: 'Boosters (DPT / Td / Vitamin A)',
        keywords: ['dpt', 'dtap', 'tdap', 'td ', 'tetanus', 'vitamin a', 'vit a', 'je-', 'japanese encephalitis'],
        presets: [
            'DPT Booster-1',
            'DPT Booster-2',
            'Td (Tetanus & Diphtheria)',
            'Vitamin A (Dose 1)',
            'JE-1',
            'JE-2'
        ]
    },
    {
        key: 'Optional / Private (Flu / Hep-A / Varicella / Typhoid / HPV)',
        label: 'Optional / Private (Flu / Hep-A / Varicella / Typhoid / HPV)',
        keywords: ['flu', 'influenza', 'hep-a', 'hep a', 'hepatitis a', 'varicella', 'chickenpox', 'typhoid', 'tcv', 'hpv', 'meningococcal', 'rabies'],
        presets: [
            'Influenza (Flu)',
            'Hepatitis A-1',
            'Hepatitis A-2',
            'Varicella-1 (Chickenpox)',
            'Varicella-2',
            'Typhoid Conjugate (TCV)',
            'HPV-1',
            'HPV-2',
            'Meningococcal'
        ]
    },
    {
        key: 'All / Custom',
        label: 'All / Custom',
        keywords: [],
        presets: []
    }
];

export const FOLLOW_UP_INTERVAL_SUGGESTIONS = [
    { key: 'custom', label: 'Manual Date', days: 0, months: 0 },
    { key: '4_weeks', label: '+4 Weeks', days: 28, months: 0 },
    { key: '6_weeks', label: '+6 Weeks', days: 42, months: 0 },
    { key: '10_weeks', label: '+10 Weeks', days: 70, months: 0 },
    { key: '14_weeks', label: '+14 Weeks', days: 98, months: 0 },
    { key: '6_months', label: '+6 Months', days: 0, months: 6 },
    { key: '9_months', label: '+9 Months', days: 0, months: 9 },
    { key: '16_months', label: '+16 Months', days: 0, months: 16 }
];

const ALL_KNOWN_KEYWORDS = VACCINE_CATEGORIES.flatMap(c => c.keywords);

function isInventoryVaccineItem(item) {
    const hay = `${item?.category || ''} ${item?.name || ''} ${item?.genericName || ''}`.toLowerCase();
    if (hay.includes('vaccin') || hay.includes('immun') || hay.includes('toxoid')) return true;
    return ALL_KNOWN_KEYWORDS.some(kw => hay.includes(kw));
}

const CATEGORY_INFERENCE_ORDER = [
    'Primary UIP (Pentavalent / Rotavirus / PCV)',
    'Polio (OPV / fIPV)',
    'Birth Vaccines (BCG / Hep-B)',
    'Measles / Rubella (MR / MMR)',
    'Boosters (DPT / Td / Vitamin A)',
    'Optional / Private (Flu / Hep-A / Varicella / Typhoid / HPV)'
];

export function inferVaccineCategory(vaccineName = '', rawCategory = '') {
    const exact = VACCINE_CATEGORIES.find(
        c => c.key.toLowerCase() === String(rawCategory || '').trim().toLowerCase()
    );
    if (exact && exact.key !== 'All / Custom') return exact.key;

    const hay = `${rawCategory || ''} ${vaccineName || ''}`.toLowerCase();
    for (const catKey of CATEGORY_INFERENCE_ORDER) {
        const cat = VACCINE_CATEGORIES.find(c => c.key === catKey);
        if (cat && cat.keywords.some(kw => hay.includes(kw))) {
            return cat.key;
        }
    }
    return 'All / Custom';
}

export function getVaccinesForCategory(categoryKey, inventoryItems = []) {
    const cleanInv = Array.isArray(inventoryItems) ? inventoryItems : [];
    const results = [];
    const seen = new Set();

    const addOption = (name, meta = {}) => {
        const trimmed = String(name || '').trim();
        if (!trimmed) return;
        const norm = trimmed.toLowerCase();
        if (seen.has(norm)) return;
        seen.add(norm);
        results.push({
            value: trimmed,
            label: meta.stock !== undefined && meta.stock !== null
                ? `${trimmed} (Stock: ${meta.stock})`
                : trimmed,
            category: meta.category || categoryKey,
            inventoryItemId: meta.inventoryItemId || null,
            stock: meta.stock ?? null,
            source: meta.source || 'preset'
        });
    };

    if (!categoryKey || categoryKey === 'All / Custom') {
        cleanInv.filter(isInventoryVaccineItem).forEach(item => {
            addOption(item.name, {
                category: inferVaccineCategory(item.name, item.category),
                inventoryItemId: item._id || null,
                stock: item.stock,
                source: 'inventory'
            });
        });
        VACCINE_CATEGORIES.forEach(cat => {
            if (cat.key === 'All / Custom') return;
            cat.presets.forEach(preset => addOption(preset, { category: cat.key, source: 'preset' }));
        });
        return results;
    }

    const selectedCat = VACCINE_CATEGORIES.find(c => c.key === categoryKey);
    if (!selectedCat) return results;

    cleanInv.forEach(item => {
        if (!isInventoryVaccineItem(item)) return;
        if (inferVaccineCategory(item.name, item.category) === selectedCat.key) {
            addOption(item.name, {
                category: selectedCat.key,
                inventoryItemId: item._id || null,
                stock: item.stock,
                source: 'inventory'
            });
        }
    });

    selectedCat.presets.forEach(preset => {
        addOption(preset, { category: selectedCat.key, source: 'preset' });
    });

    return results;
}

export function addDateInterval(baseDateStr, intervalKey) {
    if (!baseDateStr) return '';
    const spec = FOLLOW_UP_INTERVAL_SUGGESTIONS.find(s => s.key === intervalKey);
    if (!spec || (!spec.days && !spec.months)) return '';
    const d = new Date(baseDateStr);
    if (Number.isNaN(d.getTime())) return '';
    const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0, 0));
    if (spec.months) utc.setUTCMonth(utc.getUTCMonth() + spec.months);
    if (spec.days) utc.setUTCDate(utc.getUTCDate() + spec.days);
    return utc.toISOString().split('T')[0];
}
