#!/usr/bin/env node
/**
 * Idempotent Migration Script: ImageKit & Local Disk -> E2E Object Storage (EOS)
 *
 * Default mode: --dry-run (strictly read-only; no EOS uploads and no MongoDB writes)
 * Live mode:    --apply   (uploads to EOS, verifies byte size via headFile, writes rollback manifest, updates MongoDB)
 *
 * Optional flags:
 *   --apply
 *   --dry-run
 *   --hospital=<hospitalId>
 *   --limit=<maxRecordsToProcess>
 *   --manifest=<pathToRollbackManifestJson>
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const mongoose = require('mongoose');
const objectStorage = require('../src/services/storage/objectStorage.service');

const UPLOADS_ROOT = path.resolve(__dirname, '../uploads');
const DEFAULT_MANIFEST_DIR = path.resolve(__dirname, 'manifests');
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB safety cap per clinical artifact

const MODEL_FILE_SPECS = [
  { collection: 'reports', category: 'reports', kind: 'top', urlField: 'url', fileIdField: 'fileId', nameField: 'fileName', mimeField: 'mimeType' },
  { collection: 'uploadedfiles', category: 'uploads', kind: 'top', urlField: 'url', fileIdField: 'fileId', nameField: 'fileName', mimeField: 'mimeType' },
  { collection: 'labreports', category: 'lab-reports', kind: 'nestedObject', path: 'reportFile', urlField: 'url', fileIdField: 'fileId', nameField: 'name' },
  { collection: 'laborders', category: 'lab-prescriptions', kind: 'array', path: 'prescriptions', urlField: 'fileUrl', fileIdField: 'fileId', nameField: 'fileName', mimeField: 'mimeType' },
  { collection: 'appointments', category: 'prescriptions', kind: 'array', path: 'prescriptions', urlField: 'url', fileIdField: 'fileId', nameField: 'name' },
  { collection: 'appointments', category: 'prescriptions', kind: 'topString', urlField: 'prescription' },
  { collection: 'doctorassistantpreparations', category: 'assistant-reports', kind: 'array', path: 'reportReferences', urlField: 'url', fileIdField: 'fileId', nameField: 'name' },
  { collection: 'patientinsurancepolicies', category: 'policy-cards', kind: 'nestedObject', path: 'cardDocument', urlField: 'url', fileIdField: 'fileId', nameField: 'fileName', mimeField: 'mimeType' },
  { collection: 'paymenttransactions', category: 'payment-proofs', kind: 'top', urlField: 'proofUrl', fileIdField: 'proofFileId' },
  { collection: 'purchaseinvoices', category: 'purchase-invoices', kind: 'nestedObject', path: 'uploadedPDF', urlField: 'storagePath', nameField: 'originalName', generatedNameField: 'generatedName' },
  { collection: 'hospitals', category: 'branding', kind: 'nestedString', path: 'branding.logoUrl', hospitalField: '_id' },
  { collection: 'hospitals', category: 'branding', kind: 'nestedString', path: 'branding.darkLogoUrl', hospitalField: '_id' },
  { collection: 'hospitals', category: 'branding', kind: 'nestedString', path: 'branding.faviconUrl', hospitalField: '_id' },
  { collection: 'labreporttemplates', category: 'branding', kind: 'topString', urlField: 'logoUrl' },
  { collection: 'labreporttemplates', category: 'branding', kind: 'nestedString', path: 'hospitalHeader.logoUrl' },
  { collection: 'users', category: 'consent-forms', kind: 'array', path: 'fertilityProfile.consentForms', urlField: 'url', fileIdField: 'fileId', nameField: 'fileName', mimeField: 'mimeType' },
  { collection: 'users', category: 'patient-documents', kind: 'array', path: 'fertilityProfile.documents', urlField: 'url', fileIdField: 'fileId', nameField: 'fileName', mimeField: 'mimeType' },
  { collection: 'users', category: 'patient-reports', kind: 'array', path: 'fertilityProfile.previousReports', urlField: 'url', altUrlField: 'fileUrl', altNameField: 'filename', fileIdField: 'fileId', nameField: 'fileName' },
  { collection: 'users', category: 'patient-reports', kind: 'array', path: 'fertilityProfile.reports', urlField: 'url', altUrlField: 'fileUrl', altNameField: 'filename', fileIdField: 'fileId', nameField: 'name' },
  { collection: 'clinicpatients', category: 'clinic-reports', kind: 'array', path: 'reports', urlField: 'url', altNameField: 'filename', nameField: 'name', mimeField: 'mimetype' }
];

function getNested(obj, dotPath) {
  if (!obj || !dotPath) return undefined;
  return dotPath.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
}

function setNested(obj, dotPath, value) {
  const parts = dotPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') {
      cur[parts[i]] = {};
    }
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function resolveLocalFileCandidate(rawRef) {
  if (!rawRef || typeof rawRef !== 'string') return null;
  let candidateName = rawRef.trim();
  if (!candidateName) return null;

  if (candidateName.startsWith('/api/patients/reports/')) {
    candidateName = decodeURIComponent(candidateName.slice('/api/patients/reports/'.length).split('?')[0]);
  }

  const normalized = candidateName.replace(/\\/g, '/').replace(/^\/+/, '');
  const searchPaths = [];

  if (normalized.startsWith('uploads/')) {
    searchPaths.push(path.resolve(UPLOADS_ROOT, normalized.slice('uploads/'.length)));
  } else {
    searchPaths.push(path.resolve(UPLOADS_ROOT, normalized));
    searchPaths.push(path.resolve(UPLOADS_ROOT, 'patient-reports', path.basename(normalized)));
    searchPaths.push(path.resolve(UPLOADS_ROOT, 'purchase-invoices', path.basename(normalized)));
    searchPaths.push(path.resolve(UPLOADS_ROOT, 'reports', path.basename(normalized)));
  }

  for (const resolved of searchPaths) {
    if (!resolved.startsWith(UPLOADS_ROOT + path.sep)) continue;
    try {
      if (fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved);
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_DOWNLOAD_BYTES) {
          return resolved;
        }
      }
    } catch {
      // ignore stat failure
    }
  }
  return null;
}

function classifyFileSource(entry = {}) {
  const storageKey = entry.storageKey || '';
  const storageProvider = entry.storageProvider || '';
  const rawRef = entry.rawUrl || entry.altRawUrl || '';

  if (storageProvider === 'eos' || objectStorage.extractStorageKey(storageKey) || objectStorage.extractStorageKey(rawRef)) {
    return { status: 'ALREADY_EOS', sourceType: 'eos' };
  }

  if (!rawRef && !entry.altFilename) {
    return { status: 'EMPTY', sourceType: 'none' };
  }

  const ref = String(rawRef || '').trim();
  if (ref.startsWith('data:')) {
    return { status: 'SKIP_DATA_URI', sourceType: 'data' };
  }

  if (/^https?:\/\//i.test(ref)) {
    try {
      const host = new URL(ref).hostname.toLowerCase();
      if (host === 'ik.imagekit.io' || host.endsWith('.imagekit.io')) {
        return { status: 'MIGRATE', sourceType: 'imagekit', ref };
      }
      return { status: 'SKIP_EXTERNAL_URL', sourceType: 'external', ref };
    } catch {
      return { status: 'INVALID_URL', sourceType: 'invalid', ref };
    }
  }

  const localPath = resolveLocalFileCandidate(ref) || resolveLocalFileCandidate(entry.altFilename || '');
  if (localPath) {
    return { status: 'MIGRATE', sourceType: 'disk', ref: localPath };
  }

  if (ref.startsWith('/api/patients/reports/') || ref.startsWith('/uploads/') || ref.startsWith('uploads/')) {
    return { status: 'MISSING_LOCAL_FILE', sourceType: 'disk', ref };
  }

  return { status: 'UNRECOGNIZED', sourceType: 'unknown', ref };
}

async function readSourceBytes(classified) {
  if (classified.sourceType === 'disk') {
    const buffer = await fs.promises.readFile(classified.ref);
    return {
      buffer,
      contentType: inferContentTypeFromName(classified.ref)
    };
  }
  if (classified.sourceType === 'imagekit') {
    const response = await axios.get(classified.ref, {
      responseType: 'arraybuffer',
      timeout: 15000,
      maxContentLength: MAX_DOWNLOAD_BYTES,
      maxBodyLength: MAX_DOWNLOAD_BYTES
    });
    const buffer = Buffer.from(response.data);
    return {
      buffer,
      contentType: String(response.headers?.['content-type'] || inferContentTypeFromName(classified.ref))
    };
  }
  throw new Error(`Unsupported sourceType: ${classified.sourceType}`);
}

function inferContentTypeFromName(filePathOrUrl) {
  const lower = String(filePathOrUrl || '').split('?')[0].toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function extractEntriesForDoc(doc, spec) {
  const hospitalId = spec.hospitalField ? doc[spec.hospitalField] : doc.hospitalId;
  const results = [];

  if (spec.kind === 'top') {
    results.push({
      fieldPath: spec.urlField,
      targetObj: doc,
      rawUrl: doc[spec.urlField],
      fileId: spec.fileIdField ? doc[spec.fileIdField] : undefined,
      fileName: spec.nameField ? doc[spec.nameField] : undefined,
      mimeType: spec.mimeField ? doc[spec.mimeField] : undefined,
      storageKey: doc.storageKey,
      storageProvider: doc.storageProvider,
      hospitalId,
      applyMutation: (updateSet, eosInfo) => {
        updateSet[spec.urlField] = eosInfo.url;
        if (spec.fileIdField) updateSet[spec.fileIdField] = eosInfo.storageKey;
        updateSet.storageKey = eosInfo.storageKey;
        updateSet.storageProvider = eosInfo.storageProvider;
      },
      oldSnapshot: () => ({
        [spec.urlField]: doc[spec.urlField],
        ...(spec.fileIdField ? { [spec.fileIdField]: doc[spec.fileIdField] } : {}),
        storageKey: doc.storageKey,
        storageProvider: doc.storageProvider
      })
    });
  } else if (spec.kind === 'topString') {
    results.push({
      fieldPath: spec.urlField,
      targetObj: doc,
      rawUrl: doc[spec.urlField],
      hospitalId,
      applyMutation: (updateSet, eosInfo) => {
        updateSet[spec.urlField] = eosInfo.url;
      },
      oldSnapshot: () => ({ [spec.urlField]: doc[spec.urlField] })
    });
  } else if (spec.kind === 'nestedString') {
    const val = getNested(doc, spec.path);
    results.push({
      fieldPath: spec.path,
      targetObj: doc,
      rawUrl: val,
      hospitalId,
      applyMutation: (updateSet, eosInfo) => {
        updateSet[spec.path] = eosInfo.url;
      },
      oldSnapshot: () => ({ [spec.path]: val })
    });
  } else if (spec.kind === 'nestedObject') {
    const sub = getNested(doc, spec.path);
    if (sub && typeof sub === 'object') {
      results.push({
        fieldPath: spec.path,
        targetObj: sub,
        rawUrl: sub[spec.urlField],
        altFilename: spec.generatedNameField ? sub[spec.generatedNameField] : undefined,
        fileId: spec.fileIdField ? sub[spec.fileIdField] : undefined,
        fileName: spec.nameField ? sub[spec.nameField] : undefined,
        mimeType: spec.mimeField ? sub[spec.mimeField] : undefined,
        storageKey: sub.storageKey,
        storageProvider: sub.storageProvider,
        hospitalId,
        applyMutation: (updateSet, eosInfo) => {
          updateSet[`${spec.path}.${spec.urlField}`] = eosInfo.url;
          if (spec.fileIdField) updateSet[`${spec.path}.${spec.fileIdField}`] = eosInfo.storageKey;
          updateSet[`${spec.path}.storageKey`] = eosInfo.storageKey;
          updateSet[`${spec.path}.storageProvider`] = eosInfo.storageProvider;
        },
        oldSnapshot: () => ({
          [`${spec.path}.${spec.urlField}`]: sub[spec.urlField],
          ...(spec.fileIdField ? { [`${spec.path}.${spec.fileIdField}`]: sub[spec.fileIdField] } : {}),
          [`${spec.path}.storageKey`]: sub.storageKey,
          [`${spec.path}.storageProvider`]: sub.storageProvider
        })
      });
    }
  } else if (spec.kind === 'array') {
    const arr = getNested(doc, spec.path);
    if (Array.isArray(arr)) {
      arr.forEach((item, idx) => {
        if (!item || typeof item !== 'object') return;
        results.push({
          fieldPath: `${spec.path}.${idx}`,
          targetObj: item,
          rawUrl: item[spec.urlField],
          altRawUrl: spec.altUrlField ? item[spec.altUrlField] : undefined,
          altFilename: spec.altNameField ? item[spec.altNameField] : undefined,
          fileId: spec.fileIdField ? item[spec.fileIdField] : undefined,
          fileName: spec.nameField ? item[spec.nameField] : undefined,
          mimeType: spec.mimeField ? item[spec.mimeField] : undefined,
          storageKey: item.storageKey,
          storageProvider: item.storageProvider,
          hospitalId,
          applyMutation: (updateSet, eosInfo) => {
            updateSet[`${spec.path}.${idx}.${spec.urlField}`] = eosInfo.url;
            if (spec.fileIdField) updateSet[`${spec.path}.${idx}.${spec.fileIdField}`] = eosInfo.storageKey;
            updateSet[`${spec.path}.${idx}.storageKey`] = eosInfo.storageKey;
            updateSet[`${spec.path}.${idx}.storageProvider`] = eosInfo.storageProvider;
          },
          oldSnapshot: () => ({
            [`${spec.path}.${idx}.${spec.urlField}`]: item[spec.urlField],
            ...(spec.altUrlField ? { [`${spec.path}.${idx}.${spec.altUrlField}`]: item[spec.altUrlField] } : {}),
            ...(spec.fileIdField ? { [`${spec.path}.${idx}.${spec.fileIdField}`]: item[spec.fileIdField] } : {}),
            [`${spec.path}.${idx}.storageKey`]: item.storageKey,
            [`${spec.path}.${idx}.storageProvider`]: item.storageProvider
          })
        });
      });
    }
  }

  return results;
}

async function migrateSingleEntry({
  dbName,
  collectionName,
  doc,
  spec,
  entry,
  apply = false,
  stats,
  rollbackEntries,
  readSourceFn = readSourceBytes,
  storageService = objectStorage
}) {
  const classified = classifyFileSource(entry);
  stats.scannedEntries += 1;

  if (classified.status === 'ALREADY_EOS') {
    stats.alreadyEos += 1;
    return { status: 'ALREADY_EOS' };
  }
  if (classified.status !== 'MIGRATE') {
    stats.skipped[classified.status] = (stats.skipped[classified.status] || 0) + 1;
    return { status: classified.status };
  }

  stats.eligible += 1;

  const targetHospitalId = entry.hospitalId ? String(entry.hospitalId) : inferHospitalIdFromDbName(dbName) || 'shared';
  const candidateName = entry.fileName || path.basename(String(classified.ref || '').split('?')[0]) || 'migrated-file';
  const targetKey = storageService.buildTenantKey({
    hospitalId: targetHospitalId,
    category: spec.category,
    filename: candidateName
  });

  if (!apply) {
    stats.dryRunPlanned += 1;
    return {
      status: 'DRY_RUN_PLANNED',
      sourceType: classified.sourceType,
      source: classified.ref,
      targetKey
    };
  }

  const { buffer, contentType } = await readSourceFn(classified);
  const checksum = sha256Hex(buffer);
  const mime = entry.mimeType || contentType || 'application/octet-stream';

  const uploaded = await storageService.uploadFile({
    buffer,
    key: targetKey,
    contentType: mime,
    metadata: {
      hospitalId: targetHospitalId,
      category: spec.category,
      sourceSha256: checksum,
      migratedFrom: classified.sourceType
    }
  });

  const head = await storageService.headFile(uploaded.key);
  if (!head?.exists || (head.contentLength !== undefined && head.contentLength !== buffer.length)) {
    throw new Error(`Checksum/size verification failed after EOS upload for ${uploaded.key}`);
  }

  const eosInfo = {
    url: uploaded.url,
    storageKey: uploaded.key,
    storageProvider: uploaded.provider || 'eos'
  };

  const updateSet = {};
  entry.applyMutation(updateSet, eosInfo);

  rollbackEntries.push({
    dbName,
    collection: collectionName,
    docId: String(doc._id),
    fieldPath: entry.fieldPath,
    sourceType: classified.sourceType,
    sourceRef: classified.ref,
    sourceSha256: checksum,
    sizeBytes: buffer.length,
    storageKey: uploaded.key,
    oldValues: entry.oldSnapshot(),
    newValues: updateSet,
    migratedAt: new Date().toISOString()
  });

  stats.migrated += 1;
  return {
    status: 'MIGRATED',
    sourceType: classified.sourceType,
    storageKey: uploaded.key,
    sourceSha256: checksum,
    updateSet
  };
}

function inferHospitalIdFromDbName(dbName) {
  const match = String(dbName || '').match(/^hms_hospital_([a-f0-9]{24})$/i);
  return match ? match[1] : null;
}

async function discoverDatabaseTargets(masterConn, hospitalFilter = '') {
  const targets = [{ dbName: masterConn.db.databaseName, db: masterConn.db, isTenant: false }];
  try {
    const admin = masterConn.db.admin();
    const { databases } = await admin.listDatabases();
    for (const info of databases || []) {
      if (!info?.name || !info.name.startsWith('hms_hospital_')) continue;
      const hId = inferHospitalIdFromDbName(info.name);
      if (hospitalFilter && hId !== hospitalFilter) continue;
      const tenantClient = masterConn.useDb(info.name, { useCache: true });
      targets.push({ dbName: info.name, db: tenantClient.db, isTenant: true });
    }
  } catch (err) {
    console.warn('[Migration] Could not enumerate tenant databases via listDatabases():', err.message);
  }
  return targets;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const limitArg = argv.find((a) => a.startsWith('--limit='));
  const hospitalArg = argv.find((a) => a.startsWith('--hospital='));
  const manifestArg = argv.find((a) => a.startsWith('--manifest='));
  return {
    apply,
    limit: limitArg ? Number(limitArg.split('=')[1]) : Infinity,
    hospitalFilter: hospitalArg ? hospitalArg.split('=')[1].trim() : '',
    manifestPath: manifestArg
      ? path.resolve(manifestArg.split('=')[1])
      : path.join(DEFAULT_MANIFEST_DIR, `eos-migration-${Date.now()}.json`)
  };
}

async function runMigration(options = {}) {
  const apply = Boolean(options.apply);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;
  const hospitalFilter = options.hospitalFilter || '';
  const manifestPath =
    options.manifestPath || path.join(DEFAULT_MANIFEST_DIR, `eos-migration-${Date.now()}.json`);

  if (apply && !objectStorage.isObjectStorageEnabled()) {
    throw new Error('Cannot run --apply when STORAGE_PROVIDER is not configured to eos|s3|r2');
  }

  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URL;
  if (!mongoUri) {
    throw new Error('MONGO_URI or MONGODB_URL environment variable is required');
  }

  const conn = await mongoose.createConnection(mongoUri).asPromise();
  const stats = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    databasesScanned: 0,
    documentsScanned: 0,
    scannedEntries: 0,
    alreadyEos: 0,
    eligible: 0,
    dryRunPlanned: 0,
    migrated: 0,
    errors: 0,
    skipped: {}
  };
  const rollbackEntries = [];
  const errorDetails = [];

  try {
    const dbTargets = await discoverDatabaseTargets(conn, hospitalFilter);

    for (const target of dbTargets) {
      stats.databasesScanned += 1;
      const existingCollections = new Set(
        (await target.db.listCollections().toArray()).map((c) => c.name)
      );

      for (const spec of MODEL_FILE_SPECS) {
        if (!existingCollections.has(spec.collection)) continue;
        const coll = target.db.collection(spec.collection);
        const query = {};
        if (hospitalFilter && !target.isTenant) {
          query[spec.hospitalField || 'hospitalId'] = mongoose.Types.ObjectId.isValid(hospitalFilter)
            ? new mongoose.Types.ObjectId(hospitalFilter)
            : hospitalFilter;
        }

        const cursor = coll.find(query);
        while (await cursor.hasNext()) {
          if (stats.eligible >= limit) break;
          const doc = await cursor.next();
          stats.documentsScanned += 1;
          const entries = extractEntriesForDoc(doc, spec);
          const mergedSet = {};

          for (const entry of entries) {
            if (stats.eligible >= limit) break;
            try {
              const res = await migrateSingleEntry({
                dbName: target.dbName,
                collectionName: spec.collection,
                doc,
                spec,
                entry,
                apply,
                stats,
                rollbackEntries
              });
              if (res.status === 'MIGRATED' && res.updateSet) {
                Object.assign(mergedSet, res.updateSet);
              }
            } catch (entryErr) {
              stats.errors += 1;
              errorDetails.push({
                dbName: target.dbName,
                collection: spec.collection,
                docId: String(doc._id),
                fieldPath: entry.fieldPath,
                error: entryErr.message
              });
            }
          }

          if (apply && Object.keys(mergedSet).length > 0) {
            await coll.updateOne({ _id: doc._id }, { $set: mergedSet });
          }
        }
      }
    }

    if (apply) {
      await fs.promises.mkdir(path.dirname(manifestPath), { recursive: true });
      await fs.promises.writeFile(
        manifestPath,
        JSON.stringify({ stats, rollbackEntries, errorDetails, generatedAt: new Date().toISOString() }, null, 2),
        'utf8'
      );
    }

    return { stats, manifestPath: apply ? manifestPath : null, rollbackCount: rollbackEntries.length, errorDetails };
  } finally {
    await conn.close();
  }
}

if (require.main === module) {
  const opts = parseCliArgs();
  runMigration(opts)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.stats.errors > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error('[EOS Migration Error]:', err.message);
      process.exit(1);
    });
}

module.exports = {
  MODEL_FILE_SPECS,
  resolveLocalFileCandidate,
  classifyFileSource,
  extractEntriesForDoc,
  migrateSingleEntry,
  parseCliArgs,
  runMigration
};
