import React, { useState, useEffect, useMemo } from 'react';
import LabLayout from '../../components/lab/LabLayout';
import { labAPI } from '../../utils/api';
import toast from 'react-hot-toast';
import {
    FiLayers, FiPlus, FiEdit2, FiTrash2, FiSearch, FiDownload,
    FiUpload, FiDollarSign, FiUserCheck, FiBox, FiCheckCircle,
    FiXCircle, FiRefreshCw, FiSliders, FiX, FiDroplet
} from 'react-icons/fi';
import './LabMasterCatalogPage.css';

const DEPARTMENTS = [
    'Hematology',
    'Biochemistry',
    'Clinical Pathology',
    'General Pathology',
    'Clinical Biochemistry',
    'Hematology & Hemostasis',
    'Clinical Microbiology',
    'Serology & Immunology',
    'Histopathology / Cytology',
    'Molecular Diagnostics',
    'Blood Banking / Transfusion'
];

const TEST_CATEGORIES = [
    'Hematology',
    'Biochemistry',
    'General',
    'Routine',
    'Specialized',
    'Stat / Emergency',
    'Screening',
    'Profile'
];

const SPECIMEN_OPTIONS = [
    'Whole Blood',
    'Serum',
    'Plasma',
    'Urine',
    'Stool',
    'CSF',
    'Sputum',
    'Swab',
    'Capillary Blood'
];

const CONTAINER_OPTIONS = [
    'EDTA Tube (Purple)',
    'EDTA Tube',
    'Plain / Clot Activator (Red)',
    'SST Gel Tube (Yellow/Gold)',
    'Sodium Citrate Tube (Light Blue)',
    'Sodium Fluoride Tube (Grey)',
    'Heparin Tube (Green)',
    'Sterile Container'
];

const COMMON_UNITS = [
    'g/dL',
    'mg/dL',
    'µg/dL',
    'mmol/L',
    '%',
    'fL',
    'pg',
    '/µL',
    'mil/µL',
    '10^3/µL',
    '10^6/µL',
    'U/L',
    'mIU/L',
    'ng/mL',
    'pg/mL',
    'seconds',
    'mm/hr'
];

const RESULT_TYPE_OPTIONS = [
    { value: 'NUMERIC', label: 'NUMERIC (Numeric range check)', dataType: 'Numeric' },
    { value: 'TEXT', label: 'TEXT (Free-text result)', dataType: 'Text' },
    { value: 'QUALITATIVE', label: 'QUALITATIVE (Positive / Negative / Reactive / Non-reactive)', dataType: 'Choice' },
    { value: 'DROPDOWN', label: 'DROPDOWN (Predefined result choices)', dataType: 'Choice' },
    { value: 'BOOLEAN', label: 'BOOLEAN (Yes / No)', dataType: 'Choice' }
];

