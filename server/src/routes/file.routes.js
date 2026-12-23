const path = require('path');
const express = require('express');
const { verifyToken } = require('../middleware/auth.middleware');
const { resolveTenant, isPlatformAdminUser } = require('../middleware/tenantMiddleware');
const objectStorage = require('../services/storage/objectStorage.service');

const router = express.Router();

function resolveRequestHospitalId(req) {
  const raw = req.hospitalId || req.user?.hospitalId;
  if (!raw) return '';
  if (typeof raw === 'object') {
    return String(raw._id || raw.id || '').trim();
  }
  return String(raw).trim();
}

function normalizeDownloadFilename(key) {
  const base = path.basename(String(key || 'file'));
  return base.replace(/[\r\n"\\]/g, '_').slice(0, 120) || 'file';
}

async function handleViewFile(req, res) {
  try {
    const rawKey = typeof req.query?.key === 'string' ? req.query.key.trim() : '';
    const storageKey = objectStorage.extractStorageKey(rawKey) || rawKey;

    if (!objectStorage.isValidStorageKey(storageKey)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or missing file key'
      });
    }

    const keyHospitalId = objectStorage.parseHospitalIdFromKey(storageKey);
    if (!keyHospitalId) {
      return res.status(400).json({
        success: false,
        message: 'Malformed tenant storage key'
      });
    }

    if (!isPlatformAdminUser(req.user)) {
      const callerHospitalId = resolveRequestHospitalId(req);
      if (!callerHospitalId) {
        return res.status(403).json({
          success: false,
          message: 'Hospital tenant context is required'
        });
      }
      if (keyHospitalId !== callerHospitalId) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: file belongs to another hospital tenant'
        });
      }
    }

    if (!objectStorage.isObjectStorageEnabled() && !req.app?.locals?.allowTestObjectStorage) {
      return res.status(503).json({
        success: false,
        message: 'Object storage is not enabled on this server'
      });
    }

    const mode = String(req.query?.mode || '').trim().toLowerCase();
    const download = String(req.query?.download || '').trim() === '1' || String(req.query?.download || '').trim().toLowerCase() === 'true';
    const filename = normalizeDownloadFilename(storageKey);
    const disposition = `${download ? 'attachment' : 'inline'}; filename="${filename}"`;

    if (mode === 'stream') {
      const fileData = await objectStorage.getFileStream(storageKey);
      res.setHeader('Content-Type', fileData.contentType || 'application/octet-stream');
      if (fileData.contentLength !== undefined) {
        res.setHeader('Content-Length', String(fileData.contentLength));
      }
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.removeHeader('X-Frame-Options');
      if (fileData.stream && typeof fileData.stream.pipe === 'function') {
        fileData.stream.on('error', (streamErr) => {
          console.error('[Files View] Stream error:', streamErr.message);
          if (!res.headersSent) {
            res.status(500).json({ success: false, message: 'Failed to stream file' });
          } else {
            res.destroy(streamErr);
          }
        });
        return fileData.stream.pipe(res);
      }
      return res.status(500).json({ success: false, message: 'Invalid file stream' });
    }

    const presignedUrl = await objectStorage.getPresignedGetUrl(storageKey, 900, {
      responseContentDisposition: disposition
    });

    if (mode === 'json') {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        success: true,
        key: storageKey,
        url: presignedUrl,
        expiresInSeconds: 900
      });
    }

    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.removeHeader('X-Frame-Options');
    return res.redirect(302, presignedUrl);
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === 'NoSuchKey' || err?.name === 'NotFound' || err?.Code === 'NoSuchKey') {
      return res.status(404).json({
        success: false,
        message: 'File not found'
      });
    }
    if (err?.statusCode === 400) {
      return res.status(400).json({ success: false, message: err.message });
    }
    console.error('[Files View] Error serving object:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate file access URL'
    });
  }
}

function acceptQueryTokenIfMissing(req, res, next) {
  if (!req.headers.authorization && typeof req.query?.token === 'string' && req.query.token.trim()) {
    req.headers.authorization = `Bearer ${req.query.token.trim()}`;
  }
  next();
}

router.get('/view', acceptQueryTokenIfMissing, verifyToken, resolveTenant, handleViewFile);

router.handleViewFile = handleViewFile;
module.exports = router;
