'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { Readable } = require('stream');
const { S3Client } = require('@aws-sdk/client-s3');

// Configure offline EOS test env BEFORE loading storage modules
process.env.STORAGE_PROVIDER = 'eos';
process.env.EOS_ENDPOINT = 'https://in-south1-objectstore.e2enetworks.net';
process.env.EOS_REGION = 'us-east-1';
process.env.EOS_ACCESS_KEY_ID = 'test-access-key';
process.env.EOS_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.EOS_CLINICAL_BUCKET = 'medical365-clinical-prod';
process.env.EOS_BACKUP_BUCKET = 'medical365-backups-prod';

const objectStorage = require('../src/services/storage/objectStorage.service');
const imagekit = require('../src/utils/imagekit');
const fileRouter = require('../src/routes/file.routes');
const hipFhirBuilder = require('../src/modules/abdmHip/hipFhirBuilder.service');
const pdfReportGenerator = require('../src/utils/pdfReportGenerator');
const migration = require('../scripts/migrate-imagekit-and-disk-to-eos');

function createMockS3Store() {
  const store = new Map();
  const calls = [];

  const mockClient = new S3Client({
    region: process.env.EOS_REGION,
    endpoint: process.env.EOS_ENDPOINT,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.EOS_ACCESS_KEY_ID,
      secretAccessKey: process.env.EOS_SECRET_ACCESS_KEY
    }
  });

  mockClient.send = async function send(command) {
      const name = command.constructor?.name || 'UnknownCommand';
      const input = command.input || {};
      calls.push({ name, input });

      if (name === 'PutObjectCommand') {
        const buf = Buffer.isBuffer(input.Body) ? input.Body : Buffer.from(input.Body || '');
        const etag = `"${crypto.createHash('md5').update(buf).digest('hex')}"`;
        store.set(`${input.Bucket}/${input.Key}`, {
          buffer: buf,
          contentType: input.ContentType || 'application/octet-stream',
          metadata: input.Metadata || {},
          etag,
          lastModified: new Date()
        });
        return { ETag: etag };
      }

      if (name === 'GetObjectCommand') {
        const rec = store.get(`${input.Bucket}/${input.Key}`);
        if (!rec) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          Body: Readable.from(rec.buffer),
          ContentType: rec.contentType,
          ContentLength: rec.buffer.length,
          ETag: rec.etag,
          Metadata: rec.metadata
        };
      }

      if (name === 'HeadObjectCommand') {
        const rec = store.get(`${input.Bucket}/${input.Key}`);
        if (!rec) {
          const err = new Error('NotFound');
          err.name = 'NotFound';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          ContentType: rec.contentType,
          ContentLength: rec.buffer.length,
          ETag: rec.etag,
          LastModified: rec.lastModified,
          Metadata: rec.metadata
        };
      }

      if (name === 'DeleteObjectCommand') {
        store.delete(`${input.Bucket}/${input.Key}`);
        return {};
      }

      throw new Error(`Unexpected command ${name}`);
    };

  return { store, calls, mockClient };
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    redirectedTo: null,
    headersSent: false,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      return this;
    },
    redirect(code, url) {
      this.statusCode = code;
      this.redirectedTo = url;
      this.headersSent = true;
      return this;
    }
  };
}

