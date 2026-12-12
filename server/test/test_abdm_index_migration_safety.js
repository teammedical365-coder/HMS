'use strict';
/**
 * Isolated offline regression suite for ABDM MongoDB ABHA Index Migration Safety.
 *
 * Covers:
 *   1. MongoDB 8.0-compatible tenant discovery (no `$in` in `listCollections()`)
 *   2. Demo Hospital (`hms_hospital_660000000000000000000001`) tenant discovery
 *   3. Missing tenant partial unique indexes planned & applied safely
 *   4. Duplicate ABHA number / address detection across master & tenant scopes
 *   5. Conflicting legacy non-unique, sparse, and global-unique index detection
 *   6. Incomplete tenant discovery or failed collection inspection aborts `--apply`
 *   7. Pacific Hospital (`6aaa0637ca3e7fc08c0d1f57` / `IN0810041464`) remains untouched
 *   8. Existing compliant partial unique indexes (including custom names) are preserved
 */
process.env.NODE_ENV = 'test';
process.env.ABDM_BLOCK_OUTBOUND = 'true';

const assert = require('assert');
const {
    runAuditAndMigration,
    discoverTenantDbTargets,
    TARGET_USER_INDEXES,
    TARGET_CLINIC_PATIENT_INDEXES,
} = require('../scripts/migrate-abdm-unique-indexes');

let passed = 0;
let failed = 0;

