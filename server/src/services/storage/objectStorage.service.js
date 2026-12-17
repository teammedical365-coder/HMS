const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const SUPPORTED_OBJECT_PROVIDERS = new Set(['eos', 's3', 'r2']);
const DEFAULT_PRESIGN_TTL_SECONDS = 900;

let cachedClient = null;
let cachedConfigSignature = '';
let testClientOverride = null;

function getProvider() {
  const raw = (process.env.STORAGE_PROVIDER || '').trim().toLowerCase();
  if (!raw) return 'imagekit';
  return raw;
}

function isObjectStorageEnabled() {
  return SUPPORTED_OBJECT_PROVIDERS.has(getProvider());
}

function getStorageConfig() {
  const provider = getProvider();
  const endpoint = (process.env.EOS_ENDPOINT || process.env.S3_ENDPOINT || '').trim();
  const region = (process.env.EOS_REGION || process.env.S3_REGION || process.env.AWS_REGION || 'us-east-1').trim();
  const accessKeyId = (
    process.env.EOS_ACCESS_KEY_ID ||
    process.env.S3_ACCESS_KEY_ID ||
    process.env.AWS_ACCESS_KEY_ID ||
    ''
  ).trim();
  const secretAccessKey = (
    process.env.EOS_SECRET_ACCESS_KEY ||
    process.env.S3_SECRET_ACCESS_KEY ||
    process.env.AWS_SECRET_ACCESS_KEY ||
    ''
  ).trim();
  const clinicalBucket = (
    process.env.EOS_CLINICAL_BUCKET ||
    process.env.S3_BUCKET ||
    process.env.AWS_S3_BUCKET ||
    ''
  ).trim();
  const backupBucket = (process.env.EOS_BACKUP_BUCKET || '').trim();
  const forcePathStyle =
    provider === 'eos' ||
    process.env.S3_FORCE_PATH_STYLE === 'true' ||
    Boolean(endpoint);

  return {
    provider,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    clinicalBucket,
    backupBucket,
    forcePathStyle
  };
}

function getS3Client() {
  if (testClientOverride) {
    return testClientOverride;
  }

  const cfg = getStorageConfig();
  if (!cfg.accessKeyId || !cfg.secretAccessKey) {
    throw new Error('Object storage credentials (EOS_ACCESS_KEY_ID / EOS_SECRET_ACCESS_KEY) are not configured');
  }

  const signature = JSON.stringify([
    cfg.provider,
    cfg.endpoint,
    cfg.region,
    cfg.accessKeyId,
    cfg.forcePathStyle
  ]);

  if (cachedClient && cachedConfigSignature === signature) {
    return cachedClient;
  }

  const clientConfig = {
    region: cfg.region,
    forcePathStyle: cfg.forcePathStyle,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey
    }
  };

  if (cfg.endpoint) {
    clientConfig.endpoint = cfg.endpoint;
  }

  cachedClient = new S3Client(clientConfig);
  cachedConfigSignature = signature;
  return cachedClient;
}

function setS3ClientForTest(client) {
  testClientOverride = client || null;
}

function clearS3ClientCache() {
  cachedClient = null;
  cachedConfigSignature = '';
}

function sanitizeSegment(value, fallback = 'general') {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 64);
}

function sanitizeFilename(filename) {
  const base = path.basename(String(filename || 'file').replace(/\\/g, '/'));
  const ext = path.extname(base).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
  const stem = path.basename(base, path.extname(base))
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
  const finalStem = stem || 'file';
  return `${finalStem}${ext}`.toLowerCase();
}

function isValidStorageKey(key) {
  if (!key || typeof key !== 'string') return false;
  if (key.length > 512) return false;
  if (key.includes('\0') || key.includes('\\')) return false;
  if (key.startsWith('/')) return false;
  if (!key.startsWith('tenants/')) return false;
  const parts = key.split('/');
  if (parts.length < 3) return false;
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
  }
  return true;
}

function assertValidStorageKey(key) {
  if (!isValidStorageKey(key)) {
    const err = new Error('Invalid object storage key format');
    err.statusCode = 400;
    throw err;
  }
}

function parseHospitalIdFromKey(key) {
  if (!isValidStorageKey(key)) return null;
  const parts = key.split('/');
  return parts[1] || null;
}

