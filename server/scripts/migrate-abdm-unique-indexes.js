'use strict';
/**
 * migrate-abdm-unique-indexes.js
 *
 * Non-destructive audit & safe migration script for tenant-scoped 1:1 ABHA unique partial indexes.
 *
 * Safety & Scope Guarantees:
 *  1. Defaults strictly to DRY-RUN (read-only audit, prints ZERO PII/ABHA values).
 *  2. Audits BOTH master DB (`users`, `clinicpatients`) AND active per-tenant DBs (`hms_hospital_*`
 *     where collections actually exist, accounting for `tenantDb.js` `autoIndex: false`).
 *  3. Detects arbitrary conflicting same-key index names, legacy compound `{ sparse: true }` indexes,
 *     and dangerous global single-field unique ABHA indexes lacking tenant scope.
 *  4. Counts empty-string ABHA fields (`""`) on BOTH `users` and `clinicpatients`.
 *  5. Under `--apply` AND ONLY when 0 duplicates exist across all audited targets:
 *     - Drops ONLY conflicting ABHA indexes by name (never drops collections, DBs, or unrelated indexes).
 *     - Creates compliant compound unique `partialFilterExpression` indexes (`background: true`).
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const connectDB = require('../src/db/db');

const TARGET_USER_INDEXES = [
    {
        name: 'unique_hospital_abdm_abhaNumber',
        fieldPath: 'abdm.abhaNumber',
        tenantField: 'hospitalId',
        legacyNames: ['hospitalId_1_abdm.abhaNumber_1'],
        spec: { hospitalId: 1, 'abdm.abhaNumber': 1 },
        options: {
            name: 'unique_hospital_abdm_abhaNumber',
            unique: true,
            partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
            background: true,
        },
    },
    {
        name: 'unique_hospital_abdm_abhaAddress',
        fieldPath: 'abdm.abhaAddress',
        tenantField: 'hospitalId',
        legacyNames: ['hospitalId_1_abdm.abhaAddress_1'],
        spec: { hospitalId: 1, 'abdm.abhaAddress': 1 },
        options: {
            name: 'unique_hospital_abdm_abhaAddress',
            unique: true,
            partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
            background: true,
        },
    },
];

const TARGET_CLINIC_PATIENT_INDEXES = [
    {
        name: 'unique_clinic_abdm_abhaNumber',
        fieldPath: 'abdm.abhaNumber',
        tenantField: 'clinicId',
        legacyNames: ['clinicId_1_abdm.abhaNumber_1'],
        spec: { clinicId: 1, 'abdm.abhaNumber': 1 },
        options: {
            name: 'unique_clinic_abdm_abhaNumber',
            unique: true,
            partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
            background: true,
        },
    },
    {
        name: 'unique_clinic_abdm_abhaAddress',
        fieldPath: 'abdm.abhaAddress',
        tenantField: 'clinicId',
        legacyNames: ['clinicId_1_abdm.abhaAddress_1'],
        spec: { clinicId: 1, 'abdm.abhaAddress': 1 },
        options: {
            name: 'unique_clinic_abdm_abhaAddress',
            unique: true,
            partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
            background: true,
        },
    },
];

function serializeKey(keyObj) {
    if (!keyObj || typeof keyObj !== 'object') return '';
    return Object.entries(keyObj)
        .map(([k, v]) => `${k}:${v}`)
        .join('|');
}

function stableJson(obj) {
    if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
    if (Array.isArray(obj)) return `[${obj.map(stableJson).join(',')}]`;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

function isCompliantPartialUniqueIndex(idx, target) {
    if (!idx || !target) return false;
    if (serializeKey(idx.key) !== serializeKey(target.spec)) return false;
    if (!idx.unique || idx.sparse) return false;
    return stableJson(idx.partialFilterExpression || null) === stableJson(target.options.partialFilterExpression);
}

function isSingleFieldAbdmIndex(idx) {
    const k = serializeKey(idx && idx.key);
    return k === 'abdm.abhaNumber:1' || k === 'abdm.abhaAddress:1';
}

function analyzeCollectionIndexes(existingIndexes = [], targetSpecs = []) {
    const compliant = [];
    const conflicting = [];
    const missingTargets = [];
    const singleFieldUniqueGlobal = [];

    for (const idx of existingIndexes) {
        if (isSingleFieldAbdmIndex(idx) && idx.unique) {
            singleFieldUniqueGlobal.push({ name: idx.name, key: idx.key, unique: true, reason: 'Global non-tenant unique ABHA index breaks multi-tenant isolation' });
            conflicting.push({ name: idx.name, key: idx.key, reason: 'Global non-tenant unique ABHA index' });
        }
    }

    for (const target of targetSpecs) {
        const sameKeyIndexes = existingIndexes.filter((i) => serializeKey(i.key) === serializeKey(target.spec));
        const compliantIdx = sameKeyIndexes.find((i) => isCompliantPartialUniqueIndex(i, target));
        if (compliantIdx) {
            compliant.push({ targetName: target.name, actualName: compliantIdx.name });
        } else {
            missingTargets.push(target);
        }

        for (const idx of sameKeyIndexes) {
            if (!compliantIdx || idx.name !== compliantIdx.name) {
                conflicting.push({
                    name: idx.name,
                    key: idx.key,
                    unique: Boolean(idx.unique),
                    sparse: Boolean(idx.sparse),
                    partial: Boolean(idx.partialFilterExpression),
                    reason: !idx.unique
                        ? 'Non-unique same-key index'
                        : (idx.sparse ? 'Sparse same-key index without compliant partialFilterExpression' : 'Mismatched index options / duplicate same-key index'),
                });
            }
        }
    }

    return {
        compliant,
        conflicting,
        missingTargets,
        singleFieldUniqueGlobal,
        existingSummary: existingIndexes.map((i) => ({
            name: i.name,
            key: i.key,
            unique: Boolean(i.unique),
            sparse: Boolean(i.sparse),
            partial: Boolean(i.partialFilterExpression),
        })),
    };
}

async function scanCollectionDuplicates(collection, tenantField, fieldPath) {
    return collection.aggregate([
        { $match: { [fieldPath]: { $type: 'string', $gt: '' } } },
        {
            $group: {
                _id: { tenantId: `$${tenantField}`, value: `$${fieldPath}` },
                count: { $sum: 1 },
                docIds: { $push: '$_id' },
            },
        },
        { $match: { count: { $gt: 1 } } },
        {
            $project: {
                _id: 0,
                tenantId: '$_id.tenantId',
                count: 1,
                docIds: 1, // No ABHA number/address printed in report (ZERO PII)
            },
        },
    ]).toArray();
}

async function auditSingleTarget({ label, collection, tenantField, targets, apply, actionsTaken }) {
    const [indexes, dupNum, dupAddr, emptyNum, emptyAddr] = await Promise.all([
        collection.indexes().catch(() => []),
        scanCollectionDuplicates(collection, tenantField, 'abdm.abhaNumber'),
        scanCollectionDuplicates(collection, tenantField, 'abdm.abhaAddress'),
        collection.countDocuments({ 'abdm.abhaNumber': '' }),
        collection.countDocuments({ 'abdm.abhaAddress': '' }),
    ]);

    const analysis = analyzeCollectionIndexes(indexes, targets);
    const totalDuplicates = dupNum.length + dupAddr.length;

    return {
        target: label,
        tenantField,
        duplicateGroups: totalDuplicates,
        duplicatesByField: {
            abhaNumberGroups: dupNum.length,
            abhaAddressGroups: dupAddr.length,
            detailsNoPii: { dupNum, dupAddr },
        },
        emptyStringCounts: {
            abhaNumber: emptyNum,
            abhaAddress: emptyAddr,
        },
        existingIndexes: analysis.existingSummary,
        compliantIndexes: analysis.compliant,
        conflictingIndexes: analysis.conflicting,
        missingTargetIndexes: analysis.missingTargets.map((t) => t.name),
        singleFieldUniqueGlobal: analysis.singleFieldUniqueGlobal,
        _internal: { collection, analysis, targets },
    };
}

async function applyTargetMigration(auditedTarget, actionsTaken) {
    const { collection, analysis, targets } = auditedTarget._internal;

    for (const conflict of analysis.conflicting) {
        if (conflict && conflict.name) {
            await collection.dropIndex(conflict.name);
            actionsTaken.push(`Dropped conflicting index ${conflict.name} on ${auditedTarget.target}`);
        }
    }

    for (const missingTarget of analysis.missingTargets) {
        const specMatch = targets.find((t) => t.name === missingTarget.name);
        if (specMatch) {
            await collection.createIndex(specMatch.spec, specMatch.options);
            actionsTaken.push(`Created unique partial index ${specMatch.name} on ${auditedTarget.target}`);
        }
    }
}

async function discoverTenantDbTargets(dbAdapter) {
    if (dbAdapter && typeof dbAdapter.listTenantCollections === 'function') {
        return dbAdapter.listTenantCollections();
    }

    const masterDb = mongoose.connection.db;
    if (!masterDb) return [];

    const candidateDbNames = new Set();
    try {
        const hospitalsCol = mongoose.connection.collection('hospitals');
        const hospitals = await hospitalsCol.find({}).project({ _id: 1 }).toArray();
        for (const h of hospitals) {
            if (h && h._id) {
                candidateDbNames.add(`hms_hospital_${String(h._id).replace(/[^a-zA-Z0-9_-]/g, '_')}`);
            }
        }
    } catch (_) {
        // Master hospitals collection may not exist in empty/mocked DBs
    }

    try {
        const adminDb = masterDb.admin();
        const res = await adminDb.listDatabases();
        for (const d of (res && res.databases) || []) {
            if (d && typeof d.name === 'string' && d.name.startsWith('hms_hospital_')) {
                candidateDbNames.add(d.name);
            }
        }
    } catch (_) {
        // Atlas restricted clusters may disallow listDatabases; hospital doc discovery handles active tenants cleanly
    }

    const targets = [];
    for (const dbName of candidateDbNames) {
        try {
            const tenantConn = mongoose.connection.useDb(dbName, { useCache: true });
            const existingCols = await tenantConn.db.listCollections({ name: { $in: ['users', 'clinicpatients'] } }).toArray();
            const colNames = new Set(existingCols.map((c) => c.name));
            if (colNames.has('users')) {
                targets.push({
                    label: `${dbName}.users`,
                    collection: tenantConn.db.collection('users'),
                    tenantField: 'hospitalId',
                    targets: TARGET_USER_INDEXES,
                });
            }
            if (colNames.has('clinicpatients')) {
                targets.push({
                    label: `${dbName}.clinicpatients`,
                    collection: tenantConn.db.collection('clinicpatients'),
                    tenantField: 'clinicId',
                    targets: TARGET_CLINIC_PATIENT_INDEXES,
                });
            }
        } catch (_) {
            // Skip unreadable tenant DB cleanly without failing overall read-only audit
        }
    }
    return targets;
}

async function runAuditAndMigration({ apply = false, includeTenants = true, dbAdapter = null } = {}) {
    const getCol = (name) => (dbAdapter && typeof dbAdapter.getMasterCollection === 'function'
        ? dbAdapter.getMasterCollection(name)
        : mongoose.connection.collection(name));

    const masterUsersCol = getCol('users');
    const masterClinicsCol = getCol('clinicpatients');
    if (!masterUsersCol || !masterClinicsCol) {
        throw new Error('Database connection unavailable: unable to resolve master users/clinicpatients collections.');
    }

    const targetsToAudit = [
        { label: 'master.users', collection: masterUsersCol, tenantField: 'hospitalId', targets: TARGET_USER_INDEXES },
        { label: 'master.clinicpatients', collection: masterClinicsCol, tenantField: 'clinicId', targets: TARGET_CLINIC_PATIENT_INDEXES },
    ];

    if (includeTenants) {
        const tenantTargets = await discoverTenantDbTargets(dbAdapter);
        targetsToAudit.push(...tenantTargets);
    }

    const actionsTaken = [];
    const audited = [];
    for (const t of targetsToAudit) {
        audited.push(await auditSingleTarget({ ...t, apply, actionsTaken }));
    }

    const masterUsers = audited.find((a) => a.target === 'master.users');
    const masterClinics = audited.find((a) => a.target === 'master.clinicpatients');
    const totalDuplicates = audited.reduce((sum, a) => sum + a.duplicateGroups, 0);
    const totalConflicts = audited.reduce((sum, a) => sum + a.conflictingIndexes.length, 0);

    if (apply) {
        if (totalDuplicates > 0) {
            throw new Error(`Refusing to apply unique ABDM indexes: ${totalDuplicates} duplicate conflict group(s) detected.`);
        }
        for (const a of audited) {
            await applyTargetMigration(a, actionsTaken);
        }
    }

    const cleanTargets = audited.map(({ _internal, ...rest }) => rest);

    // Inspect ABDM supporting collections (no PII read, readiness diagnostic only)
    const supportingCollections = [];
    for (const colName of ['abdmtxns', 'abdmotpquotas', 'abdmconsentagreements']) {
        try {
            const col = getCol(colName);
            const idxs = col ? await col.indexes().catch(() => []) : [];
            supportingCollections.push({
                collection: colName,
                indexCount: idxs.length,
                indexes: idxs.map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique), expireAfterSeconds: i.expireAfterSeconds })),
            });
        } catch (_) {
            supportingCollections.push({ collection: colName, indexCount: 0, indexes: [] });
        }
    }

    return {
        mode: apply ? 'APPLY' : 'DRY_RUN',
        // Backward-compatible summary fields consumed by existing monitoring/tests
        userExistingIndexes: masterUsers ? masterUsers.existingIndexes : [],
        clinicExistingIndexes: masterClinics ? masterClinics.existingIndexes : [],
        userEmptyStringAbhaNumbers: masterUsers ? masterUsers.emptyStringCounts.abhaNumber : 0,
        userEmptyStringAbhaAddresses: masterUsers ? masterUsers.emptyStringCounts.abhaAddress : 0,
        clinicEmptyStringAbhaNumbers: masterClinics ? masterClinics.emptyStringCounts.abhaNumber : 0,
        clinicEmptyStringAbhaAddresses: masterClinics ? masterClinics.emptyStringCounts.abhaAddress : 0,
        duplicates: {
            usersAbhaNumberGroups: masterUsers ? masterUsers.duplicatesByField.abhaNumberGroups : 0,
            usersAbhaAddressGroups: masterUsers ? masterUsers.duplicatesByField.abhaAddressGroups : 0,
            clinicAbhaNumberGroups: masterClinics ? masterClinics.duplicatesByField.abhaNumberGroups : 0,
            clinicAbhaAddressGroups: masterClinics ? masterClinics.duplicatesByField.abhaAddressGroups : 0,
            totalDuplicateGroupsAllScopes: totalDuplicates,
            detailsNoPii: {
                userDupNumbers: masterUsers ? masterUsers.duplicatesByField.detailsNoPii.dupNum : [],
                userDupAddresses: masterUsers ? masterUsers.duplicatesByField.detailsNoPii.dupAddr : [],
                clinicDupNumbers: masterClinics ? masterClinics.duplicatesByField.detailsNoPii.dupNum : [],
                clinicDupAddresses: masterClinics ? masterClinics.duplicatesByField.detailsNoPii.dupAddr : [],
            },
        },
        tenantDatabasesAudited: cleanTargets.filter((t) => !t.target.startsWith('master.')).length,
        totalConflictingIndexes: totalConflicts,
        targets: cleanTargets,
        supportingCollections,
        safeToApplyUniqueIndexes: totalDuplicates === 0,
        actionsTaken,
    };
}

if (require.main === module) {
    const apply = process.argv.includes('--apply');
    (async () => {
        await connectDB();
        if (mongoose.connection.readyState !== 1) {
            throw new Error('MongoDB connection is not active (database unavailable or IP restricted).');
        }
        const report = await runAuditAndMigration({ apply });
        console.log(JSON.stringify(report, null, 2));
        await mongoose.disconnect();
    })().catch(async (err) => {
        console.error('[ABDM Index Migration Error]:', err.message);
        try { await mongoose.disconnect(); } catch (_) {}
        process.exit(1);
    });
}

module.exports = {
    runAuditAndMigration,
    scanCollectionDuplicates,
    analyzeCollectionIndexes,
    isCompliantPartialUniqueIndex,
    TARGET_USER_INDEXES,
    TARGET_CLINIC_PATIENT_INDEXES,
};