async function runTest(id, name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS [${id}] ${name}`);
    } catch (err) {
        failed += 1;
        console.error(`  FAIL [${id}] ${name}:`, err && err.stack ? err.stack : err);
    }
}

function makeFakeCollection(label, {
    initialIndexes = [],
    dupNumGroups = [],
    dupAddrGroups = [],
    emptyNumCount = 0,
    emptyAddrCount = 0,
    throwOnIndexes = null,
    writesLog = [],
} = {}) {
    const indexes = initialIndexes.map((idx) => ({ ...idx }));
    return {
        _indexes: indexes,
        indexes: async () => {
            if (throwOnIndexes) throw throwOnIndexes;
            return indexes.map((idx) => ({ ...idx }));
        },
        countDocuments: async (query = {}) => {
            if (Object.prototype.hasOwnProperty.call(query, 'abdm.abhaNumber')) return emptyNumCount;
            if (Object.prototype.hasOwnProperty.call(query, 'abdm.abhaAddress')) return emptyAddrCount;
            return 0;
        },
        aggregate: (pipeline = []) => {
            const match = pipeline[0] && pipeline[0].$match ? pipeline[0].$match : {};
            const isNum = Object.prototype.hasOwnProperty.call(match, 'abdm.abhaNumber');
            return {
                toArray: async () => (isNum ? dupNumGroups : dupAddrGroups),
            };
        },
        dropIndex: async (name) => {
            writesLog.push({ target: label, op: 'dropIndex', name });
            const idx = indexes.findIndex((i) => i.name === name);
            if (idx >= 0) indexes.splice(idx, 1);
        },
        createIndex: async (key, options = {}) => {
            writesLog.push({ target: label, op: 'createIndex', name: options.name, key, options });
            indexes.push({
                name: options.name,
                key,
                unique: Boolean(options.unique),
                sparse: Boolean(options.sparse),
                partialFilterExpression: options.partialFilterExpression || undefined,
            });
        },
        updateOne: async () => {
            writesLog.push({ target: label, op: 'UNEXPECTED_WRITE_updateOne' });
            throw new Error(`Unexpected updateOne on ${label}`);
        },
        deleteMany: async () => {
            writesLog.push({ target: label, op: 'UNEXPECTED_WRITE_deleteMany' });
            throw new Error(`Unexpected deleteMany on ${label}`);
        },
    };
}

function buildCompliantUserIndexes(customNames = {}) {
    return [
        {
            name: customNames.num || TARGET_USER_INDEXES[0].name,
            key: { hospitalId: 1, 'abdm.abhaNumber': 1 },
            unique: true,
            sparse: false,
            partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
        },
        {
            name: customNames.addr || TARGET_USER_INDEXES[1].name,
            key: { hospitalId: 1, 'abdm.abhaAddress': 1 },
            unique: true,
            sparse: false,
            partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
        },
    ];
}

function buildCompliantClinicIndexes() {
    return [
        {
            name: 'clinicId_1_abdm.abhaNumber_1',
            key: { clinicId: 1, 'abdm.abhaNumber': 1 },
            unique: true,
            sparse: false,
            partialFilterExpression: { 'abdm.abhaNumber': { $type: 'string', $gt: '' } },
        },
        {
            name: 'clinicId_1_abdm.abhaAddress_1',
            key: { clinicId: 1, 'abdm.abhaAddress': 1 },
            unique: true,
            sparse: false,
            partialFilterExpression: { 'abdm.abhaAddress': { $type: 'string', $gt: '' } },
        },
    ];
}

function makeMongo8TenantDbHandle(collectionsByName) {
    return {
        db: {
            // Enforces MongoDB 8.0 strictness: throws if legacy `$in` filter is ever passed
            listCollections: (filter) => {
                if (filter && filter.name && typeof filter.name === 'object' && !(filter.name instanceof RegExp)) {
                    throw new Error("can't get regex from filter doc not a regex");
                }
                return {
                    toArray: async () => Object.keys(collectionsByName).map((name) => ({ name })),
                };
            },
            collection: (name) => collectionsByName[name] || null,
        },
    };
}

function buildSilentLogger() {
    const errors = [];
    return {
        errors,
        error: (...args) => errors.push(args.join(' ')),
        log: () => {},
        warn: () => {},
    };
}

(async () => {
    console.log('\n================================================================');
    console.log('  MEDICAL365 HMS — ABDM INDEX MIGRATION SAFETY REGRESSION SUITE');
    console.log('================================================================\n');

    await runTest('IDX-01', 'MongoDB 8.0-compatible listCollections() discovers tenant DBs without $in filter', async () => {
        const demoUsersCol = makeFakeCollection('hms_hospital_660000000000000000000001.users', {
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }],
        });
        const pacificAdmissionsCol = makeFakeCollection('hms_hospital_6aaa0637ca3e7fc08c0d1f57.admissions');

        const tenantDbs = {
            hms_hospital_660000000000000000000001: makeMongo8TenantDbHandle({ users: demoUsersCol, beds: makeFakeCollection('beds') }),
            hms_hospital_6aaa0637ca3e7fc08c0d1f57: makeMongo8TenantDbHandle({ admissions: pacificAdmissionsCol }),
        };

        const dbAdapter = {
            masterDb: {
                databaseName: 'test',
                admin: () => ({
                    listDatabases: async () => ({
                        databases: [
                            { name: 'test' },
                            { name: 'hms_hospital_660000000000000000000001' },
                            { name: 'hms_hospital_6aaa0637ca3e7fc08c0d1f57' },
                        ],
                    }),
                }),
            },
            getMasterCollection: (name) => (name === 'hospitals'
                ? { find: () => ({ project: () => ({ toArray: async () => [{ _id: '660000000000000000000001' }, { _id: '6aaa0637ca3e7fc08c0d1f57' }] }) }) }
                : makeFakeCollection(name)),
            useDb: (name) => tenantDbs[name] || makeMongo8TenantDbHandle({}),
        };

        const logger = buildSilentLogger();
        const { targets, discovery } = await discoverTenantDbTargets(dbAdapter, { logger });
        assert.strictEqual(discovery.complete, true);
        assert.strictEqual(discovery.errors.length, 0);
        assert.strictEqual(discovery.inspectedTenantDbCount, 2);
        assert.strictEqual(discovery.materializedTenantDbCount, 2);
        assert.strictEqual(targets.length, 1);
        assert.strictEqual(targets[0].label, 'hms_hospital_660000000000000000000001.users');
    });

    await runTest('IDX-02 & IDX-03', 'Demo Hospital missing ABHA partial unique indexes are audited in DRY_RUN and created cleanly on APPLY without dropping non-unique helpers', async () => {
        const writesLog = [];
        const masterUsers = makeFakeCollection('master.users', {
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }, ...buildCompliantUserIndexes()],
            writesLog,
        });
        const masterClinics = makeFakeCollection('master.clinicpatients', {
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }, ...buildCompliantClinicIndexes()],
            writesLog,
        });
        const demoUsers = makeFakeCollection('hms_hospital_660000000000000000000001.users', {
            initialIndexes: [
                { name: '_id_', key: { _id: 1 } },
                { name: 'patientId_1', key: { patientId: 1 }, unique: true, sparse: true },
                { name: 'abdm.abhaNumber_1', key: { 'abdm.abhaNumber': 1 }, unique: false, sparse: true },
                { name: 'abdm.abhaAddress_1', key: { 'abdm.abhaAddress': 1 }, unique: false, sparse: true },
            ],
            writesLog,
        });

        const tenantDbs = {
            hms_hospital_660000000000000000000001: makeMongo8TenantDbHandle({ users: demoUsers }),
            hms_hospital_6aaa0637ca3e7fc08c0d1f57: makeMongo8TenantDbHandle({ admissions: makeFakeCollection('admissions') }),
        };

        const dbAdapter = {
            masterDb: {
                databaseName: 'test',
                admin: () => ({
                    listDatabases: async () => ({
                        databases: [
                            { name: 'test' },
                            { name: 'hms_hospital_660000000000000000000001' },
                            { name: 'hms_hospital_6aaa0637ca3e7fc08c0d1f57' },
                        ],
                    }),
                }),
            },
            getMasterCollection: (name) => (name === 'users'
                ? masterUsers
                : name === 'clinicpatients'
                    ? masterClinics
                    : name === 'hospitals'
                        ? { find: () => ({ project: () => ({ toArray: async () => [{ _id: '660000000000000000000001' }, { _id: '6aaa0637ca3e7fc08c0d1f57' }] }) }) }
                        : makeFakeCollection(name)),
            useDb: (name) => tenantDbs[name] || makeMongo8TenantDbHandle({}),
        };

        const dry = await runAuditAndMigration({ apply: false, includeTenants: true, dbAdapter, logger: buildSilentLogger() });
        assert.strictEqual(dry.mode, 'DRY_RUN');
        assert.strictEqual(dry.tenantDatabasesAudited, 1);
        assert.strictEqual(dry.tenantDiscovery.inspectedTenantDbCount, 2);
        assert.strictEqual(dry.totalConflictingIndexes, 0);
        assert.strictEqual(dry.totalMissingTargetIndexes, 2);
        assert.strictEqual(dry.safeToApplyUniqueIndexes, true);
        assert.strictEqual(dry.plannedActions.length, 2);
        assert(dry.plannedActions.every((a) => a.action === 'CREATE_INDEX' && a.target === 'hms_hospital_660000000000000000000001.users'));
        assert.strictEqual(writesLog.length, 0);

        const applied = await runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter, logger: buildSilentLogger() });
        assert.strictEqual(applied.mode, 'APPLY');
        assert.strictEqual(applied.actionsTaken.length, 2);
        assert(demoUsers._indexes.some((i) => i.name === 'abdm.abhaNumber_1'), 'Non-unique helper must stay untouched');
        assert(demoUsers._indexes.some((i) => i.name === 'patientId_1'), 'Unrelated index must stay untouched');
        assert(demoUsers._indexes.some((i) => i.name === 'unique_hospital_abdm_abhaNumber' && i.unique));
        assert(demoUsers._indexes.some((i) => i.name === 'unique_hospital_abdm_abhaAddress' && i.unique));
        assert.strictEqual(writesLog.filter((w) => w.op === 'dropIndex').length, 0);
    });

    await runTest('IDX-04', 'Duplicate ABHA values in a tenant database abort --apply and block all index mutations', async () => {
        const writesLog = [];
        const masterUsers = makeFakeCollection('master.users', {
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }, ...buildCompliantUserIndexes()],
            writesLog,
        });
        const masterClinics = makeFakeCollection('master.clinicpatients', {
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }, ...buildCompliantClinicIndexes()],
            writesLog,
        });
        const demoUsers = makeFakeCollection('hms_hospital_660000000000000000000001.users', {
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }],
            dupAddrGroups: [{ tenantId: '660000000000000000000001', count: 2, docIds: ['u1', 'u2'] }],
            writesLog,
        });

        const dbAdapter = {
            masterDb: {
                databaseName: 'test',
                admin: () => ({ listDatabases: async () => ({ databases: [{ name: 'hms_hospital_660000000000000000000001' }] }) }),
            },
            getMasterCollection: (name) => (name === 'users'
                ? masterUsers
                : name === 'clinicpatients'
                    ? masterClinics
                    : name === 'hospitals'
                        ? { find: () => ({ project: () => ({ toArray: async () => [] }) }) }
                        : makeFakeCollection(name)),
            useDb: (name) => (name === 'hms_hospital_660000000000000000000001'
                ? makeMongo8TenantDbHandle({ users: demoUsers })
                : makeMongo8TenantDbHandle({})),
        };

        const dry = await runAuditAndMigration({ apply: false, includeTenants: true, dbAdapter, logger: buildSilentLogger() });
        assert.strictEqual(dry.duplicates.totalDuplicateGroupsAllScopes, 1);
        assert.strictEqual(dry.safeToApplyUniqueIndexes, false);
        await assert.rejects(
            () => runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter, logger: buildSilentLogger() }),
            /Refusing to apply.*1 duplicate conflict/
        );
        assert.strictEqual(writesLog.length, 0);
    });

    await runTest('IDX-05 & IDX-08', 'Conflicting legacy/sparse/global-unique indexes are detected while compliant custom-named indexes are preserved', async () => {
        const writesLog = [];
        const masterUsers = makeFakeCollection('master.users', {
            initialIndexes: [
                { name: '_id_', key: { _id: 1 } },
                ...buildCompliantUserIndexes(),
                { name: 'hospitalId_1_abdm.abhaNumber_1', key: { hospitalId: 1, 'abdm.abhaNumber': 1 }, unique: false, sparse: true },
                { name: 'hospitalId_1_abdm.abhaAddress_1', key: { hospitalId: 1, 'abdm.abhaAddress': 1 }, unique: false, sparse: true },
            ],
            writesLog,
        });
        const masterClinics = makeFakeCollection('master.clinicpatients', {
            // Uses legacy Mongoose names, ALREADY partial unique compliant
            initialIndexes: [{ name: '_id_', key: { _id: 1 } }, ...buildCompliantClinicIndexes()],
            writesLog,
        });

        const dbAdapter = {
            masterDb: null,
            listTenantCollections: async () => [],
            getMasterCollection: (name) => (name === 'users' ? masterUsers : name === 'clinicpatients' ? masterClinics : makeFakeCollection(name)),
        };

        const dry = await runAuditAndMigration({ apply: false, includeTenants: true, dbAdapter, logger: buildSilentLogger() });
        assert.strictEqual(dry.totalConflictingIndexes, 2);
        assert.strictEqual(dry.totalMissingTargetIndexes, 0);
        assert.strictEqual(dry.plannedActions.length, 2);
        assert(dry.plannedActions.every((a) => a.action === 'DROP_INDEX' && a.target === 'master.users'));

        const applied = await runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter, logger: buildSilentLogger() });
        assert.strictEqual(applied.actionsTaken.length, 2);
        assert.strictEqual(writesLog.filter((w) => w.target === 'master.clinicpatients').length, 0, 'Compliant custom-named clinic indexes must not be dropped or recreated');
        assert(masterUsers._indexes.some((i) => i.name === 'unique_hospital_abdm_abhaNumber' && i.unique));
        assert(masterUsers._indexes.some((i) => i.name === 'unique_hospital_abdm_abhaAddress' && i.unique));
    });

    await runTest('IDX-06', 'Failed tenant discovery or required collection indexes() error logs error and aborts --apply', async () => {
        const writesLog = [];
        const logger = buildSilentLogger();
        const masterUsers = makeFakeCollection('master.users', {
            initialIndexes: [{ name: 'hospitalId_1_abdm.abhaNumber_1', key: { hospitalId: 1, 'abdm.abhaNumber': 1 }, unique: false }],
            writesLog,
        });
        const masterClinics = makeFakeCollection('master.clinicpatients', { initialIndexes: buildCompliantClinicIndexes(), writesLog });

        // Case A: listCollections error on a tenant DB aborts apply
        const dbAdapterDiscoveryFail = {
            masterDb: {
                databaseName: 'test',
                admin: () => ({ listDatabases: async () => ({ databases: [{ name: 'hms_hospital_bad1' }] }) }),
            },
            getMasterCollection: (name) => (name === 'users'
                ? masterUsers
                : name === 'clinicpatients'
                    ? masterClinics
                    : name === 'hospitals'
                        ? { find: () => ({ project: () => ({ toArray: async () => [{ _id: 'bad1' }] }) }) }
                        : makeFakeCollection(name)),
            useDb: () => ({
                db: {
                    listCollections: () => {
                        throw new Error('simulated permission denied on tenant listCollections');
                    },
                },
            }),
        };

        const dryFail = await runAuditAndMigration({ apply: false, includeTenants: true, dbAdapter: dbAdapterDiscoveryFail, logger });
        assert.strictEqual(dryFail.tenantDiscovery.complete, false);
        assert.strictEqual(dryFail.safeToApplyUniqueIndexes, false);
        assert(logger.errors.some((e) => e.includes('hms_hospital_bad1') && e.includes('simulated permission denied')));

        await assert.rejects(
            () => runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter: dbAdapterDiscoveryFail, logger }),
            /tenant discovery is incomplete/
        );

        // Case B: collection.indexes() failure on required collection aborts apply
        const brokenUsers = makeFakeCollection('master.users', {
            throwOnIndexes: new Error('network timeout inspecting users indexes'),
            writesLog,
        });
        const dbAdapterIdxFail = {
            masterDb: null,
            listTenantCollections: async () => [],
            getMasterCollection: (name) => (name === 'users' ? brokenUsers : name === 'clinicpatients' ? masterClinics : makeFakeCollection(name)),
        };

        const dryIdxFail = await runAuditAndMigration({ apply: false, includeTenants: true, dbAdapter: dbAdapterIdxFail, logger });
        assert.strictEqual(dryIdxFail.inspectionComplete, false);
        assert.strictEqual(dryIdxFail.safeToApplyUniqueIndexes, false);
        await assert.rejects(
            () => runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter: dbAdapterIdxFail, logger }),
            /required collection inspection failed/
        );
        assert.strictEqual(writesLog.length, 0);
    });

    await runTest('IDX-07', 'Pacific Hospital (6aaa0637ca3e7fc08c0d1f57 / IN0810041464) record & DB remain completely untouched across DRY_RUN and APPLY', async () => {
        const writesLog = [];
        const pacificDoc = {
            _id: '6aaa0637ca3e7fc08c0d1f57',
            name: 'Pacific Hospital',
            abdm: { hipId: 'IN0810041464', hiuId: 'IN0810041464', registrationStatus: 'REGISTERED' },
        };
        const hospitalsCol = {
            find: () => ({ project: () => ({ toArray: async () => [{ _id: pacificDoc._id }] }) }),
            updateOne: async () => { throw new Error('Migration must NEVER modify hospitals'); },
            findOneAndUpdate: async () => { throw new Error('Migration must NEVER modify hospitals'); },
        };
        const masterUsers = makeFakeCollection('master.users', { initialIndexes: buildCompliantUserIndexes(), writesLog });
        const masterClinics = makeFakeCollection('master.clinicpatients', { initialIndexes: buildCompliantClinicIndexes(), writesLog });

        const dbAdapter = {
            masterDb: {
                databaseName: 'test',
                admin: () => ({ listDatabases: async () => ({ databases: [{ name: 'hms_hospital_6aaa0637ca3e7fc08c0d1f57' }] }) }),
            },
            getMasterCollection: (name) => (name === 'users'
                ? masterUsers
                : name === 'clinicpatients'
                    ? masterClinics
                    : name === 'hospitals'
                        ? hospitalsCol
                        : makeFakeCollection(name)),
            useDb: () => makeMongo8TenantDbHandle({ admissions: makeFakeCollection('admissions', { writesLog }) }),
        };

        const applyRes = await runAuditAndMigration({ apply: true, includeTenants: true, dbAdapter, logger: buildSilentLogger() });
        assert.strictEqual(applyRes.actionsTaken.length, 0);
        assert.strictEqual(writesLog.length, 0);
        assert.strictEqual(pacificDoc.abdm.hipId, 'IN0810041464');
        assert.strictEqual(pacificDoc.abdm.hiuId, 'IN0810041464');
        assert.strictEqual(pacificDoc.abdm.registrationStatus, 'REGISTERED');
    });

    console.log('\n----------------------------------------------------------------');
    console.log(`  ABDM INDEX MIGRATION SAFETY SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed})`);
    console.log('----------------------------------------------------------------\n');
    process.exit(failed > 0 ? 1 : 0);
})();