function buildTenantKey({ hospitalId, category = 'general', filename = 'file', date = new Date() }) {
  const safeHospitalId = sanitizeSegment(hospitalId ? String(hospitalId) : 'shared', 'shared');
  const safeCategory = sanitizeSegment(category, 'general');
  const dt = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const yyyy = String(dt.getUTCFullYear());
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const uuid = crypto.randomUUID();
  const safeName = sanitizeFilename(filename);
  return `tenants/${safeHospitalId}/${safeCategory}/${yyyy}/${mm}/${uuid}-${safeName}`;
}

function buildAuthenticatedFileUrl(key) {
  assertValidStorageKey(key);
  return `/api/files/view?key=${encodeURIComponent(key)}`;
}

function getKnownBuckets(extraBuckets = []) {
  const cfg = getStorageConfig();
  return new Set(
    [cfg.clinicalBucket, cfg.backupBucket, ...(Array.isArray(extraBuckets) ? extraBuckets : [])]
      .filter((b) => typeof b === 'string' && b.trim())
      .map((b) => b.trim())
  );
}

function isConfiguredObjectHost(hostname) {
  if (!hostname) return false;
  const lower = hostname.toLowerCase();
  if (
    lower === 'in-south1-objectstore.e2enetworks.net' ||
    lower === 'objectstore.e2enetworks.net' ||
    lower.endsWith('.e2enetworks.net')
  ) {
    return true;
  }
  const cfg = getStorageConfig();
  if (cfg.endpoint) {
    try {
      const endpointHost = new URL(cfg.endpoint).hostname.toLowerCase();
      if (lower === endpointHost || lower.endsWith(`.${endpointHost}`)) {
        return true;
      }
    } catch {
      // Ignore malformed env endpoint
    }
  }
  return false;
}

function extractStorageKey(input, options = {}) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('tenants/')) {
    return isValidStorageKey(trimmed) ? trimmed : null;
  }

  if (trimmed.startsWith('/api/files/view') || trimmed.startsWith('api/files/view')) {
    try {
      const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
      const parsed = new URL(normalized, 'http://localhost');
      const key = parsed.searchParams.get('key');
      return key && isValidStorageKey(key) ? key : null;
    } catch {
      return null;
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname === '/api/files/view' || parsed.pathname.endsWith('/api/files/view')) {
        const key = parsed.searchParams.get('key');
        return key && isValidStorageKey(key) ? key : null;
      }

      const rawPath = parsed.pathname.replace(/^\/+/, '');
      if (rawPath.startsWith('tenants/') && isValidStorageKey(rawPath)) {
        // Virtual-hosted style: <bucket>.endpoint/tenants/...
        if (isConfiguredObjectHost(parsed.hostname) || options.allowAnyHostPath) {
          return rawPath;
        }
      }

      // Path-style: endpoint/<bucket>/tenants/...
      const slashIdx = rawPath.indexOf('/');
      if (slashIdx > 0) {
        const maybeBucket = rawPath.slice(0, slashIdx);
        const maybeKey = rawPath.slice(slashIdx + 1);
        const knownBuckets = getKnownBuckets(options.buckets);
        if (
          maybeKey.startsWith('tenants/') &&
          isValidStorageKey(maybeKey) &&
          (knownBuckets.has(maybeBucket) || isConfiguredObjectHost(parsed.hostname))
        ) {
          return maybeKey;
        }
      }
    } catch {
      return null;
    }
  }

  return null;
}

function resolveBucket(bucketOverride) {
  const cfg = getStorageConfig();
  const bucket = (bucketOverride || cfg.clinicalBucket || '').trim();
  if (!bucket) {
    throw new Error('Object storage bucket (EOS_CLINICAL_BUCKET) is not configured');
  }
  return bucket;
}

function normalizeMetadata(metadata = {}) {
  const out = {};
  if (!metadata || typeof metadata !== 'object') return out;
  for (const [k, v] of Object.entries(metadata)) {
    if (v === undefined || v === null) continue;
    const cleanKey = String(k).toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64);
    if (!cleanKey) continue;
    out[cleanKey] = String(v).replace(/[\r\n]+/g, ' ').slice(0, 256);
  }
  return out;
}