const ANALYTE_PRESETS = [
    {
        code: 'HGB',
        name: 'Hemoglobin',
        unit: 'g/dL',
        resultType: 'NUMERIC',
        decimalPlaces: 1,
        ranges: [
            { gender: 'Male', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult Male', normalMin: 13.0, normalMax: 17.0, criticalLow: 7.0, criticalHigh: 20.0 },
            { gender: 'Female', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult Female', normalMin: 12.0, normalMax: 15.5, criticalLow: 7.0, criticalHigh: 20.0 },
            { gender: 'Both', minAge: 1, maxAge: 18, ageUnit: 'Years', ageBracketLabel: 'Child / Adolescent', normalMin: 11.0, normalMax: 15.0, criticalLow: 7.0, criticalHigh: 20.0 },
            { gender: 'Both', minAge: 0, maxAge: 28, ageUnit: 'Days', ageBracketLabel: 'Newborn', normalMin: 14.5, normalMax: 22.5, criticalLow: 10.0, criticalHigh: 25.0 }
        ]
    },
    {
        code: 'RBC',
        name: 'Red Blood Cells (RBC Count)',
        unit: 'mil/µL',
        resultType: 'NUMERIC',
        decimalPlaces: 2,
        ranges: [
            { gender: 'Male', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult Male', normalMin: 4.5, normalMax: 5.5, criticalLow: 2.5, criticalHigh: 7.0 },
            { gender: 'Female', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult Female', normalMin: 3.8, normalMax: 4.8, criticalLow: 2.5, criticalHigh: 7.0 },
            { gender: 'Both', minAge: 1, maxAge: 18, ageUnit: 'Years', ageBracketLabel: 'Child', normalMin: 4.0, normalMax: 5.2, criticalLow: 2.5, criticalHigh: 7.0 }
        ]
    },
    {
        code: 'GLU',
        name: 'Blood Glucose (Fasting)',
        unit: 'mg/dL',
        resultType: 'NUMERIC',
        decimalPlaces: 0,
        ranges: [
            { gender: 'Both', minAge: 0, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'All Ages', normalMin: 70, normalMax: 100, criticalLow: 50, criticalHigh: 400 }
        ]
    },
    {
        code: 'WBC',
        name: 'Total Leucocyte Count (WBC)',
        unit: '/µL',
        resultType: 'NUMERIC',
        decimalPlaces: 0,
        ranges: [
            { gender: 'Both', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult', normalMin: 4000, normalMax: 11000, criticalLow: 2000, criticalHigh: 30000 },
            { gender: 'Both', minAge: 1, maxAge: 18, ageUnit: 'Years', ageBracketLabel: 'Child', normalMin: 5000, normalMax: 14500, criticalLow: 2000, criticalHigh: 35000 }
        ]
    },
    {
        code: 'PLT',
        name: 'Platelet Count',
        unit: '/µL',
        resultType: 'NUMERIC',
        decimalPlaces: 0,
        ranges: [
            { gender: 'Both', minAge: 0, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'All Ages', normalMin: 150000, normalMax: 410000, criticalLow: 50000, criticalHigh: 1000000 }
        ]
    },
    {
        code: 'HCT',
        name: 'Hematocrit (PCV)',
        unit: '%',
        resultType: 'NUMERIC',
        decimalPlaces: 1,
        ranges: [
            { gender: 'Male', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult Male', normalMin: 40, normalMax: 50, criticalLow: 20, criticalHigh: 60 },
            { gender: 'Female', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult Female', normalMin: 36, normalMax: 46, criticalLow: 20, criticalHigh: 60 }
        ]
    },
    {
        code: 'MCV',
        name: 'Mean Corpuscular Volume (MCV)',
        unit: 'fL',
        resultType: 'NUMERIC',
        decimalPlaces: 1,
        ranges: [
            { gender: 'Both', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult', normalMin: 83, normalMax: 101, criticalLow: null, criticalHigh: null }
        ]
    },
    {
        code: 'MCH',
        name: 'Mean Corpuscular Hemoglobin (MCH)',
        unit: 'pg',
        resultType: 'NUMERIC',
        decimalPlaces: 1,
        ranges: [
            { gender: 'Both', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult', normalMin: 27, normalMax: 32, criticalLow: null, criticalHigh: null }
        ]
    },
    {
        code: 'MCHC',
        name: 'MCHC',
        unit: 'g/dL',
        resultType: 'NUMERIC',
        decimalPlaces: 1,
        ranges: [
            { gender: 'Both', minAge: 18, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'Adult', normalMin: 31.5, normalMax: 34.5, criticalLow: null, criticalHigh: null }
        ]
    },
    {
        code: 'NEUT',
        name: 'Neutrophils',
        unit: '%',
        resultType: 'NUMERIC',
        decimalPlaces: 0,
        ranges: [
            { gender: 'Both', minAge: 0, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'All Ages', normalMin: 40, normalMax: 80, criticalLow: null, criticalHigh: null }
        ]
    },
    {
        code: 'LYMPH',
        name: 'Lymphocytes',
        unit: '%',
        resultType: 'NUMERIC',
        decimalPlaces: 0,
        ranges: [
            { gender: 'Both', minAge: 0, maxAge: 120, ageUnit: 'Years', ageBracketLabel: 'All Ages', normalMin: 20, normalMax: 40, criticalLow: null, criticalHigh: null }
        ]
    }
];

const AGE_BRACKET_PRESETS = [
    { id: 'ALL', label: 'All Ages (0–120 Years)', minAge: 0, maxAge: 120, ageUnit: 'Years' },
    { id: 'NEWBORN', label: 'Newborn (0–28 Days)', minAge: 0, maxAge: 28, ageUnit: 'Days' },
    { id: 'INFANT', label: 'Infant (1–12 Months)', minAge: 1, maxAge: 12, ageUnit: 'Months' },
    { id: 'CHILD', label: 'Child (1–12 Years)', minAge: 1, maxAge: 12, ageUnit: 'Years' },
    { id: 'ADOLESCENT', label: 'Adolescent (12–18 Years)', minAge: 12, maxAge: 18, ageUnit: 'Years' },
    { id: 'ADULT', label: 'Adult (18–60 Years)', minAge: 18, maxAge: 60, ageUnit: 'Years' },
    { id: 'ADULT_ALL', label: 'Adult & Senior (18–120 Years)', minAge: 18, maxAge: 120, ageUnit: 'Years' },
    { id: 'SENIOR', label: 'Senior (60–120 Years)', minAge: 60, maxAge: 120, ageUnit: 'Years' }
];

const AGE_MIN_OPTIONS = [
    { value: 0, label: '0 (Birth / Newborn)' },
    { value: 1, label: '1' },
    { value: 5, label: '5' },
    { value: 12, label: '12 (Adolescent)' },
    { value: 18, label: '18 (Adult)' },
    { value: 45, label: '45' },
    { value: 60, label: '60 (Senior)' }
];

const AGE_MAX_OPTIONS = [
    { value: 1, label: '1' },
    { value: 12, label: '12 (Child Max)' },
    { value: 18, label: '18 (Adolescent Max)' },
    { value: 28, label: '28 (Newborn Days)' },
    { value: 60, label: '60 (Adult Max)' },
    { value: 120, label: '120 (Lifespan / All Ages)' }
];

const AGE_UNITS = ['Years', 'Months', 'Days'];
const GENDERS = ['Both', 'Male', 'Female'];
const DATA_TYPES = ['Numeric', 'Text', 'Choice'];

const normalizeResultType = (param = {}) => {
    const rt = String(param.resultType || '').toUpperCase();
    if (['NUMERIC', 'TEXT', 'QUALITATIVE', 'DROPDOWN', 'BOOLEAN'].includes(rt)) return rt;
    const dt = String(param.dataType || '').toLowerCase();
    if (dt === 'text') return 'TEXT';
    if (dt === 'choice') return 'DROPDOWN';
    return 'NUMERIC';
};

const normalizeGenderVal = (g) => {
    const s = String(g || '').trim().toUpperCase();
    if (s === 'MALE' || s === 'M') return 'Male';
    if (s === 'FEMALE' || s === 'F') return 'Female';
    return 'Both';
};

const formatIntervalSummary = (range = {}) => {
    const g = normalizeGenderVal(range.gender);
    const gLabel = g === 'Both' ? 'All Genders' : g;
    const unit = range.ageUnit || 'Years';
    const min = range.minAge ?? 0;
    const max = range.maxAge ?? 120;
    if (unit === 'Years' && Number(min) === 0 && Number(max) >= 120) {
        return `${gLabel} • 0 to 120+ (All Ages)`;
    }
    return `${gLabel} • ${min} to ${max} ${unit}${range.ageBracketLabel ? ` (${range.ageBracketLabel})` : ''}`;
};

const TUBE_COLOR_MAP = {
    lavender: '#8b5cf6',
    purple: '#8b5cf6',
    red: '#ef4444',
    'light blue': '#38bdf8',
    blue: '#2563eb',
    'royal blue': '#1d4ed8',
    grey: '#64748b',
    gray: '#64748b',
    green: '#10b981',
    yellow: '#eab308',
    gold: '#ca8a04',
    black: '#0f172a',
    pink: '#ec4899',
    white: '#e2e8f0'
};

const resolveTubeHex = (tubeColor, explicitHex) => {
    if (explicitHex && explicitHex.startsWith('#')) return explicitHex;
    const key = String(tubeColor || '').toLowerCase().trim();
    return TUBE_COLOR_MAP[key] || '#8b5cf6';
};

const LabMasterCatalogPage = () => {
    const [activeTab, setActiveTab] = useState('tests'); // 'tests' | 'packages' | 'specimens' | 'doctors' | 'prices'

    // ── Tests & Parameters State ──
    const [tests, setTests] = useState([]);
    const [testsLoading, setTestsLoading] = useState(false);
    const [testSearch, setTestSearch] = useState('');
    const [testDeptFilter, setTestDeptFilter] = useState('all');
    const [testCatFilter, setTestCatFilter] = useState('all');
    const [testActiveFilter, setTestActiveFilter] = useState('all');
    const [testModalOpen, setTestModalOpen] = useState(false);
    const [editingTest, setEditingTest] = useState(null);
    const [testForm, setTestForm] = useState(defaultTestForm());
    const [savingTest, setSavingTest] = useState(false);
    const [csvImportModal, setCsvImportModal] = useState(false);
    const [csvText, setCsvText] = useState('');
    const [importingCsv, setImportingCsv] = useState(false);

    // ── Packages State ──
    const [packages, setPackages] = useState([]);
    const [packagesLoading, setPackagesLoading] = useState(false);
    const [pkgModalOpen, setPkgModalOpen] = useState(false);
    const [editingPkg, setEditingPkg] = useState(null);
    const [pkgForm, setPkgForm] = useState(defaultPkgForm());
    const [pkgTestFilter, setPkgTestFilter] = useState('');
    const [savingPkg, setSavingPkg] = useState(false);

    // ── Specimens & Containers State ──
    const [specimens, setSpecimens] = useState([]);
    const [containers, setContainers] = useState([]);
    const [specimensLoading, setSpecimensLoading] = useState(false);
    const [specimenModalOpen, setSpecimenModalOpen] = useState(false);
    const [editingSpecimenIdx, setEditingSpecimenIdx] = useState(null);
    const [specimenForm, setSpecimenForm] = useState({ specimenCode: '', specimenName: '', description: '' });
    const [containerModalOpen, setContainerModalOpen] = useState(false);
    const [editingContainerIdx, setEditingContainerIdx] = useState(null);
    const [containerForm, setContainerForm] = useState({ containerCode: '', containerName: '', tubeColor: 'Lavender', additive: '', minimumVolume: '2 ml' });

    // ── Referring Doctors State ──
    const [doctors, setDoctors] = useState([]);
    const [doctorsLoading, setDoctorsLoading] = useState(false);
    const [doctorSearch, setDoctorSearch] = useState('');
    const [doctorModalOpen, setDoctorModalOpen] = useState(false);
    const [editingDoctor, setEditingDoctor] = useState(null);
    const [doctorForm, setDoctorForm] = useState(defaultDoctorForm());
    const [savingDoctor, setSavingDoctor] = useState(false);

    // ── Price List State ──
    const [pricesData, setPricesData] = useState({ tests: [], packages: [] });
    const [pricesLoading, setPricesLoading] = useState(false);
    const [priceUpdates, setPriceUpdates] = useState({});
    const [savingPrices, setSavingPrices] = useState(false);

    function defaultTestForm() {
        return {
            testName: '',
            testCode: '',
            shortName: '',
            department: 'Hematology',
            category: 'Hematology',
            specimenType: 'Whole Blood',
            containerType: 'EDTA Tube (Purple)',
            requiredVolume: '2-3 ml',
            referenceSummary: '',
            fastingRequired: false,
            fastingInstructions: '',
            turnaroundTime: 24,
            standardPrice: '',
            parameters: []
        };
    }

    function defaultPkgForm() {
        return {
            packageName: '',
            packageCode: '',
            description: '',
            tests: [],
            discountedPrice: 0,
            department: 'Health Packages',
            category: 'General'
        };
    }

    function defaultDoctorForm() {
        return {
            doctorName: '',
            registrationNumber: '',
            qualification: 'MBBS',
            specialization: 'General Medicine',
            clinicHospitalName: '',
            contactNumber: '',
            email: '',
            address: '',
            commissionRule: { type: 'NONE', value: 0, notes: '' }
        };
    }

    // Load initial tab data
    useEffect(() => {
        if (activeTab === 'tests') loadTests();
        if (activeTab === 'packages') loadPackages();
        if (activeTab === 'specimens') loadSpecimensAndContainers();
        if (activeTab === 'doctors') loadDoctors();
        if (activeTab === 'prices') loadPrices();
    }, [activeTab]);

    // ==================== 1. TESTS API HANDLERS ====================
    const loadTests = async () => {
        setTestsLoading(true);
        try {
            const res = await labAPI.master.getTests({
                search: testSearch,
                department: testDeptFilter,
                category: testCatFilter,
                isActive: testActiveFilter
            });
            if (res.success) setTests(res.data || []);
        } catch (err) {
            toast.error('Failed to load test catalog');
        } finally {
            setTestsLoading(false);
        }
    };

    const handleOpenCreateTest = () => {
        setEditingTest(null);
        setTestForm(defaultTestForm());
        setTestModalOpen(true);
    };

    const handleOpenEditTest = (t) => {
        setEditingTest(t);
        const clonedParams = Array.isArray(t.parameters)
            ? JSON.parse(JSON.stringify(t.parameters)).map((p, idx) => ({
                ...p,
                resultType: normalizeResultType(p),
                dataType: RESULT_TYPE_OPTIONS.find(o => o.value === normalizeResultType(p))?.dataType || p.dataType || 'Numeric',
                displayOrder: p.displayOrder || (idx + 1),
                referenceRanges: Array.isArray(p.referenceRanges)
                    ? p.referenceRanges.map(r => ({
                        ...r,
                        gender: normalizeGenderVal(r.gender),
                        ageUnit: r.ageUnit || 'Years'
                    }))
                    : []
            }))
            : [];
        setTestForm({
            testName: t.testName || t.name || '',
            testCode: t.testCode || t.code || '',
            shortName: t.shortName || '',
            department: t.department || 'Hematology',
            category: t.category || 'Hematology',
            specimenType: t.specimenType || 'Whole Blood',
            containerType: t.containerType || 'EDTA Tube (Purple)',
            requiredVolume: t.requiredVolume || '2-3 ml',
            referenceSummary: t.referenceSummary || '',
            fastingRequired: Boolean(t.fastingRequired),
            fastingInstructions: t.fastingInstructions || '',
            turnaroundTime: t.turnaroundTime || 24,
            standardPrice: t.standardPrice ?? t.price ?? 0,
            parameters: clonedParams
        });
        setTestModalOpen(true);
    };

    const handleSaveTest = async (e) => {
        e.preventDefault();
        setSavingTest(true);
        try {
            if (editingTest) {
                const res = await labAPI.master.updateTest(editingTest._id, testForm);
                if (res.success) {
                    toast.success('Test updated successfully!');
                    setTestModalOpen(false);
                    loadTests();
                }
            } else {
                const res = await labAPI.master.createTest(testForm);
                if (res.success) {
                    toast.success('Test created successfully!');
                    setTestModalOpen(false);
                    loadTests();
                }
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Error saving test');
        } finally {
            setSavingTest(false);
        }
    };

    const handleToggleTestStatus = async (id) => {
        try {
            const res = await labAPI.master.toggleTestStatus(id);
            if (res.success) {
                toast.success(res.message);
                loadTests();
            }
        } catch (err) {
            toast.error('Failed to toggle test status');
        }
    };

    // Parameter sub-form helpers
    const addParameter = () => {
        setTestForm(prev => ({
            ...prev,
            parameters: [
                ...prev.parameters,
                {
                    parameterName: '',
                    parameterCode: '',
                    unit: '',
                    resultType: 'NUMERIC',
                    dataType: 'Numeric',
                    decimalPlaces: 1,
                    displayOrder: prev.parameters.length + 1,
                    isRequired: true,
                    choices: [],
                    referenceRanges: [
                        {
                            minAge: 0,
                            maxAge: 120,
                            ageUnit: 'Years',
                            ageBracketLabel: 'All Ages',
                            gender: 'Both',
                            normalMin: null,
                            normalMax: null,
                            criticalLow: null,
                            criticalHigh: null,
                            unit: '',
                            interpretationNotes: ''
                        }
                    ]
                }
            ]
        }));
    };

    const applyPresetToParameter = (pIdx, presetCode) => {
        const preset = ANALYTE_PRESETS.find(pr => pr.code === presetCode);
        if (!preset) return;
        setTestForm(prev => {
            const copy = [...prev.parameters];
            copy[pIdx] = {
                ...copy[pIdx],
                parameterCode: preset.code,
                parameterName: preset.name,
                unit: preset.unit,
                resultType: preset.resultType || 'NUMERIC',
                dataType: 'Numeric',
                decimalPlaces: preset.decimalPlaces ?? 1,
                referenceRanges: (preset.ranges || []).map(r => ({
                    ...r,
                    unit: preset.unit,
                    interpretationNotes: ''
                }))
            };
            return { ...prev, parameters: copy };
        });
    };

    const updateParameterResultType = (pIdx, resultTypeVal) => {
        const meta = RESULT_TYPE_OPTIONS.find(o => o.value === resultTypeVal) || RESULT_TYPE_OPTIONS[0];
        setTestForm(prev => {
            const copy = [...prev.parameters];
            const cur = copy[pIdx];
            let nextChoices = Array.isArray(cur.choices) ? cur.choices : [];
            if (resultTypeVal === 'QUALITATIVE' && nextChoices.length === 0) {
                nextChoices = ['Negative', 'Positive', 'Non-Reactive', 'Reactive'];
            } else if (resultTypeVal === 'BOOLEAN') {
                nextChoices = ['No', 'Yes'];
            }
            copy[pIdx] = {
                ...cur,
                resultType: resultTypeVal,
                dataType: meta.dataType,
                choices: nextChoices
            };
            return { ...prev, parameters: copy };
        });
    };

    const applyAgeBracketPreset = (pIdx, rIdx, bracketId) => {
        const b = AGE_BRACKET_PRESETS.find(x => x.id === bracketId);
        if (!b) return;
        setTestForm(prev => {
            const copy = [...prev.parameters];
            const rRanges = [...(copy[pIdx].referenceRanges || [])];
            rRanges[rIdx] = {
                ...rRanges[rIdx],
                minAge: b.minAge,
                maxAge: b.maxAge,
                ageUnit: b.ageUnit,
                ageBracketLabel: b.label.split('(')[0].trim()
            };
            copy[pIdx].referenceRanges = rRanges;
            return { ...prev, parameters: copy };
        });
    };

    const applyCbcPanelTemplate = () => {
        const cbcCodes = ['HGB', 'RBC', 'WBC', 'PLT', 'HCT', 'MCV', 'MCH', 'MCHC', 'NEUT', 'LYMPH'];
        const builtParams = cbcCodes.map((code, idx) => {
            const pr = ANALYTE_PRESETS.find(x => x.code === code);
            return {
                parameterCode: pr.code,
                parameterName: pr.name,
                unit: pr.unit,
                resultType: 'NUMERIC',
                dataType: 'Numeric',
                decimalPlaces: pr.decimalPlaces ?? 1,
                displayOrder: idx + 1,
                isRequired: true,
                choices: [],
                referenceRanges: (pr.ranges || []).map(r => ({
                    ...r,
                    unit: pr.unit,
                    interpretationNotes: ''
                }))
            };
        });
        setTestForm(prev => ({
            ...prev,
            testCode: prev.testCode || 'CBC',
            testName: prev.testName || 'Complete Blood Count (CBC)',
            shortName: prev.shortName || 'CBC',
            department: 'Hematology',
            category: 'Hematology',
            specimenType: 'Whole Blood',
            containerType: 'EDTA Tube (Purple)',
            referenceSummary: prev.referenceSummary || 'Age & gender stratified hematology physiological intervals',
            parameters: builtParams
        }));
        toast.success('Loaded 10-analyte CBC panel template (editable before saving)');
    };

    const removeParameter = (idx) => {
        setTestForm(prev => ({
            ...prev,
            parameters: prev.parameters.filter((_, i) => i !== idx)
        }));
    };

    const updateParameterField = (pIdx, field, val) => {
        setTestForm(prev => {
            const copy = [...prev.parameters];
            copy[pIdx] = { ...copy[pIdx], [field]: val };
            return { ...prev, parameters: copy };
        });
    };

    const addReferenceRange = (pIdx) => {
        setTestForm(prev => {
            const copy = [...prev.parameters];
            const p = copy[pIdx];
            p.referenceRanges = [
                ...(p.referenceRanges || []),
                {
                    minAge: 0,
                    maxAge: 120,
                    ageUnit: 'Years',
                    gender: 'Both',
                    ageBracketLabel: 'All Ages',
                    normalMin: null,
                    normalMax: null,
                    criticalLow: null,
                    criticalHigh: null,
                    unit: p.unit || '',
                    interpretationNotes: ''
                }
            ];
            return { ...prev, parameters: copy };
        });
    };

    const updateReferenceRangeField = (pIdx, rIdx, field, val) => {
        setTestForm(prev => {
            const copy = [...prev.parameters];
            const rRanges = [...(copy[pIdx].referenceRanges || [])];
            rRanges[rIdx] = { ...rRanges[rIdx], [field]: val };
            copy[pIdx].referenceRanges = rRanges;
            return { ...prev, parameters: copy };
        });
    };

    const removeReferenceRange = (pIdx, rIdx) => {
        setTestForm(prev => {
            const copy = [...prev.parameters];
            copy[pIdx].referenceRanges = copy[pIdx].referenceRanges.filter((_, i) => i !== rIdx);
            return { ...prev, parameters: copy };
        });
    };

    // CSV Import / Export
    const handleExportTestsCsv = () => {
        window.open('/api/lab/master/tests/export/csv', '_blank');
    };

    const handleImportCsv = async () => {
        if (!csvText.trim()) return toast.error('Please paste CSV content');
        setImportingCsv(true);
        try {
            const res = await labAPI.master.importTestsCsv(csvText);
            if (res.success) {
                toast.success(res.message);
                setCsvImportModal(false);
                setCsvText('');
                loadTests();
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'CSV Import failed');
        } finally {
            setImportingCsv(false);
        }
    };


    // ==================== 2. PACKAGES API HANDLERS ====================
    const loadPackages = async () => {
        setPackagesLoading(true);
        try {
            const [pRes, tRes] = await Promise.all([
                labAPI.master.getPackages(),
                tests.length === 0 ? labAPI.master.getTests() : Promise.resolve({ success: true, data: tests })
            ]);
            if (pRes.success) setPackages(pRes.data || []);
            if (tRes.success && tests.length === 0) setTests(tRes.data || []);
        } catch (err) {
            toast.error('Failed to load packages');
        } finally {
            setPackagesLoading(false);
        }
    };

    const handleOpenCreatePkg = () => {
        setEditingPkg(null);
        setPkgForm(defaultPkgForm());
        setPkgTestFilter('');
        setPkgModalOpen(true);
    };

    const handleOpenEditPkg = (p) => {
        setEditingPkg(p);
        setPkgForm({
            packageName: p.packageName || p.name || '',
            packageCode: p.packageCode || p.code || '',
            description: p.description || '',
            tests: (p.tests || []).map(t => (t._id || t)),
            discountedPrice: p.discountedPrice ?? 0,
            department: p.department || 'Health Packages',
            category: p.category || 'General'
        });
        setPkgTestFilter('');
        setPkgModalOpen(true);
    };

    const handleTogglePkgStatus = async (id) => {
        try {
            const res = await labAPI.master.togglePackageStatus(id);
            if (res.success) {
                toast.success(res.message);
                loadPackages();
            }
        } catch (err) {
            toast.error('Failed to update package status');
        }
    };

    const handleSavePkg = async (e) => {
        e.preventDefault();
        setSavingPkg(true);
        try {
            if (editingPkg) {
                const res = await labAPI.master.updatePackage(editingPkg._id, pkgForm);
                if (res.success) {
                    toast.success('Package updated successfully!');
                    setPkgModalOpen(false);
                    loadPackages();
                }
            } else {
                const res = await labAPI.master.createPackage(pkgForm);
                if (res.success) {
                    toast.success(res.message);
                    setPkgModalOpen(false);
                    loadPackages();
                }
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Error saving package');
        } finally {
            setSavingPkg(false);
        }
    };

    // Calculate live selected test price sum
    const selectedTestsTotal = useMemo(() => {
        const selectedSet = new Set(pkgForm.tests.map(String));
        return tests
            .filter(t => selectedSet.has(String(t._id)))
            .reduce((sum, t) => sum + (Number(t.standardPrice || t.price) || 0), 0);
    }, [pkgForm.tests, tests]);

    const filteredTestsForPkg = useMemo(() => {
        const q = pkgTestFilter.trim().toLowerCase();
        if (!q) return tests;
        return tests.filter(t =>
            String(t.testName || t.name || '').toLowerCase().includes(q) ||
            String(t.testCode || t.code || '').toLowerCase().includes(q) ||
            String(t.department || '').toLowerCase().includes(q)
        );
    }, [tests, pkgTestFilter]);


    // ==================== 3. SPECIMENS & CONTAINERS ====================
    const loadSpecimensAndContainers = async () => {
        setSpecimensLoading(true);
        try {
            const [sRes, cRes] = await Promise.all([
                labAPI.master.getSpecimens(),
                labAPI.master.getContainers()
            ]);
            if (sRes.success) setSpecimens(sRes.data || []);
            if (cRes.success) setContainers(cRes.data || []);
        } catch (err) {
            toast.error('Failed to load specimen standards');
        } finally {
            setSpecimensLoading(false);
        }
    };

    const handleOpenAddSpecimen = () => {
        setEditingSpecimenIdx(null);
        setSpecimenForm({ specimenCode: '', specimenName: '', description: '' });
        setSpecimenModalOpen(true);
    };

    const handleOpenEditSpecimen = (s, idx) => {
        setEditingSpecimenIdx(idx);
        setSpecimenForm({
            specimenCode: s.specimenCode || s.code || '',
            specimenName: s.specimenName || s.name || '',
            description: s.description || ''
        });
        setSpecimenModalOpen(true);
    };

    const handleDeleteSpecimen = (idx) => {
        const target = specimens[idx];
        if (!window.confirm(`Remove specimen "${target?.specimenName || target?.specimenCode}" from view?`)) return;
        setSpecimens(prev => prev.filter((_, i) => i !== idx));
        toast.success('Specimen removed');
    };

    const handleSaveSpecimen = async (e) => {
        e.preventDefault();
        try {
            if (editingSpecimenIdx !== null) {
                const target = specimens[editingSpecimenIdx];
                if (!target?._id) {
                    const res = await labAPI.master.createSpecimen(specimenForm);
                    if (res.success) {
                        toast.success('Specimen standard saved!');
                        setSpecimenModalOpen(false);
                        loadSpecimensAndContainers();
                        return;
                    }
                } else {
                    setSpecimens(prev => prev.map((item, idx) => (idx === editingSpecimenIdx ? { ...item, ...specimenForm } : item)));
                    toast.success('Specimen details updated!');
                    setSpecimenModalOpen(false);
                    return;
                }
            }
            const res = await labAPI.master.createSpecimen(specimenForm);
            if (res.success) {
                toast.success('Specimen type added!');
                setSpecimenModalOpen(false);
                setSpecimenForm({ specimenCode: '', specimenName: '', description: '' });
                loadSpecimensAndContainers();
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Error saving specimen');
        }
    };

    const handleOpenAddContainer = () => {
        setEditingContainerIdx(null);
        setContainerForm({ containerCode: '', containerName: '', tubeColor: 'Lavender', additive: '', minimumVolume: '2 ml' });
        setContainerModalOpen(true);
    };

    const handleOpenEditContainer = (c, idx) => {
        setEditingContainerIdx(idx);
        setContainerForm({
            containerCode: c.containerCode || c.code || '',
            containerName: c.containerName || c.name || '',
            tubeColor: c.tubeColor || 'Lavender',
            additive: c.additive || '',
            minimumVolume: c.minimumVolume || '2 ml'
        });
        setContainerModalOpen(true);
    };

    const handleDeleteContainer = (idx) => {
        const target = containers[idx];
        if (!window.confirm(`Remove container "${target?.containerName || target?.containerCode}" from view?`)) return;
        setContainers(prev => prev.filter((_, i) => i !== idx));
        toast.success('Container removed');
    };

    const handleSaveContainer = async (e) => {
        e.preventDefault();
        try {
            const payload = {
                ...containerForm,
                labelColor: resolveTubeHex(containerForm.tubeColor)
            };
            if (editingContainerIdx !== null) {
                const target = containers[editingContainerIdx];
                if (!target?._id) {
                    const res = await labAPI.master.createContainer(payload);
                    if (res.success) {
                        toast.success('Container standard saved!');
                        setContainerModalOpen(false);
                        loadSpecimensAndContainers();
                        return;
                    }
                } else {
                    setContainers(prev => prev.map((item, idx) => (idx === editingContainerIdx ? { ...item, ...payload } : item)));
                    toast.success('Container details updated!');
                    setContainerModalOpen(false);
                    return;
                }
            }
            const res = await labAPI.master.createContainer(payload);
            if (res.success) {
                toast.success('Container type added!');
                setContainerModalOpen(false);
                setContainerForm({ containerCode: '', containerName: '', tubeColor: 'Lavender', additive: '', minimumVolume: '2 ml' });
                loadSpecimensAndContainers();
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Error saving container');
        }
    };


    // ==================== 4. REFERRING DOCTORS ====================
    const loadDoctors = async () => {
        setDoctorsLoading(true);
        try {
            const res = await labAPI.master.getDoctors({ search: doctorSearch });
            if (res.success) setDoctors(res.data || []);
        } catch (err) {
            toast.error('Failed to load referring doctors');
        } finally {
            setDoctorsLoading(false);
        }
    };

    const handleSaveDoctor = async (e) => {
        e.preventDefault();
        setSavingDoctor(true);
        try {
            if (editingDoctor) {
                const res = await labAPI.master.updateDoctor(editingDoctor._id, doctorForm);
                if (res.success) {
                    toast.success('Doctor details updated!');
                    setDoctorModalOpen(false);
                    loadDoctors();
                }
            } else {
                const res = await labAPI.master.createDoctor(doctorForm);
                if (res.success) {
                    toast.success(res.message);
                    setDoctorModalOpen(false);
                    loadDoctors();
                }
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Error saving doctor');
        } finally {
            setSavingDoctor(false);
        }
    };


    // ==================== 5. STANDARD PRICE LIST ====================
    const loadPrices = async () => {
        setPricesLoading(true);
        try {
            const res = await labAPI.master.getPrices();
            if (res.success) {
                setPricesData({ tests: res.tests || [], packages: res.packages || [] });
                setPriceUpdates({});
            }
        } catch (err) {
            toast.error('Failed to load price list');
        } finally {
            setPricesLoading(false);
        }
    };

    const handlePriceInputChange = (id, type, newPrice) => {
        setPriceUpdates(prev => ({
            ...prev,
            [`${type}_${id}`]: {
                id,
                type,
                standardPrice: Number(newPrice)
            }
        }));
    };

    const handleSaveAllPrices = async () => {
        const updatesList = Object.values(priceUpdates);
        if (updatesList.length === 0) return toast('No price changes to save', { icon: 'ℹ️' });

        const invalid = updatesList.some(u => isNaN(u.standardPrice) || u.standardPrice < 0);
        if (invalid) return toast.error('Standard prices cannot be negative numbers');

        setSavingPrices(true);
        try {
            const res = await labAPI.master.updatePrices(updatesList);
            if (res.success) {
                toast.success(res.message);
                loadPrices();
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'Failed to update prices');
        } finally {
            setSavingPrices(false);
        }
    };


    return (
        <LabLayout
            title="Test Catalogue & Master Standards"
            subtitle="Diagnostic tests, biological reference ranges, health packages, specimen containers & tariff master"
        >
            <div className="lmd-module-root">
                {/* Top Navigation Tabs */}
                <div className="lmd-tab-nav" role="tablist">
                    <button
                        type="button"
                        className={`lmd-tab-btn ${activeTab === 'tests' ? 'active' : ''}`}
                        onClick={() => setActiveTab('tests')}
                    >
                        <FiLayers /> Test Catalog &amp; Parameters
                    </button>
                    <button
                        type="button"
                        className={`lmd-tab-btn ${activeTab === 'packages' ? 'active' : ''}`}
                        onClick={() => setActiveTab('packages')}
                    >
                        <FiBox /> Packages &amp; Profiles
                    </button>
                    <button
                        type="button"
                        className={`lmd-tab-btn ${activeTab === 'specimens' ? 'active' : ''}`}
                        onClick={() => setActiveTab('specimens')}
                    >
                        <FiSliders /> Specimens &amp; Containers
                    </button>
                    <button
                        type="button"
                        className={`lmd-tab-btn ${activeTab === 'doctors' ? 'active' : ''}`}
                        onClick={() => setActiveTab('doctors')}
                    >
                        <FiUserCheck /> Referring Doctors
                    </button>
                    <button
                        type="button"
                        className={`lmd-tab-btn ${activeTab === 'prices' ? 'active' : ''}`}
                        onClick={() => setActiveTab('prices')}
                    >
                        <FiDollarSign /> Standard Price List
                    </button>
                </div>

                {/* =========================================================
                    TAB 1: TEST CATALOG & PARAMETERS
                   ========================================================= */}
                {activeTab === 'tests' && (
                    <div className="lmd-content-pane">
                        <div className="lmd-action-bar">
                            <div className="lmd-search-group">
                                <FiSearch className="lmd-search-icon" />
                                <input
                                    type="text"
                                    placeholder="Search test by name or code (e.g. CBC, Lipid)..."
                                    value={testSearch}
                                    onChange={(e) => setTestSearch(e.target.value)}
                                    onKeyDown={(e) => e.key === 'Enter' && loadTests()}
                                />
                                <button type="button" className="lmd-btn-filter" onClick={loadTests}>Search</button>
                            </div>

                            <div className="lmd-filter-selects">
                                <select
                                    value={testDeptFilter}
                                    onChange={(e) => { setTestDeptFilter(e.target.value); setTimeout(loadTests, 10); }}
                                >
                                    <option value="all">All Departments</option>
                                    {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
                                </select>

                                <select
                                    value={testActiveFilter}
                                    onChange={(e) => { setTestActiveFilter(e.target.value); setTimeout(loadTests, 10); }}
                                >
                                    <option value="all">All Status</option>
                                    <option value="true">Active Only</option>
                                    <option value="false">Inactive Only</option>
                                </select>
                            </div>

                            <div className="lmd-actions-right">
                                <button type="button" className="lmd-btn-outline" onClick={handleExportTestsCsv} title="Download CSV">
                                    <FiDownload /> Export CSV
                                </button>
                                <button type="button" className="lmd-btn-outline" onClick={() => setCsvImportModal(true)} title="Import CSV">
                                    <FiUpload /> Import CSV
                                </button>
                                <button type="button" className="lmd-btn-primary" onClick={handleOpenCreateTest}>
                                    <FiPlus /> Add Test Panel
                                </button>
                            </div>
                        </div>

                        <div className="lmd-table-wrapper">
                            {testsLoading ? (
                                <div className="lmd-loading-box">
                                    <FiRefreshCw className="spin" size={22} />
                                    <span>Loading diagnostic test catalog...</span>
                                </div>
                            ) : tests.length === 0 ? (
                                <div className="lmd-empty-box">
                                    <p>No diagnostic tests match your criteria.</p>
                                    <button type="button" className="lmd-btn-primary" onClick={handleOpenCreateTest}>
                                        <FiPlus /> Create First Test
                                    </button>
                                </div>
                            ) : (
                                <table className="lmd-table">
                                    <thead>
                                        <tr>
                                            <th>Code</th>
                                            <th>Test Name</th>
                                            <th>Department</th>
                                            <th>Specimen &amp; Container</th>
                                            <th>TAT</th>
                                            <th>Parameters</th>
                                            <th>Price (₹)</th>
                                            <th>Status</th>
                                            <th className="col-right">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {tests.map(t => (
                                            <tr key={t._id}>
                                                <td>
                                                    <span className="lmd-code-badge">{t.testCode || t.code}</span>
                                                </td>
                                                <td>
                                                    <div className="bold">{t.testName || t.name}</div>
                                                    {t.shortName && <div className="subtext">({t.shortName})</div>}
                                                </td>
                                                <td><span className="lmd-tag">{t.department || 'General'}</span></td>
                                                <td>
                                                    <div className="bold" style={{ fontSize: '13px', fontWeight: 600 }}>{t.specimenType}</div>
                                                    <div className="subtext">{t.containerType} ({t.requiredVolume})</div>
                                                </td>
                                                <td>{t.turnaroundTime || 24} {t.tatUnit || 'h'}</td>
                                                <td>
                                                    <span className="lmd-pill">
                                                        {(t.parameters || []).length} parameter(s)
                                                    </span>
                                                </td>
                                                <td className="bold text-emerald">₹{Number(t.standardPrice || t.price || 0).toLocaleString('en-IN')}</td>
                                                <td>
                                                    <span className={`lmd-status-dot ${t.isActive !== false ? 'active' : 'inactive'}`}>
                                                        {t.isActive !== false ? 'Active' : 'Inactive'}
                                                    </span>
                                                </td>
                                                <td className="col-right">
                                                    <div className="lmd-table-actions">
                                                        <button type="button" onClick={() => handleOpenEditTest(t)} className="lmd-icon-btn" title="Edit Test & Parameters">
                                                            <FiEdit2 />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleToggleTestStatus(t._id)}
                                                            className={`lmd-icon-btn ${t.isActive !== false ? 'btn-deactivate' : 'btn-activate'}`}
                                                            title={t.isActive !== false ? 'Deactivate' : 'Activate'}
                                                        >
                                                            {t.isActive !== false ? <FiXCircle /> : <FiCheckCircle />}
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    </div>
                )}

                {/* =========================================================
                    TAB 2: PACKAGES & PROFILES
                   ========================================================= */}
                {activeTab === 'packages' && (
                    <div className="lmd-content-pane">
                        <div className="lmd-action-bar">
                            <div>
                                <h3 className="lmd-action-bar-title">Health Checkup Packages &amp; Profiles ({packages.length})</h3>
                                <p className="subtext">Bundled diagnostic panels with automated patient savings calculation</p>
                            </div>
                            <div className="lmd-actions-right">
                                <button type="button" className="lmd-btn-primary" onClick={handleOpenCreatePkg}>
                                    <FiPlus /> Create New Package
                                </button>
                            </div>
                        </div>

                        <div className="lmd-table-wrapper">
                            {packagesLoading ? (
                                <div className="lmd-loading-box"><FiRefreshCw className="spin" size={22} /> Loading packages...</div>
                            ) : packages.length === 0 ? (
                                <div className="lmd-empty-box">
                                    <p>No bundled test packages created yet.</p>
                                    <button type="button" className="lmd-btn-primary" onClick={handleOpenCreatePkg}>
                                        <FiPlus /> Create First Package
                                    </button>
                                </div>
                            ) : (
                                <table className="lmd-table">
                                    <thead>
                                        <tr>
                                            <th>Code</th>
                                            <th>Package Name</th>
                                            <th>Included Tests</th>
                                            <th>Individual Total</th>
                                            <th>Package Price</th>
                                            <th>Patient Savings</th>
                                            <th>Status</th>
                                            <th className="col-right">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {packages.map(p => (
                                            <tr key={p._id}>
                                                <td>
                                                    <span className="lmd-code-badge purple">{p.packageCode || p.code}</span>
                                                </td>
                                                <td>
                                                    <div className="bold">{p.packageName || p.name}</div>
                                                    {p.description && <div className="subtext">{p.description}</div>}
                                                </td>
                                                <td>
                                                    <div className="lmd-tag-list">
                                                        {(p.tests || []).map((t, idx) => (
                                                            <span key={t._id || idx} className="lmd-tag">{t.testName || t.name || 'Test'}</span>
                                                        ))}
                                                    </div>
                                                </td>
                                                <td>₹{Number(p.standardPrice || p.price || 0).toLocaleString('en-IN')}</td>
                                                <td className="bold text-emerald">₹{Number(p.discountedPrice ?? p.standardPrice ?? 0).toLocaleString('en-IN')}</td>
                                                <td>
                                                    {p.savings > 0 ? (
                                                        <span className="lmd-savings-badge">Save ₹{Number(p.savings).toLocaleString('en-IN')}</span>
                                                    ) : '—'}
                                                </td>
                                                <td>
                                                    <span className={`lmd-status-dot ${p.isActive !== false ? 'active' : 'inactive'}`}>
                                                        {p.isActive !== false ? 'Active' : 'Inactive'}
                                                    </span>
                                                </td>
                                                <td className="col-right">
                                                    <div className="lmd-table-actions">
                                                        <button type="button" onClick={() => handleOpenEditPkg(p)} className="lmd-icon-btn" title="Edit Package">
                                                            <FiEdit2 />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleTogglePkgStatus(p._id)}
                                                            className={`lmd-icon-btn ${p.isActive !== false ? 'btn-deactivate' : 'btn-activate'}`}
                                                            title={p.isActive !== false ? 'Deactivate Package' : 'Activate Package'}
                                                        >
                                                            {p.isActive !== false ? <FiXCircle /> : <FiCheckCircle />}
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    </div>
                )}

                {/* =========================================================
                    TAB 3: SPECIMENS & CONTAINERS MASTER (Section 3)
                   ========================================================= */}
                {activeTab === 'specimens' && (
                    <div className="lmd-stack-sections">
                        {/* Section A: Specimen Types */}
                        <section className="lmd-section-card">
                            <div className="lmd-section-card-header">
                                <div className="lmd-section-title-group">
                                    <span className="lmd-section-icon-badge">
                                        <FiDroplet />
                                    </span>
                                    <div>
                                        <h3 className="lmd-section-heading">Specimen Types</h3>
                                        <p className="lmd-section-subtitle">Standardized clinical biological specimens for sample collection &amp; barcoding</p>
                                    </div>
                                </div>
                                <button type="button" className="lmd-btn-primary" onClick={handleOpenAddSpecimen}>
                                    <FiPlus /> Add Specimen
                                </button>
                            </div>

                            <div className="lmd-table-wrapper">
                                {specimensLoading ? (
                                    <div className="lmd-loading-box"><FiRefreshCw className="spin" size={20} /> Loading specimen types...</div>
                                ) : specimens.length === 0 ? (
                                    <div className="lmd-empty-box">
                                        <p>No specimen types configured yet.</p>
                                        <button type="button" className="lmd-btn-primary" onClick={handleOpenAddSpecimen}>
                                            <FiPlus /> Add First Specimen
                                        </button>
                                    </div>
                                ) : (
                                    <table className="lmd-table">
                                        <thead>
                                            <tr>
                                                <th style={{ width: '130px' }}>Code</th>
                                                <th style={{ width: '240px' }}>Name</th>
                                                <th>Description</th>
                                                <th className="col-right" style={{ width: '120px' }}>Actions</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {specimens.map((s, idx) => (
                                                <tr key={s._id || `${s.specimenCode}-${idx}`}>
                                                    <td>
                                                        <span className="lmd-code-badge">{s.specimenCode || s.code}</span>
                                                    </td>
                                                    <td className="bold">{s.specimenName || s.name}</td>
                                                    <td>{s.description || '—'}</td>
                                                    <td className="col-right">
                                                        <div className="lmd-table-actions">
                                                            <button
                                                                type="button"
                                                                className="lmd-icon-btn"
                                                                onClick={() => handleOpenEditSpecimen(s, idx)}
                                                                title="Edit Specimen"
                                                            >
                                                                <FiEdit2 />
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="lmd-icon-btn danger"
                                                                onClick={() => handleDeleteSpecimen(idx)}
                                                                title="Remove Specimen"
                                                            >
                                                                <FiTrash2 />
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                        </section>

                        {/* Section B: Container / Tube Standards */}
                        <section className="lmd-section-card">
                            <div className="lmd-section-card-header">
                                <div className="lmd-section-title-group">
                                    <span className="lmd-section-icon-badge teal">
                                        <FiSliders />
                                    </span>
                                    <div>
                                        <h3 className="lmd-section-heading">Container / Tube Standards</h3>
                                        <p className="lmd-section-subtitle">Vacutainer cap colors, chemical additives, and minimum draw volume requirements</p>
                                    </div>
                                </div>
                                <button type="button" className="lmd-btn-primary" onClick={handleOpenAddContainer}>
                                    <FiPlus /> Add Container
                                </button>
                            </div>

                            <div className="lmd-table-wrapper">
                                {specimensLoading ? (
                                    <div className="lmd-loading-box"><FiRefreshCw className="spin" size={20} /> Loading container standards...</div>
                                ) : containers.length === 0 ? (
                                    <div className="lmd-empty-box">
                                        <p>No container standards configured yet.</p>
                                        <button type="button" className="lmd-btn-primary" onClick={handleOpenAddContainer}>
                                            <FiPlus /> Add First Container
                                        </button>
                                    </div>
                                ) : (
                                    <table className="lmd-table">
                                        <thead>
                                            <tr>
                                                <th style={{ width: '130px' }}>Code</th>
                                                <th>Container Name</th>
                                                <th style={{ width: '160px' }}>Color</th>
                                                <th>Additive</th>
                                                <th style={{ width: '110px' }}>Volume</th>
                                                <th className="col-right" style={{ width: '120px' }}>Actions</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {containers.map((c, idx) => (
                                                <tr key={c._id || `${c.containerCode}-${idx}`}>
                                                    <td>
                                                        <span className="lmd-code-badge teal">{c.containerCode || c.code}</span>
                                                    </td>
                                                    <td className="bold">{c.containerName || c.name}</td>
                                                    <td>
                                                        <span className="lmd-tube-color-pill">
                                                            <span
                                                                className="lmd-color-dot"
                                                                style={{ background: resolveTubeHex(c.tubeColor, c.labelColor) }}
                                                            />
                                                            <span>{c.tubeColor || 'Standard'}</span>
                                                        </span>
                                                    </td>
                                                    <td>{c.additive || 'None'}</td>
                                                    <td>
                                                        <span className="lmd-pill">{c.minimumVolume || '2 ml'}</span>
                                                    </td>
                                                    <td className="col-right">
                                                        <div className="lmd-table-actions">
                                                            <button
                                                                type="button"
                                                                className="lmd-icon-btn"
                                                                onClick={() => handleOpenEditContainer(c, idx)}
                                                                title="Edit Container"
                                                            >
                                                                <FiEdit2 />
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="lmd-icon-btn danger"
                                                                onClick={() => handleDeleteContainer(idx)}
                                                                title="Remove Container"
                                                            >
                                                                <FiTrash2 />
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                        </section>
                    </div>
                )}

                {/* =========================================================
                    TAB 4: REFERRING DOCTORS MASTER
                   ========================================================= */}
                {activeTab === 'doctors' && (
                    <div className="lmd-content-pane">
                        <div className="lmd-action-bar">
                            <div className="lmd-search-group">
                                <FiSearch className="lmd-search-icon" />
                                <input
                                    type="text"
                                    placeholder="Search by doctor name or registration number..."
                                    value={doctorSearch}
                                    onChange={(e) => setDoctorSearch(e.target.value)}
                                    onKeyDown={(e) => e.key === 'Enter' && loadDoctors()}
                                />
                                <button type="button" className="lmd-btn-filter" onClick={loadDoctors}>Search</button>
                            </div>
                            <div className="lmd-actions-right">
                                <button
                                    type="button"
                                    className="lmd-btn-primary"
                                    onClick={() => { setEditingDoctor(null); setDoctorForm(defaultDoctorForm()); setDoctorModalOpen(true); }}
                                >
                                    <FiPlus /> Register Referring Doctor
                                </button>
                            </div>
                        </div>

                        <div className="lmd-table-wrapper">
                            {doctorsLoading ? (
                                <div className="lmd-loading-box"><FiRefreshCw className="spin" size={20} /> Loading doctors directory...</div>
                            ) : doctors.length === 0 ? (
                                <div className="lmd-empty-box">
                                    <p>No referring doctors registered yet.</p>
                                    <button
                                        type="button"
                                        className="lmd-btn-primary"
                                        onClick={() => { setEditingDoctor(null); setDoctorForm(defaultDoctorForm()); setDoctorModalOpen(true); }}
                                    >
                                        <FiPlus /> Register First Doctor
                                    </button>
                                </div>
                            ) : (
                                <table className="lmd-table">
                                    <thead>
                                        <tr>
                                            <th>Doctor Name</th>
                                            <th>Reg. Number</th>
                                            <th>Specialization</th>
                                            <th>Clinic / Hospital</th>
                                            <th>Contact</th>
                                            <th>Commission Rule</th>
                                            <th>Status</th>
                                            <th className="col-right">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {doctors.map(d => (
                                            <tr key={d._id}>
                                                <td className="bold text-blue">Dr. {d.doctorName}</td>
                                                <td>{d.registrationNumber || '—'}</td>
                                                <td><span className="lmd-tag">{d.specialization}</span></td>
                                                <td>{d.clinicHospitalName || 'Private Practice'}</td>
                                                <td>
                                                    <div>{d.contactNumber || '—'}</div>
                                                    {d.email && <div className="subtext">{d.email}</div>}
                                                </td>
                                                <td>
                                                    {d.commissionRule?.type && d.commissionRule?.type !== 'NONE' ? (
                                                        <span className="lmd-pill">
                                                            {d.commissionRule?.type === 'PERCENTAGE' ? `${d.commissionRule?.value}%` : `₹${d.commissionRule?.value}`}
                                                        </span>
                                                    ) : <span className="subtext">Standard</span>}
                                                </td>
                                                <td>
                                                    <span className={`lmd-status-dot ${d.isActive !== false ? 'active' : 'inactive'}`}>
                                                        {d.isActive !== false ? 'Active' : 'Inactive'}
                                                    </span>
                                                </td>
                                                <td className="col-right">
                                                    <div className="lmd-table-actions">
                                                        <button
                                                            type="button"
                                                            onClick={() => { setEditingDoctor(d); setDoctorForm(d); setDoctorModalOpen(true); }}
                                                            className="lmd-icon-btn"
                                                            title="Edit Doctor"
                                                        >
                                                            <FiEdit2 />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    </div>
                )}

                {/* =========================================================
                    TAB 5: STANDARD PRICE LIST MANAGEMENT
                   ========================================================= */}
                {activeTab === 'prices' && (
                    <div className="lmd-content-pane">
                        <div className="lmd-action-bar">
                            <div>
                                <h3 className="lmd-action-bar-title">Standard Price List</h3>
                                <p className="subtext">Bulk edit laboratory tariffs and packages. Prices must be non-negative values.</p>
                            </div>
                            <div className="lmd-actions-right">
                                <button
                                    type="button"
                                    className="lmd-btn-primary"
                                    onClick={handleSaveAllPrices}
                                    disabled={savingPrices || Object.keys(priceUpdates).length === 0}
                                >
                                    <FiDollarSign /> {savingPrices ? 'Saving…' : `Save Price Changes (${Object.keys(priceUpdates).length})`}
                                </button>
                            </div>
                        </div>

                        <div className="lmd-table-wrapper">
                            {pricesLoading ? (
                                <div className="lmd-loading-box"><FiRefreshCw className="spin" size={20} /> Loading price list...</div>
                            ) : (
                                <table className="lmd-table">
                                    <thead>
                                        <tr>
                                            <th>Type</th>
                                            <th>Item Code</th>
                                            <th>Item Name</th>
                                            <th>Department</th>
                                            <th>Standard Tariff (₹)</th>
                                            <th>Status</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {pricesData.tests.map(t => {
                                            const updateKey = `TEST_${t.id}`;
                                            const currentVal = priceUpdates[updateKey]?.standardPrice !== undefined
                                                ? priceUpdates[updateKey].standardPrice
                                                : t.standardPrice;

                                            return (
                                                <tr key={t.id}>
                                                    <td><span className="lmd-badge-test">TEST</span></td>
                                                    <td><span className="lmd-code-badge">{t.code}</span></td>
                                                    <td className="bold">{t.name}</td>
                                                    <td>{t.department}</td>
                                                    <td>
                                                        <div className="lmd-price-input-wrap">
                                                            <span>₹</span>
                                                            <input
                                                                type="number"
                                                                min="0"
                                                                value={currentVal}
                                                                onChange={(e) => handlePriceInputChange(t.id, 'TEST', e.target.value)}
                                                            />
                                                        </div>
                                                    </td>
                                                    <td>
                                                        <span className={`lmd-status-dot ${t.isActive !== false ? 'active' : 'inactive'}`}>
                                                            {t.isActive !== false ? 'Active' : 'Inactive'}
                                                        </span>
                                                    </td>
                                                </tr>
                                            );
                                        })}

                                        {pricesData.packages.map(p => {
                                            const updateKey = `PACKAGE_${p.id}`;
                                            const currentVal = priceUpdates[updateKey]?.standardPrice !== undefined
                                                ? priceUpdates[updateKey].standardPrice
                                                : p.discountedPrice;

                                            return (
                                                <tr key={p.id}>
                                                    <td><span className="lmd-badge-pkg">PACKAGE</span></td>
                                                    <td><span className="lmd-code-badge purple">{p.code}</span></td>
                                                    <td className="bold">{p.name}</td>
                                                    <td>{p.department}</td>
                                                    <td>
                                                        <div className="lmd-price-input-wrap">
                                                            <span>₹</span>
                                                            <input
                                                                type="number"
                                                                min="0"
                                                                value={currentVal}
                                                                onChange={(e) => handlePriceInputChange(p.id, 'PACKAGE', e.target.value)}
                                                            />
                                                        </div>
                                                    </td>
                                                    <td>
                                                        <span className={`lmd-status-dot ${p.isActive !== false ? 'active' : 'inactive'}`}>
                                                            {p.isActive !== false ? 'Active' : 'Inactive'}
                                                        </span>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    </div>
                )}
            </div>

            {/* =====================================================================
                MODAL 1: ADD / EDIT DIAGNOSTIC TEST PANEL TO CATALOGUE (Reference Spec)
               ===================================================================== */}
            {testModalOpen && (
                <div className="lmd-modal-overlay" onClick={() => setTestModalOpen(false)}>
                    <div className="lmd-ref-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="lmd-ref-modal-hdr">
                            <h3>{editingTest ? 'Edit Diagnostic Test Panel in Catalogue' : 'Add Diagnostic Test Panel to Catalogue'}</h3>
                            <button type="button" className="lmd-close-btn" onClick={() => setTestModalOpen(false)} aria-label="Close modal">
                                <FiX size={18} />
                            </button>
                        </div>

                        <form onSubmit={handleSaveTest} className="lmd-modal-form-shell">
                            <div className="lmd-modal-body">
                                {/* 1. Main Test Panel Fields (3x3 Reference Grid) */}
                                <div className="lmd-ref-panel-grid">
                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Test Code <span className="lmd-req">*</span></label>
                                        </div>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. CBC, LIPID, GLU"
                                            value={testForm.testCode}
                                            onChange={(e) => setTestForm({ ...testForm, testCode: e.target.value.toUpperCase() })}
                                        />
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Panel Name <span className="lmd-req">*</span></label>
                                        </div>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. Complete Blood Count"
                                            value={testForm.testName}
                                            onChange={(e) => setTestForm({ ...testForm, testName: e.target.value })}
                                        />
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Department <span className="lmd-req">*</span></label>
                                        </div>
                                        <select
                                            value={testForm.department}
                                            onChange={(e) => {
                                                const nextDept = e.target.value;
                                                setTestForm(prev => ({
                                                    ...prev,
                                                    department: nextDept,
                                                    category: TEST_CATEGORIES.includes(nextDept) ? nextDept : prev.category
                                                }));
                                            }}
                                        >
                                            {Array.from(new Set([testForm.department, ...DEPARTMENTS].filter(Boolean))).map(d => (
                                                <option key={d} value={d}>{d}</option>
                                            ))}
                                        </select>
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Category <span className="lmd-req">*</span></label>
                                            <span className="lmd-field-hint">{TEST_CATEGORIES.length} available</span>
                                        </div>
                                        <select
                                            value={testForm.category || 'General'}
                                            onChange={(e) => setTestForm({ ...testForm, category: e.target.value })}
                                        >
                                            {Array.from(new Set([testForm.category, ...TEST_CATEGORIES].filter(Boolean))).map(c => (
                                                <option key={c} value={c}>{c}</option>
                                            ))}
                                        </select>
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Specimen Type</label>
                                        </div>
                                        <select
                                            value={testForm.specimenType || 'Whole Blood'}
                                            onChange={(e) => setTestForm({ ...testForm, specimenType: e.target.value })}
                                        >
                                            {Array.from(new Set([
                                                testForm.specimenType,
                                                ...SPECIMEN_OPTIONS,
                                                ...specimens.map(s => s.specimenName).filter(Boolean)
                                            ].filter(Boolean))).map(sp => (
                                                <option key={sp} value={sp}>{sp}</option>
                                            ))}
                                        </select>
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Container / Tube</label>
                                        </div>
                                        <select
                                            value={testForm.containerType || 'EDTA Tube (Purple)'}
                                            onChange={(e) => setTestForm({ ...testForm, containerType: e.target.value })}
                                        >
                                            {Array.from(new Set([
                                                testForm.containerType,
                                                ...CONTAINER_OPTIONS,
                                                ...containers.map(c => c.containerName).filter(Boolean)
                                            ].filter(Boolean))).map(ct => (
                                                <option key={ct} value={ct}>{ct}</option>
                                            ))}
                                        </select>
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Standard Price (₹) <span className="lmd-req">*</span></label>
                                        </div>
                                        <input
                                            type="number"
                                            min="0"
                                            step="0.01"
                                            required
                                            placeholder="45.00"
                                            value={testForm.standardPrice}
                                            onChange={(e) => setTestForm({ ...testForm, standardPrice: e.target.value === '' ? '' : Number(e.target.value) })}
                                        />
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Turnaround Hours (TAT)</label>
                                        </div>
                                        <input
                                            type="number"
                                            min="1"
                                            placeholder="24"
                                            value={testForm.turnaroundTime}
                                            onChange={(e) => setTestForm({ ...testForm, turnaroundTime: Number(e.target.value) })}
                                        />
                                    </div>

                                    <div className="lmd-form-group">
                                        <div className="lmd-field-top-row">
                                            <label>Reference Summary</label>
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="e.g. Normal adult physiological limits"
                                            value={testForm.referenceSummary || ''}
                                            onChange={(e) => setTestForm({ ...testForm, referenceSummary: e.target.value })}
                                        />
                                    </div>
                                </div>

                                {/* Optional Fasting Toggle */}
                                <div className="lmd-fasting-box" style={{ marginTop: '14px' }}>
                                    <label className="lmd-chk-label">
                                        <input
                                            type="checkbox"
                                            checked={testForm.fastingRequired}
                                            onChange={(e) => setTestForm({ ...testForm, fastingRequired: e.target.checked })}
                                        />
                                        <span>Fasting Required for this diagnostic panel</span>
                                    </label>
                                    {testForm.fastingRequired && (
                                        <div className="lmd-form-group" style={{ marginTop: '8px' }}>
                                            <input
                                                type="text"
                                                placeholder="e.g. 10–12 hours overnight water-only fasting required"
                                                value={testForm.fastingInstructions}
                                                onChange={(e) => setTestForm({ ...testForm, fastingInstructions: e.target.value })}
                                            />
                                        </div>
                                    )}
                                </div>

                                {/* 2. Structured Analytes & Parameters */}
                                <div>
                                    <div className="lmd-analyte-hdr">
                                        <div>
                                            <h4>Structured Analytes &amp; Parameters</h4>
                                            <p>Define individual measured parameters, numeric limits, and age/gender biological intervals.</p>
                                        </div>
                                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                            <button
                                                type="button"
                                                className="lmd-btn-cbc-preset"
                                                onClick={applyCbcPanelTemplate}
                                                title="Populate 10 standard editable CBC analytes (Hemoglobin, RBC, WBC, Platelets, PCV, MCV, MCH, MCHC, Neutrophils, Lymphocytes)"
                                            >
                                                <FiLayers size={13} /> Load CBC 10-Parameter Preset
                                            </button>
                                            <button type="button" className="lmd-btn-add-outline" onClick={addParameter}>
                                                <FiPlus size={14} /> Add Parameter
                                            </button>
                                        </div>
                                    </div>

                                    {testForm.parameters.length === 0 ? (
                                        <div className="lmd-param-empty">
                                            No sub-parameters added. This test will be recorded as a single flat result. Click <strong>&ldquo;Add Parameter&rdquo;</strong> to configure multi-analyte profiles (e.g. CBC, Metabolic Panel).
                                        </div>
                                    ) : (
                                        <div className="lmd-param-list">
                                            {testForm.parameters.map((param, pIdx) => {
                                                const activeResultType = normalizeResultType(param);
                                                const isNumericParam = activeResultType === 'NUMERIC';
                                                const needsChoicesInput = activeResultType === 'DROPDOWN' || activeResultType === 'QUALITATIVE';

                                                return (
                                                    <div key={param._id || pIdx} className="lmd-analyte-card">
                                                        {/* Parameter Header */}
                                                        <div className="lmd-analyte-card-top">
                                                            <span className="lmd-param-pill-blue">Parameter #{pIdx + 1}</span>
                                                            <button
                                                                type="button"
                                                                className="lmd-btn-danger-ghost"
                                                                onClick={() => removeParameter(pIdx)}
                                                            >
                                                                <FiTrash2 size={13} /> Remove Parameter
                                                            </button>
                                                        </div>

                                                        {/* Row 1: Parameter Code + Presets Dropdown | Analyte Name */}
                                                        <div className="lmd-analyte-grid-2">
                                                            <div className="lmd-form-group">
                                                                <div className="lmd-field-top-row">
                                                                    <label>Parameter Code <span className="lmd-req">*</span></label>
                                                                    <span className="lmd-field-hint">Type custom or select preset</span>
                                                                </div>
                                                                <div className="lmd-inline-split">
                                                                    <input
                                                                        type="text"
                                                                        required
                                                                        placeholder="E.G. HGB, RBC, GLU OR CUSTOM"
                                                                        value={param.parameterCode || ''}
                                                                        onChange={(e) => updateParameterField(pIdx, 'parameterCode', e.target.value.toUpperCase())}
                                                                    />
                                                                    <select
                                                                        value=""
                                                                        onChange={(e) => {
                                                                            if (e.target.value) applyPresetToParameter(pIdx, e.target.value);
                                                                        }}
                                                                    >
                                                                        <option value="">Presets ({ANALYTE_PRESETS.length})</option>
                                                                        {ANALYTE_PRESETS.map(pr => (
                                                                            <option key={pr.code} value={pr.code}>
                                                                                {pr.code} ({pr.name})
                                                                            </option>
                                                                        ))}
                                                                    </select>
                                                                </div>
                                                            </div>

                                                            <div className="lmd-form-group">
                                                                <div className="lmd-field-top-row">
                                                                    <label>Analyte Name <span className="lmd-req">*</span></label>
                                                                </div>
                                                                <input
                                                                    type="text"
                                                                    required
                                                                    placeholder="e.g. Hemoglobin, Fasting Blood Glucose"
                                                                    value={param.parameterName || ''}
                                                                    onChange={(e) => updateParameterField(pIdx, 'parameterName', e.target.value)}
                                                                />
                                                            </div>
                                                        </div>

                                                        {/* Row 2: Unit of Measure (Custom + Dropdown) | Result Type */}
                                                        <div className="lmd-analyte-grid-2">
                                                            <div className="lmd-form-group">
                                                                <div className="lmd-field-top-row">
                                                                    <label>Unit of Measure</label>
                                                                    <span className="lmd-field-hint">Type custom or select</span>
                                                                </div>
                                                                <div className="lmd-inline-split">
                                                                    <input
                                                                        type="text"
                                                                        placeholder="e.g. g/dL, mg/dL, %"
                                                                        value={param.unit || ''}
                                                                        onChange={(e) => updateParameterField(pIdx, 'unit', e.target.value)}
                                                                    />
                                                                    <select
                                                                        value={COMMON_UNITS.includes(param.unit) ? param.unit : ''}
                                                                        onChange={(e) => {
                                                                            if (e.target.value) updateParameterField(pIdx, 'unit', e.target.value);
                                                                        }}
                                                                    >
                                                                        <option value="">-- Select Unit...</option>
                                                                        {COMMON_UNITS.map(u => (
                                                                            <option key={u} value={u}>{u}</option>
                                                                        ))}
                                                                    </select>
                                                                </div>
                                                            </div>

                                                            <div className="lmd-form-group">
                                                                <div className="lmd-field-top-row">
                                                                    <label>Result Type</label>
                                                                </div>
                                                                <select
                                                                    value={activeResultType}
                                                                    onChange={(e) => updateParameterResultType(pIdx, e.target.value)}
                                                                >
                                                                    {RESULT_TYPE_OPTIONS.map(opt => (
                                                                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                                                                    ))}
                                                                </select>
                                                            </div>
                                                        </div>

                                                        {needsChoicesInput && (
                                                            <div className="lmd-form-group" style={{ marginBottom: '14px' }}>
                                                                <label>Predefined Result Choices (comma-separated)</label>
                                                                <input
                                                                    type="text"
                                                                    placeholder="e.g. Negative, Positive, Non-Reactive, Reactive"
                                                                    value={Array.isArray(param.choices) ? param.choices.join(', ') : ''}
                                                                    onChange={(e) => updateParameterField(
                                                                        pIdx,
                                                                        'choices',
                                                                        e.target.value.split(',').map(s => s.trim()).filter(Boolean)
                                                                    )}
                                                                />
                                                            </div>
                                                        )}

                                                        {/* 3. Reference Intervals & Clinical Limits */}
                                                        {isNumericParam && (
                                                            <div className="lmd-ranges-block" style={{ marginTop: '6px' }}>
                                                                <div className="lmd-ranges-hdr" style={{ marginBottom: '10px' }}>
                                                                    <div>
                                                                        <div style={{ display: 'flex', alignItems: 'center' }}>
                                                                            <span style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a' }}>
                                                                                Reference Intervals ({(param.referenceRanges || []).length})
                                                                            </span>
                                                                            <span className="lmd-clsi-badge">CLSI / ISO Compliant</span>
                                                                        </div>
                                                                        <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#64748b' }}>
                                                                            Configure normal physiological intervals and critical alert thresholds by gender and age bracket.
                                                                        </p>
                                                                    </div>
                                                                    <button
                                                                        type="button"
                                                                        className="lmd-btn-interval-blue"
                                                                        onClick={() => addReferenceRange(pIdx)}
                                                                    >
                                                                        <FiPlus size={13} /> Add Interval
                                                                    </button>
                                                                </div>

                                                                {(param.referenceRanges || []).length === 0 ? (
                                                                    <div className="subtext" style={{ padding: '6px 2px' }}>
                                                                        No reference intervals added. Click &ldquo;+ Add Interval&rdquo; to configure age/gender intervals.
                                                                    </div>
                                                                ) : (
                                                                    <div className="lmd-intervals-stack">
                                                                        {(param.referenceRanges || []).map((range, rIdx) => {
                                                                            const activeUnit = range.ageUnit || 'Years';
                                                                            const minVal = range.minAge ?? 0;
                                                                            const maxVal = range.maxAge ?? 120;

                                                                            return (
                                                                                <div key={range._id || rIdx} className="lmd-interval-box-v2">
                                                                                    <div className="lmd-interval-v2-top">
                                                                                        <div>
                                                                                            <span className="lmd-param-pill-blue">Interval #{rIdx + 1}</span>
                                                                                            <span className="lmd-interval-summary-txt">
                                                                                                {formatIntervalSummary(range)}
                                                                                            </span>
                                                                                        </div>
                                                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                                                                            <select
                                                                                                value=""
                                                                                                onChange={(e) => {
                                                                                                    if (e.target.value) applyAgeBracketPreset(pIdx, rIdx, e.target.value);
                                                                                                }}
                                                                                                style={{ height: '30px', padding: '0 8px', borderRadius: '7px', border: '1px solid #cbd5e1', fontSize: '11.5px', fontWeight: 600, color: '#334155', background: '#fff' }}
                                                                                            >
                                                                                                <option value="">Age Bracket Preset...</option>
                                                                                                {AGE_BRACKET_PRESETS.map(bp => (
                                                                                                    <option key={bp.id} value={bp.id}>{bp.label}</option>
                                                                                                ))}
                                                                                            </select>
                                                                                            <button
                                                                                                type="button"
                                                                                                className="lmd-btn-danger-ghost"
                                                                                                onClick={() => removeReferenceRange(pIdx, rIdx)}
                                                                                            >
                                                                                                <FiTrash2 size={12} /> Remove
                                                                                            </button>
                                                                                        </div>
                                                                                    </div>

                                                                                    <div className="lmd-step-subhead">
                                                                                        <span>1. PATIENT DEMOGRAPHICS &amp; AGE RANGE</span>
                                                                                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                                                                                            <span style={{ fontSize: '11px', color: '#64748b', textTransform: 'none' }}>Unit:</span>
                                                                                            <select
                                                                                                value={activeUnit}
                                                                                                onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'ageUnit', e.target.value)}
                                                                                                style={{ height: '26px', padding: '0 6px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '11.5px', fontWeight: 700, background: '#fff' }}
                                                                                            >
                                                                                                {AGE_UNITS.map(u => <option key={u} value={u}>{u}</option>)}
                                                                                            </select>
                                                                                        </div>
                                                                                    </div>

                                                                                    <div className="lmd-demo-grid-3">
                                                                                        <div className="lmd-form-group">
                                                                                            <label>Gender <span className="lmd-req">*</span></label>
                                                                                            <select
                                                                                                value={normalizeGenderVal(range.gender)}
                                                                                                onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'gender', e.target.value)}
                                                                                            >
                                                                                                <option value="Both">BOTH (Male &amp; Female)</option>
                                                                                                <option value="Male">MALE (Male Only)</option>
                                                                                                <option value="Female">FEMALE (Female Only)</option>
                                                                                            </select>
                                                                                        </div>

                                                                                        <div className="lmd-form-group">
                                                                                            <label>Age Min ({activeUnit}) <span className="lmd-req">*</span></label>
                                                                                            <div className="lmd-inline-split">
                                                                                                <select
                                                                                                    value={AGE_MIN_OPTIONS.some(o => o.value === Number(minVal)) ? Number(minVal) : 'CUSTOM'}
                                                                                                    onChange={(e) => {
                                                                                                        if (e.target.value !== 'CUSTOM') {
                                                                                                            updateReferenceRangeField(pIdx, rIdx, 'minAge', Number(e.target.value));
                                                                                                        }
                                                                                                    }}
                                                                                                >
                                                                                                    {AGE_MIN_OPTIONS.map(o => (
                                                                                                        <option key={o.value} value={o.value}>
                                                                                                            {o.value} {activeUnit} {o.value === 0 ? '(Birth / Newborn)' : ''}
                                                                                                        </option>
                                                                                                    ))}
                                                                                                    <option value="CUSTOM">Custom ({minVal})</option>
                                                                                                </select>
                                                                                                <input
                                                                                                    type="number"
                                                                                                    min="0"
                                                                                                    value={minVal}
                                                                                                    onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'minAge', e.target.value)}
                                                                                                    title="Exact minimum age"
                                                                                                />
                                                                                            </div>
                                                                                        </div>

                                                                                        <div className="lmd-form-group">
                                                                                            <label>Age Max ({activeUnit}) <span className="lmd-req">*</span></label>
                                                                                            <div className="lmd-inline-split">
                                                                                                <select
                                                                                                    value={AGE_MAX_OPTIONS.some(o => o.value === Number(maxVal)) ? Number(maxVal) : 'CUSTOM'}
                                                                                                    onChange={(e) => {
                                                                                                        if (e.target.value !== 'CUSTOM') {
                                                                                                            updateReferenceRangeField(pIdx, rIdx, 'maxAge', Number(e.target.value));
                                                                                                        }
                                                                                                    }}
                                                                                                >
                                                                                                    {AGE_MAX_OPTIONS.map(o => (
                                                                                                        <option key={o.value} value={o.value}>
                                                                                                            {o.value} {activeUnit} {o.value === 120 ? '(Lifespan / All Ages)' : ''}
                                                                                                        </option>
                                                                                                    ))}
                                                                                                    <option value="CUSTOM">Custom ({maxVal})</option>
                                                                                                </select>
                                                                                                <input
                                                                                                    type="number"
                                                                                                    min="0"
                                                                                                    value={maxVal}
                                                                                                    onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'maxAge', e.target.value)}
                                                                                                    title="Exact maximum age"
                                                                                                />
                                                                                            </div>
                                                                                        </div>
                                                                                    </div>

                                                                                    {/* Green Normal Reference Interval + Red Critical / Panic Limits */}
                                                                                    <div className="lmd-limits-dual-grid">
                                                                                        <div className="lmd-limit-card-normal">
                                                                                            <div className="lmd-limit-card-title">
                                                                                                <span>●</span> Normal Reference Interval
                                                                                            </div>
                                                                                            <div className="lmd-limit-inputs-2">
                                                                                                <div>
                                                                                                    <label>Low Normal</label>
                                                                                                    <input
                                                                                                        type="number"
                                                                                                        step="any"
                                                                                                        placeholder="e.g. 12.0"
                                                                                                        value={range.normalMin ?? ''}
                                                                                                        onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'normalMin', e.target.value)}
                                                                                                    />
                                                                                                </div>
                                                                                                <div>
                                                                                                    <label>High Normal</label>
                                                                                                    <input
                                                                                                        type="number"
                                                                                                        step="any"
                                                                                                        placeholder="e.g. 16.0"
                                                                                                        value={range.normalMax ?? ''}
                                                                                                        onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'normalMax', e.target.value)}
                                                                                                    />
                                                                                                </div>
                                                                                            </div>
                                                                                            <p className="lmd-limit-caption">
                                                                                                Values between Low &amp; High are marked Normal.
                                                                                            </p>
                                                                                        </div>

                                                                                        <div className="lmd-limit-card-panic">
                                                                                            <div className="lmd-limit-card-title">
                                                                                                <span>●</span> Critical / Panic Limits (Alerts)
                                                                                            </div>
                                                                                            <div className="lmd-limit-inputs-2">
                                                                                                <div>
                                                                                                    <label>Panic Low</label>
                                                                                                    <input
                                                                                                        type="number"
                                                                                                        step="any"
                                                                                                        placeholder="e.g. 7.0"
                                                                                                        value={range.criticalLow ?? ''}
                                                                                                        onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'criticalLow', e.target.value)}
                                                                                                    />
                                                                                                </div>
                                                                                                <div>
                                                                                                    <label>Panic High</label>
                                                                                                    <input
                                                                                                        type="number"
                                                                                                        step="any"
                                                                                                        placeholder="e.g. 20.0"
                                                                                                        value={range.criticalHigh ?? ''}
                                                                                                        onChange={(e) => updateReferenceRangeField(pIdx, rIdx, 'criticalHigh', e.target.value)}
                                                                                                    />
                                                                                                </div>
                                                                                            </div>
                                                                                            <p className="lmd-limit-caption">
                                                                                                Triggers immediate clinical alert if violated.
                                                                                            </p>
                                                                                        </div>
                                                                                    </div>
                                                                                </div>
                                                                            );
                                                                        })}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            </div>

                            <div className="lmd-modal-footer">
                                <button type="button" className="lmd-btn-cancel" onClick={() => setTestModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="lmd-btn-primary" disabled={savingTest}>
                                    {savingTest ? 'Saving…' : editingTest ? 'Update Catalogue Panel' : 'Save to Catalogue'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* =====================================================================
                MODAL 2: CREATE / EDIT HEALTH CHECKUP PACKAGE (Section 2)
               ===================================================================== */}
            {pkgModalOpen && (
                <div className="lmd-modal-overlay" onClick={() => setPkgModalOpen(false)}>
                    <div className="lmd-modal-card pkg" onClick={(e) => e.stopPropagation()}>
                        <div className="lmd-modal-hdr">
                            <div className="lmd-modal-title-wrap">
                                <span className="lmd-modal-hdr-icon">
                                    <FiBox />
                                </span>
                                <div>
                                    <h3>{editingPkg ? 'Edit Health Checkup Package' : 'Create Health Checkup Package'}</h3>
                                    <p className="lmd-modal-hdr-sub">Bundle diagnostic investigations with transparent patient package pricing</p>
                                </div>
                            </div>
                            <button type="button" className="lmd-close-btn" onClick={() => setPkgModalOpen(false)} aria-label="Close modal">
                                <FiX size={18} />
                            </button>
                        </div>

                        <form onSubmit={handleSavePkg} className="lmd-modal-form-shell">
                            <div className="lmd-modal-body">
                                {/* B. Package Information */}
                                <div className="lmd-form-grid-2">
                                    <div className="lmd-form-group">
                                        <label>Package Name <span className="lmd-req">*</span></label>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. Comprehensive Full Body Checkup"
                                            value={pkgForm.packageName}
                                            onChange={(e) => setPkgForm({ ...pkgForm, packageName: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Package Code <span className="lmd-req">*</span></label>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. PKG-FBC"
                                            value={pkgForm.packageCode}
                                            onChange={(e) => setPkgForm({ ...pkgForm, packageCode: e.target.value.toUpperCase() })}
                                        />
                                    </div>
                                </div>

                                <div className="lmd-form-group">
                                    <label>Description</label>
                                    <textarea
                                        rows="3"
                                        placeholder="Coverage summary (e.g. Includes Complete Blood Count, Liver Function, Renal Profile, Lipid Profile & Thyroid Panel)..."
                                        value={pkgForm.description}
                                        onChange={(e) => setPkgForm({ ...pkgForm, description: e.target.value })}
                                    />
                                </div>

                                {/* C. Select Tests Section */}
                                <div className="lmd-form-group">
                                    <div className="lmd-select-tests-header">
                                        <label style={{ margin: 0 }}>
                                            Select Tests to Include <span className="lmd-req">*</span>{' '}
                                            <span className="lmd-pill" style={{ marginLeft: '6px' }}>
                                                {pkgForm.tests.length} selected
                                            </span>
                                        </label>
                                        <input
                                            type="text"
                                            className="lmd-pkg-filter-input"
                                            placeholder="Filter tests by name or code..."
                                            value={pkgTestFilter}
                                            onChange={(e) => setPkgTestFilter(e.target.value)}
                                        />
                                    </div>

                                    <div className="lmd-tests-checklist">
                                        {filteredTestsForPkg.length === 0 ? (
                                            <div className="subtext" style={{ padding: '18px', textAlign: 'center' }}>
                                                No diagnostic tests match your filter.
                                            </div>
                                        ) : (
                                            filteredTestsForPkg.map(t => {
                                                const isSelected = pkgForm.tests.some(id => String(id) === String(t._id));
                                                const testPrice = Number(t.standardPrice || t.price || 0);
                                                return (
                                                    <label key={t._id} className={`lmd-chk-item ${isSelected ? 'selected' : ''}`}>
                                                        <input
                                                            type="checkbox"
                                                            checked={isSelected}
                                                            onChange={(e) => {
                                                                const updated = e.target.checked
                                                                    ? [...pkgForm.tests, t._id]
                                                                    : pkgForm.tests.filter(id => String(id) !== String(t._id));
                                                                setPkgForm({ ...pkgForm, tests: updated });
                                                            }}
                                                        />
                                                        <span className="lmd-chk-info">
                                                            <span className="chk-title">{t.testName || t.name}</span>
                                                            <span className="chk-meta">
                                                                {t.testCode || t.code} • {t.department || 'General Pathology'}
                                                            </span>
                                                        </span>
                                                        <span className="chk-price">₹{testPrice.toLocaleString('en-IN')}</span>
                                                    </label>
                                                );
                                            })
                                        )}
                                    </div>
                                </div>

                                {/* D. Pricing Summary */}
                                <div className="lmd-pricing-summary-card">
                                    <p className="lmd-psc-title">Package Pricing Summary</p>

                                    <div className="lmd-psc-row">
                                        <span>Individual Tests Total</span>
                                        <strong>₹{selectedTestsTotal.toLocaleString('en-IN')}</strong>
                                    </div>

                                    <div className="lmd-psc-row">
                                        <span>Discounted Package Price <span className="lmd-req">*</span></span>
                                        <div className="lmd-psc-input-box">
                                            <span>₹</span>
                                            <input
                                                type="number"
                                                min="0"
                                                required
                                                value={pkgForm.discountedPrice}
                                                onChange={(e) => setPkgForm({ ...pkgForm, discountedPrice: Number(e.target.value) })}
                                            />
                                        </div>
                                    </div>

                                    <div className="lmd-psc-row highlight">
                                        <span>Patient Savings</span>
                                        <strong>
                                            ₹{Math.max(0, selectedTestsTotal - (Number(pkgForm.discountedPrice) || 0)).toLocaleString('en-IN')}
                                        </strong>
                                    </div>
                                </div>
                            </div>

                            {/* E. Footer Actions */}
                            <div className="lmd-modal-footer">
                                <button type="button" className="lmd-btn-cancel" onClick={() => setPkgModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="lmd-btn-primary" disabled={savingPkg || pkgForm.tests.length === 0}>
                                    {savingPkg ? 'Saving…' : editingPkg ? 'Update Package' : 'Create Package'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* =====================================================================
                MODAL 3A: ADD / EDIT SPECIMEN TYPE
               ===================================================================== */}
            {specimenModalOpen && (
                <div className="lmd-modal-overlay" onClick={() => setSpecimenModalOpen(false)}>
                    <div className="lmd-modal-card compact" onClick={(e) => e.stopPropagation()}>
                        <div className="lmd-modal-hdr">
                            <div className="lmd-modal-title-wrap">
                                <span className="lmd-modal-hdr-icon">
                                    <FiDroplet />
                                </span>
                                <div>
                                    <h3>{editingSpecimenIdx !== null ? 'Edit Specimen Type' : 'Add Specimen Type'}</h3>
                                    <p className="lmd-modal-hdr-sub">Define standardized clinical specimen classification</p>
                                </div>
                            </div>
                            <button type="button" className="lmd-close-btn" onClick={() => setSpecimenModalOpen(false)} aria-label="Close modal">
                                <FiX size={18} />
                            </button>
                        </div>

                        <form onSubmit={handleSaveSpecimen} className="lmd-modal-form-shell">
                            <div className="lmd-modal-body">
                                <div className="lmd-form-grid-2">
                                    <div className="lmd-form-group">
                                        <label>Specimen Code <span className="lmd-req">*</span></label>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. WB, SRM, CSF"
                                            value={specimenForm.specimenCode}
                                            onChange={(e) => setSpecimenForm({ ...specimenForm, specimenCode: e.target.value.toUpperCase() })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Specimen Name <span className="lmd-req">*</span></label>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. Whole Blood"
                                            value={specimenForm.specimenName}
                                            onChange={(e) => setSpecimenForm({ ...specimenForm, specimenName: e.target.value })}
                                        />
                                    </div>
                                </div>
                                <div className="lmd-form-group">
                                    <label>Description</label>
                                    <textarea
                                        rows="3"
                                        placeholder="Clinical collection, handling, or storage guideline..."
                                        value={specimenForm.description}
                                        onChange={(e) => setSpecimenForm({ ...specimenForm, description: e.target.value })}
                                    />
                                </div>
                            </div>

                            <div className="lmd-modal-footer">
                                <button type="button" className="lmd-btn-cancel" onClick={() => setSpecimenModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="lmd-btn-primary">
                                    {editingSpecimenIdx !== null ? 'Update Specimen' : 'Save Specimen'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* =====================================================================
                MODAL 3B: ADD / EDIT CONTAINER / TUBE STANDARD
               ===================================================================== */}
            {containerModalOpen && (
                <div className="lmd-modal-overlay" onClick={() => setContainerModalOpen(false)}>
                    <div className="lmd-modal-card compact" onClick={(e) => e.stopPropagation()}>
                        <div className="lmd-modal-hdr">
                            <div className="lmd-modal-title-wrap">
                                <span className="lmd-modal-hdr-icon">
                                    <FiSliders />
                                </span>
                                <div>
                                    <h3>{editingContainerIdx !== null ? 'Edit Container / Tube Standard' : 'Add Container / Tube Standard'}</h3>
                                    <p className="lmd-modal-hdr-sub">Configure collection vacutainer cap color, additive &amp; draw volume</p>
                                </div>
                            </div>
                            <button type="button" className="lmd-close-btn" onClick={() => setContainerModalOpen(false)} aria-label="Close modal">
                                <FiX size={18} />
                            </button>
                        </div>

                        <form onSubmit={handleSaveContainer} className="lmd-modal-form-shell">
                            <div className="lmd-modal-body">
                                <div className="lmd-form-grid-2">
                                    <div className="lmd-form-group">
                                        <label>Container Code <span className="lmd-req">*</span></label>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. EDTA, PLAIN, CITRATE"
                                            value={containerForm.containerCode}
                                            onChange={(e) => setContainerForm({ ...containerForm, containerCode: e.target.value.toUpperCase() })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Minimum Volume</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. 2 ml, 3 ml"
                                            value={containerForm.minimumVolume}
                                            onChange={(e) => setContainerForm({ ...containerForm, minimumVolume: e.target.value })}
                                        />
                                    </div>
                                </div>

                                <div className="lmd-form-group">
                                    <label>Container Name <span className="lmd-req">*</span></label>
                                    <input
                                        type="text"
                                        required
                                        placeholder="e.g. EDTA Tube (Lavender Top)"
                                        value={containerForm.containerName}
                                        onChange={(e) => setContainerForm({ ...containerForm, containerName: e.target.value })}
                                    />
                                </div>

                                <div className="lmd-form-grid-2">
                                    <div className="lmd-form-group">
                                        <label>Tube Cap Color</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. Lavender, Red, Light Blue, Grey"
                                            value={containerForm.tubeColor}
                                            onChange={(e) => setContainerForm({ ...containerForm, tubeColor: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Additive</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. K2 EDTA, Clot Activator"
                                            value={containerForm.additive}
                                            onChange={(e) => setContainerForm({ ...containerForm, additive: e.target.value })}
                                        />
                                    </div>
                                </div>
                            </div>

                            <div className="lmd-modal-footer">
                                <button type="button" className="lmd-btn-cancel" onClick={() => setContainerModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="lmd-btn-primary">
                                    {editingContainerIdx !== null ? 'Update Container' : 'Save Container'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* =====================================================================
                MODAL 4: ADD / EDIT REFERRING DOCTOR
               ===================================================================== */}
            {doctorModalOpen && (
                <div className="lmd-modal-overlay" onClick={() => setDoctorModalOpen(false)}>
                    <div className="lmd-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="lmd-modal-hdr">
                            <div className="lmd-modal-title-wrap">
                                <span className="lmd-modal-hdr-icon">
                                    <FiUserCheck />
                                </span>
                                <div>
                                    <h3>{editingDoctor ? 'Edit Referring Doctor' : 'Register New Referring Doctor'}</h3>
                                    <p className="lmd-modal-hdr-sub">External &amp; internal clinical referral directory</p>
                                </div>
                            </div>
                            <button type="button" className="lmd-close-btn" onClick={() => setDoctorModalOpen(false)} aria-label="Close modal">
                                <FiX size={18} />
                            </button>
                        </div>

                        <form onSubmit={handleSaveDoctor} className="lmd-modal-form-shell">
                            <div className="lmd-modal-body">
                                <div className="lmd-form-grid-2">
                                    <div className="lmd-form-group">
                                        <label>Doctor Name <span className="lmd-req">*</span></label>
                                        <input
                                            type="text"
                                            required
                                            placeholder="e.g. Dr. A. K. Sharma"
                                            value={doctorForm.doctorName}
                                            onChange={(e) => setDoctorForm({ ...doctorForm, doctorName: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Registration Number</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. MCI-2018-98745"
                                            value={doctorForm.registrationNumber}
                                            onChange={(e) => setDoctorForm({ ...doctorForm, registrationNumber: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Qualification</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. MBBS, MD (Medicine)"
                                            value={doctorForm.qualification}
                                            onChange={(e) => setDoctorForm({ ...doctorForm, qualification: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Specialization</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. Cardiology, Endocrinology"
                                            value={doctorForm.specialization}
                                            onChange={(e) => setDoctorForm({ ...doctorForm, specialization: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Clinic / Hospital Name</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. City Care Polyclinic"
                                            value={doctorForm.clinicHospitalName}
                                            onChange={(e) => setDoctorForm({ ...doctorForm, clinicHospitalName: e.target.value })}
                                        />
                                    </div>
                                    <div className="lmd-form-group">
                                        <label>Contact Number</label>
                                        <input
                                            type="text"
                                            placeholder="e.g. 9876543210"
                                            value={doctorForm.contactNumber}
                                            onChange={(e) => setDoctorForm({ ...doctorForm, contactNumber: e.target.value })}
                                        />
                                    </div>
                                </div>
                            </div>

                            <div className="lmd-modal-footer">
                                <button type="button" className="lmd-btn-cancel" onClick={() => setDoctorModalOpen(false)}>
                                    Cancel
                                </button>
                                <button type="submit" className="lmd-btn-primary" disabled={savingDoctor}>
                                    {savingDoctor ? 'Saving…' : 'Save Doctor'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* =====================================================================
                MODAL 5: CSV IMPORT MODAL
               ===================================================================== */}
            {csvImportModal && (
                <div className="lmd-modal-overlay" onClick={() => setCsvImportModal(false)}>
                    <div className="lmd-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="lmd-modal-hdr">
                            <div className="lmd-modal-title-wrap">
                                <span className="lmd-modal-hdr-icon">
                                    <FiUpload />
                                </span>
                                <div>
                                    <h3>Import Test Catalog from CSV</h3>
                                    <p className="lmd-modal-hdr-sub">Bulk create or update diagnostic tests from comma-separated records</p>
                                </div>
                            </div>
                            <button type="button" className="lmd-close-btn" onClick={() => setCsvImportModal(false)} aria-label="Close modal">
                                <FiX size={18} />
                            </button>
                        </div>

                        <div className="lmd-modal-form-shell">
                            <div className="lmd-modal-body">
                                <p className="subtext" style={{ margin: 0 }}>
                                    Paste standard CSV content below. Required column: <code>TestName</code> or <code>Name</code>.
                                    Optional columns: <code>TestCode</code>, <code>Department</code>, <code>Category</code>, <code>StandardPrice</code>.
                                </p>
                                <textarea
                                    rows="8"
                                    className="lmd-csv-textarea"
                                    placeholder={`TestCode,TestName,Department,StandardPrice\nCBC,Complete Blood Count,Hematology,350\nLFT,Liver Function Test,Biochemistry,650`}
                                    value={csvText}
                                    onChange={(e) => setCsvText(e.target.value)}
                                />
                            </div>

                            <div className="lmd-modal-footer">
                                <button type="button" className="lmd-btn-cancel" onClick={() => setCsvImportModal(false)}>
                                    Cancel
                                </button>
                                <button type="button" className="lmd-btn-primary" onClick={handleImportCsv} disabled={importingCsv || !csvText.trim()}>
                                    {importingCsv ? 'Processing Import…' : 'Import CSV Records'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </LabLayout>
    );
};

export default LabMasterCatalogPage;
