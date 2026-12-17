const ImageKit = require('imagekit');
const fs = require('fs');
const path = require('path');
const objectStorage = require('../services/storage/objectStorage.service');

const isProduction = process.env.NODE_ENV === 'production';

let realImageKit = null;
if (
  process.env.IMAGEKIT_PUBLIC_KEY &&
  process.env.IMAGEKIT_PRIVATE_KEY &&
  process.env.IMAGEKIT_URL_ENDPOINTS
) {
  try {
    realImageKit = new ImageKit({
      publicKey: process.env.IMAGEKIT_PUBLIC_KEY,
      privateKey: process.env.IMAGEKIT_PRIVATE_KEY,
      urlEndpoint: process.env.IMAGEKIT_URL_ENDPOINTS
    });
  } catch (initErr) {
    console.error('[ImageKit] Initialization failed:', initErr.message);
  }
} else if (!objectStorage.isObjectStorageEnabled()) {
  if (isProduction) {
    console.error('🚨 [Storage Critical]: Neither Object Storage (EOS) nor ImageKit credentials are configured in production.');
  } else {
    console.warn('[Storage] Object Storage & ImageKit credentials missing — using local disk fallback in non-production environment.');
  }
}

function deriveCategoryFromOptions(options = {}) {
  if (options.category && typeof options.category === 'string') {
    return options.category;
  }
  const folder = String(options.folder || '').trim().replace(/^\/+|\/+$/g, '');
  if (!folder) return 'general';
  const last = folder.split('/').filter(Boolean).pop();
  return last || 'general';
}

function toUploadPayload(fileInput) {
  if (Buffer.isBuffer(fileInput)) {
    return { buffer: fileInput, size: fileInput.length };
  }
  if (fileInput instanceof Uint8Array) {
    const buf = Buffer.from(fileInput);
    return { buffer: buf, size: buf.length };
  }
  if (typeof fileInput === 'string') {
    const base64Data = fileInput.replace(/^data:[^;]+;base64,/i, '');
    const buf = Buffer.from(base64Data, 'base64');
    return { buffer: buf, size: buf.length };
  }
  if (fileInput && typeof fileInput.pipe === 'function') {
    return { stream: fileInput, size: 0 };
  }
  throw new Error('Unsupported upload file payload');
}

const localUploadFallback = async (options) => {
  try {
    const fileBuffer = options.file;
    const fileName = options.fileName || `file_${Date.now()}`;
    const uploadDir = path.join(__dirname, '../../uploads/patient-reports');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    const cleanName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(uploadDir, cleanName);
    let size = 0;
    if (Buffer.isBuffer(fileBuffer)) {
      await fs.promises.writeFile(filePath, fileBuffer);
      size = fileBuffer.length;
    } else if (typeof fileBuffer === 'string') {
      const base64Data = fileBuffer.replace(/^data:([A-Za-z-+/]+);base64,/, '');
      const buf = Buffer.from(base64Data, 'base64');
      await fs.promises.writeFile(filePath, buf);
      size = buf.length;
    }
    return {
      url: `/api/patients/reports/${encodeURIComponent(cleanName)}`,
      fileId: `local_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
      storageKey: cleanName,
      storageProvider: 'local',
      size,
      name: cleanName
    };
  } catch (err) {
    console.error('[Storage Local Fallback Error]:', err.message);
    throw err;
  }
};

const imagekit = {
  upload: async (options = {}) => {
    if (objectStorage.isObjectStorageEnabled()) {
      const category = deriveCategoryFromOptions(options);
      const key =
        options.storageKey && objectStorage.isValidStorageKey(options.storageKey)
          ? options.storageKey
          : objectStorage.buildTenantKey({
              hospitalId: options.hospitalId,
              category,
              filename: options.fileName || `file_${Date.now()}`
            });

      const payload = toUploadPayload(options.file);
      const uploaded = await objectStorage.uploadFile({
        buffer: payload.buffer,
        stream: payload.stream,
        key,
        contentType: options.contentType || options.mimeType || 'application/octet-stream',
        metadata: {
          hospitalId: options.hospitalId ? String(options.hospitalId) : 'shared',
          category,
          ...(options.metadata || {})
        },
        bucket: options.bucket
      });

      return {
        url: uploaded.url,
        fileId: uploaded.key,
        storageKey: uploaded.key,
        storageProvider: uploaded.provider,
        etag: uploaded.etag,
        size: payload.size,
        name: path.basename(uploaded.key)
      };
    }

    if (realImageKit) {
      try {
        const res = await realImageKit.upload(options);
        return {
          ...res,
          storageKey: res.fileId || null,
          storageProvider: 'imagekit'
        };
      } catch (netErr) {
        if (isProduction) {
          console.error('🚨 [ImageKit Upload Failure]: Cloud upload failed in production:', netErr.message);
          throw new Error(
            `Cloud storage upload failed: ${netErr.message || 'ImageKit network error'}. Request aborted to prevent ephemeral data loss.`
          );
        }
        console.warn('[ImageKit] Cloud upload failed, falling back to local disk (dev mode):', netErr.message);
        return await localUploadFallback(options);
      }
    }

    if (isProduction) {
      throw new Error(
        'Cloud file storage (EOS/ImageKit) is not configured in production. Ephemeral disk storage is disabled to prevent permanent patient data loss.'
      );
    }
    return await localUploadFallback(options);
  },

  deleteFile: async (fileId) => {
    if (!fileId || typeof fileId !== 'string') {
      return { success: true };
    }

    const eosKey = objectStorage.extractStorageKey(fileId);
    if (eosKey) {
      try {
        await objectStorage.deleteFile(eosKey);
        return { success: true, deleted: true, provider: objectStorage.getProvider(), key: eosKey };
      } catch (err) {
        console.error('[Storage] EOS deleteFile failed:', err.message);
        throw err;
      }
    }

    if (fileId.startsWith('local_')) {
      return { success: true, provider: 'local' };
    }

    if (realImageKit) {
      try {
        return await realImageKit.deleteFile(fileId);
      } catch (e) {
        return { success: true };
      }
    }

    return { success: true };
  }
};

module.exports = imagekit;