async function uploadFile({ buffer, stream, key, contentType, metadata = {}, bucket }) {
  assertValidStorageKey(key);
  const body = buffer !== undefined && buffer !== null ? buffer : stream;
  if (!body) {
    throw new Error('uploadFile requires buffer or stream');
  }

  const targetBucket = resolveBucket(bucket);
  const client = getS3Client();
  const command = new PutObjectCommand({
    Bucket: targetBucket,
    Key: key,
    Body: body,
    ContentType: contentType || 'application/octet-stream',
    Metadata: normalizeMetadata(metadata)
  });

  const result = await client.send(command);
  return {
    key,
    bucket: targetBucket,
    provider: getProvider(),
    etag: result?.ETag || null,
    url: buildAuthenticatedFileUrl(key)
  };
}

async function bodyToBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body.transformToByteArray === 'function') {
    const arr = await body.transformToByteArray();
    return Buffer.from(arr);
  }
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function getFileBuffer(key, options = {}) {
  assertValidStorageKey(key);
  const targetBucket = resolveBucket(options.bucket);
  const client = getS3Client();
  const response = await client.send(
    new GetObjectCommand({
      Bucket: targetBucket,
      Key: key
    })
  );
  return bodyToBuffer(response.Body);
}

async function getFileStream(key, options = {}) {
  assertValidStorageKey(key);
  const targetBucket = resolveBucket(options.bucket);
  const client = getS3Client();
  const response = await client.send(
    new GetObjectCommand({
      Bucket: targetBucket,
      Key: key
    })
  );

  let stream = response.Body;
  if (Buffer.isBuffer(stream) || stream instanceof Uint8Array) {
    stream = Readable.from(Buffer.from(stream));
  }

  return {
    stream,
    contentType: response.ContentType || 'application/octet-stream',
    contentLength: typeof response.ContentLength === 'number' ? response.ContentLength : undefined,
    etag: response.ETag || null,
    metadata: response.Metadata || {}
  };
}

async function deleteFile(key, options = {}) {
  assertValidStorageKey(key);
  const targetBucket = resolveBucket(options.bucket);
  const client = getS3Client();
  await client.send(
    new DeleteObjectCommand({
      Bucket: targetBucket,
      Key: key
    })
  );
  return { deleted: true, key, bucket: targetBucket };
}

async function headFile(key, options = {}) {
  assertValidStorageKey(key);
  const targetBucket = resolveBucket(options.bucket);
  const client = getS3Client();
  try {
    const response = await client.send(
      new HeadObjectCommand({
        Bucket: targetBucket,
        Key: key
      })
    );
    return {
      exists: true,
      key,
      bucket: targetBucket,
      contentType: response.ContentType || 'application/octet-stream',
      contentLength: typeof response.ContentLength === 'number' ? response.ContentLength : undefined,
      etag: response.ETag || null,
      lastModified: response.LastModified || null,
      metadata: response.Metadata || {}
    };
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === 'NotFound' || err?.Code === 'NotFound') {
      return { exists: false, key, bucket: targetBucket };
    }
    throw err;
  }
}

async function getPresignedGetUrl(key, expiresInSeconds = DEFAULT_PRESIGN_TTL_SECONDS, options = {}) {
  assertValidStorageKey(key);
  const targetBucket = resolveBucket(options.bucket);
  const client = getS3Client();
  const parsedTtl = Number(expiresInSeconds);
  const ttl = Number.isFinite(parsedTtl) && parsedTtl > 0 ? Math.min(Math.floor(parsedTtl), 3600) : DEFAULT_PRESIGN_TTL_SECONDS;

  const commandInput = {
    Bucket: targetBucket,
    Key: key
  };
  if (options.responseContentDisposition) {
    commandInput.ResponseContentDisposition = options.responseContentDisposition;
  }
  if (options.responseContentType) {
    commandInput.ResponseContentType = options.responseContentType;
  }

  return getSignedUrl(client, new GetObjectCommand(commandInput), { expiresIn: ttl });
}

module.exports = {
  getProvider,
  isObjectStorageEnabled,
  getStorageConfig,
  getS3Client,
  setS3ClientForTest,
  clearS3ClientCache,
  sanitizeSegment,
  sanitizeFilename,
  isValidStorageKey,
  assertValidStorageKey,
  parseHospitalIdFromKey,
  buildTenantKey,
  buildAuthenticatedFileUrl,
  isConfiguredObjectHost,
  extractStorageKey,
  uploadFile,
  getFileBuffer,
  getFileStream,
  deleteFile,
  headFile,
  getPresignedGetUrl
};