async function runTests() {
  const { store, mockClient } = createMockS3Store();
  objectStorage.setS3ClientForTest(mockClient);

  try {
    // 1. Storage configuration & forcePathStyle
    const cfg = objectStorage.getStorageConfig();
    assert.strictEqual(cfg.provider, 'eos');
    assert.strictEqual(cfg.forcePathStyle, true);
    assert.strictEqual(objectStorage.isObjectStorageEnabled(), true);
    assert.strictEqual(objectStorage.isConfiguredObjectHost('in-south1-objectstore.e2enetworks.net'), true);
    console.log('PASS [1] EOS config & forcePathStyle verified');

    // 2. Tenant key generation & key extraction (including traversal protection)
    const key = objectStorage.buildTenantKey({
      hospitalId: '660000000000000000000001',
      category: 'lab-reports',
      filename: '../../My Report (Final).PDF',
      date: new Date('2026-12-17T10:00:00Z')
    });
    assert(/^tenants\/660000000000000000000001\/lab-reports\/2026\/12\/[a-f0-9-]+-my-report-final\.pdf$/.test(key), `Unexpected key: ${key}`);
    const authUrl = objectStorage.buildAuthenticatedFileUrl(key);
    assert.strictEqual(objectStorage.extractStorageKey(authUrl), key);
    assert.strictEqual(
      objectStorage.extractStorageKey(`https://in-south1-objectstore.e2enetworks.net/medical365-clinical-prod/${key}`),
      key
    );
    assert.strictEqual(objectStorage.extractStorageKey('tenants/hosp1/../hosp2/secret.pdf'), null);
    assert.strictEqual(objectStorage.extractStorageKey('/api/files/view?key=tenants/hosp1/../secret.pdf'), null);
    console.log('PASS [2] Tenant key construction & extraction verified');

    // 3. Upload, head, read buffer, stream, presign, delete
    const samplePdf = Buffer.from('%PDF-1.4\n%MockClinicalReport\n%%EOF');
    const uploaded = await objectStorage.uploadFile({
      buffer: samplePdf,
      key,
      contentType: 'application/pdf',
      metadata: { hospitalId: '660000000000000000000001' }
    });
    assert.strictEqual(uploaded.url, authUrl);
    const headOk = await objectStorage.headFile(key);
    assert.strictEqual(headOk.exists, true);
    assert.strictEqual(headOk.contentLength, samplePdf.length);
    const gotBuf = await objectStorage.getFileBuffer(key);
    assert.strictEqual(Buffer.compare(gotBuf, samplePdf), 0);
    const streamRes = await objectStorage.getFileStream(key);
    assert.strictEqual(streamRes.contentType, 'application/pdf');
    streamRes.stream.destroy();

    const presigned = await objectStorage.getPresignedGetUrl(key, 900);
    assert(presigned.includes('in-south1-objectstore.e2enetworks.net'), `Unexpected presigned URL: ${presigned}`);
    assert(presigned.includes('X-Amz-Expires=900'), `Expected 900s expiry in presigned URL: ${presigned}`);
    console.log('PASS [3] Object CRUD & 15-min presigned GET URL verified');

    // 4. Unified imagekit wrapper compatibility
    const ikRes = await imagekit.upload({
      file: samplePdf,
      fileName: 'rx_test.pdf',
      folder: '/crm/prescriptions',
      hospitalId: '660000000000000000000099',
      contentType: 'application/pdf'
    });
    assert(ikRes.url.startsWith('/api/files/view?key=tenants%2F660000000000000000000099%2Fprescriptions%2F'));
    assert.strictEqual(ikRes.storageProvider, 'eos');
    assert.strictEqual(ikRes.fileId, ikRes.storageKey);
    assert(store.has(`medical365-clinical-prod/${ikRes.storageKey}`));
    const delEos = await imagekit.deleteFile(ikRes.fileId);
    assert.strictEqual(delEos.deleted, true);
    assert(!store.has(`medical365-clinical-prod/${ikRes.storageKey}`));
    const delLegacy = await imagekit.deleteFile('67281a9flegacyimagekitid');
    assert.strictEqual(delLegacy.success, true);
    console.log('PASS [4] imagekit wrapper upload + EOS/legacy delete fallback verified');

    // 5. Authenticated /api/files/view tenant checks
    const badRes = createMockRes();
    await fileRouter.handleViewFile({ query: { key: 'tenants/a/../b/c.pdf' }, user: { hospitalId: '660000000000000000000001' } }, badRes);
    assert.strictEqual(badRes.statusCode, 400);

    const crossRes = createMockRes();
    await fileRouter.handleViewFile(
      {
        query: { key },
        hospitalId: '660000000000000000000002',
        user: { role: 'hospitaladmin', hospitalId: '660000000000000000000002' }
      },
      crossRes
    );
    assert.strictEqual(crossRes.statusCode, 403);

    const okRes = createMockRes();
    await fileRouter.handleViewFile(
      {
        query: { key },
        hospitalId: '660000000000000000000001',
        user: { role: 'doctor', hospitalId: '660000000000000001' }
      },
      okRes
    );
    assert.strictEqual(okRes.statusCode, 302);
    assert(okRes.redirectedTo.includes('X-Amz-Signature='));

    const superRes = createMockRes();
    await fileRouter.handleViewFile(
      {
        query: { key, mode: 'json' },
        user: { role: 'superadmin' }
      },
      superRes
    );
    assert.strictEqual(superRes.statusCode, 200);
    assert.strictEqual(superRes.body.key, key);
    assert.strictEqual(superRes.body.expiresInSeconds, 900);
    console.log('PASS [5] /api/files/view tenant isolation + 302 presigned redirect verified');

    // 6. PDF report logo loader & HIP FHIR bundle private EOS attachment embedding
    const pngLogo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const logoKey = objectStorage.buildTenantKey({
      hospitalId: '660000000000000000000001',
      category: 'branding',
      filename: 'logo.png'
    });
    await objectStorage.uploadFile({ buffer: pngLogo, key: logoKey, contentType: 'image/png' });
    const pdfOut = await pdfReportGenerator.generateReportPDF(
      {
        reportNumber: 'RPT-100',
        patientSnapshot: { name: 'Test Patient' },
        tests: []
      },
      { hospitalHeader: { logoUrl: objectStorage.buildAuthenticatedFileUrl(logoKey), name: 'Pacific Lab' } },
      { logoBuffer: pngLogo } // also verify fetchLogoBufferSafe below directly if non-valid png isn't parsed by pdfkit
    );
    assert(Buffer.isBuffer(pdfOut) && pdfOut.length > 100);
    const fetchedLogo = await pdfReportGenerator.fetchLogoBufferSafe(objectStorage.buildAuthenticatedFileUrl(logoKey));
    assert.strictEqual(Buffer.compare(fetchedLogo, pngLogo), 0);

    const bundle = await hipFhirBuilder.buildFhirBundleWithAttachments({
      hiType: 'DiagnosticReport',
      hospital: { _id: '660000000000000000000001', name: 'Pacific Hospital', abdm: { hipId: 'IN0810041464' } },
      patient: { _id: 'pat1', name: 'Test Patient', gender: 'male', age: 32 },
      sourceRecord: {
        _id: 'rep1',
        reportFile: { url: authUrl, storageKey: key },
        testNames: ['CBC']
      },
      careContext: { referenceNumber: 'CC-LAB-1', display: 'CBC Report' }
    });
    const drEntry = bundle.entry.find((e) => e.resource?.resourceType === 'DiagnosticReport');
    assert(drEntry && drEntry.resource.presentedForm && drEntry.resource.presentedForm[0].data === samplePdf.toString('base64'));
    console.log('PASS [6] Private EOS logo & FHIR base64 attachment consumers verified');

    // 7. Migration classification, dry-run & idempotent apply
    const ikClass = migration.classifyFileSource({ rawUrl: 'https://ik.imagekit.io/demo/report_1.pdf' });
    assert.strictEqual(ikClass.status, 'MIGRATE');
    assert.strictEqual(ikClass.sourceType, 'imagekit');
    assert.strictEqual(migration.classifyFileSource({ rawUrl: authUrl, storageProvider: 'eos' }).status, 'ALREADY_EOS');

    const mockDoc = {
      _id: '507f1f77bcf86cd799439011',
      hospitalId: '660000000000000000000001',
      url: 'https://ik.imagekit.io/demo/report_1.pdf',
      fileId: 'ik_old_123',
      fileName: 'report_1.pdf',
      mimeType: 'application/pdf'
    };
    const spec = migration.MODEL_FILE_SPECS.find((s) => s.collection === 'reports');
    const [entry] = migration.extractEntriesForDoc(mockDoc, spec);

    const dryStats = { scannedEntries: 0, alreadyEos: 0, eligible: 0, dryRunPlanned: 0, migrated: 0, skipped: {} };
    const dryRes = await migration.migrateSingleEntry({
      dbName: 'hms_hospital_660000000000000000000001',
      collectionName: 'reports',
      doc: mockDoc,
      spec,
      entry,
      apply: false,
      stats: dryStats,
      rollbackEntries: []
    });
    assert.strictEqual(dryRes.status, 'DRY_RUN_PLANNED');
    assert.strictEqual(dryStats.migrated, 0);

    const applyStats = { scannedEntries: 0, alreadyEos: 0, eligible: 0, dryRunPlanned: 0, migrated: 0, skipped: {} };
    const rollback = [];
    const applyRes = await migration.migrateSingleEntry({
      dbName: 'hms_hospital_660000000000000000000001',
      collectionName: 'reports',
      doc: mockDoc,
      spec,
      entry,
      apply: true,
      stats: applyStats,
      rollbackEntries: rollback,
      readSourceFn: async () => ({ buffer: samplePdf, contentType: 'application/pdf' })
    });
    assert.strictEqual(applyRes.status, 'MIGRATED');
    assert.strictEqual(rollback.length, 1);
    assert.strictEqual(rollback[0].sizeBytes, samplePdf.length);

    // Apply mutation in memory & re-run to confirm idempotency
    Object.assign(mockDoc, applyRes.updateSet);
    const [reEntry] = migration.extractEntriesForDoc(mockDoc, spec);
    const rerunRes = await migration.migrateSingleEntry({
      dbName: 'hms_hospital_660000000000000000000001',
      collectionName: 'reports',
      doc: mockDoc,
      spec,
      entry: reEntry,
      apply: true,
      stats: applyStats,
      rollbackEntries: rollback
    });
    assert.strictEqual(rerunRes.status, 'ALREADY_EOS');
    console.log('PASS [7] Migration script dry-run, verified apply, rollback & idempotency verified');

    // Clean up key from step 3
    await objectStorage.deleteFile(key);
    const headGone = await objectStorage.headFile(key);
    assert.strictEqual(headGone.exists, false);
    console.log('\nALL EOS OBJECT STORAGE TESTS PASSED (7/7)');
  } finally {
    objectStorage.setS3ClientForTest(null);
  }
}

runTests().catch((err) => {
  console.error('EOS OBJECT STORAGE TEST FAILED:', err);
  process.exit(1);
});
