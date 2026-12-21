const express = require('express');
const router = express.Router();
const multer = require('multer');
const { verifyToken } = require('../middleware/auth.middleware');
const { resolveTenant, isPlatformAdminUser } = require('../middleware/tenantMiddleware');
const { getTenantModels } = require('../db/tenantModels');
const imagekit = require('../utils/imagekit');
const Report = require('../models/report.model');
const AIUsageLog = require('../models/aiUsageLog.model');
const aiService = require('../services/ai/ai.service');
const aiWalletService = require('../services/ai/aiWallet.service');
const { validateMedia } = require('../services/ai/mediaValidator');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const hipAutoHook = require('../modules/abdmHip/hipAutoHook.service');
const objectStorage = require('../services/storage/objectStorage.service');

const dns = require('dns');
const net = require('net');

/**
 * Check if an IP address belongs to loopback, private, link-local, or cloud metadata ranges (SSRF Prevention)
 */
function isPrivateOrReservedIP(ip) {
  if (!ip || !net.isIP(ip)) return true;
  // Normalize IPv4-mapped IPv6
  if (ip.startsWith('::ffff:')) {
    ip = ip.substring(7);
  }
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    // 0.0.0.0/8 (Current network)
    if (parts[0] === 0) return true;
    // 10.0.0.0/8 (Private RFC 1918)
    if (parts[0] === 10) return true;
    // 100.64.0.0/10 (Carrier-grade NAT)
    if (parts[0] === 100 && (parts[1] >= 64 && parts[1] <= 127)) return true;
    // 127.0.0.0/8 (Loopback)
    if (parts[0] === 127) return true;
    // 169.254.0.0/16 (Link-local / Cloud metadata: 169.254.169.254)
    if (parts[0] === 169 && parts[1] === 254) return true;
    // 172.16.0.0/12 (Private RFC 1918)
    if (parts[0] === 172 && (parts[1] >= 16 && parts[1] <= 31)) return true;
    // 192.0.0.0/24, 192.0.2.0/24 (Test / Reserved)
    if (parts[0] === 192 && parts[1] === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    // 192.168.0.0/16 (Private RFC 1918)
    if (parts[0] === 192 && parts[1] === 168) return true;
    // 198.18.0.0/15 (Benchmarking)
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
    // 198.51.100.0/24, 203.0.113.0/24 (Documentation)
    if ((parts[0] === 198 && parts[1] === 51 && parts[2] === 100) ||
        (parts[0] === 203 && parts[1] === 0 && parts[2] === 113)) return true;
    // 224.0.0.0/4 (Multicast), 240.0.0.0/4 (Reserved)
    if (parts[0] >= 224) return true;
    // Broadcast
    if (ip === '255.255.255.255') return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true; // Loopback/unspecified
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // Link-local
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // Unique local
    return false;
  }
  return true;
}

/**
 * Check if destination hostname is on the approved external storage allowlist
 */
function isAllowedRemoteHost(hostname) {
  if (!hostname) return false;
  const lowerHost = hostname.toLowerCase();

  // 1. ImageKit official storage CDN
  if (lowerHost === 'ik.imagekit.io' || lowerHost.endsWith('.imagekit.io')) return true;

  // 2. E2E Object Storage (EOS)
  if (objectStorage.isConfiguredObjectHost(lowerHost)) return true;

  // 3. AWS S3 / CloudFront
  if (lowerHost.endsWith('.amazonaws.com') || lowerHost.endsWith('.cloudfront.net')) return true;

  // 3. User configured allowed report domains (from environment)
  const envDomains = (process.env.ALLOWED_REPORT_DOMAINS || '')
    .split(',')
    .map(d => d.trim().toLowerCase())
    .filter(Boolean);
  if (envDomains.some(d => lowerHost === d || lowerHost.endsWith('.' + d))) {
    return true;
  }

  // 4. Configured ImageKit endpoint from environment
  if (process.env.IMAGEKIT_URL_ENDPOINTS) {
    try {
      const parsedIK = new URL(process.env.IMAGEKIT_URL_ENDPOINTS);
      if (lowerHost === parsedIK.hostname.toLowerCase()) return true;
    } catch (_) {}
  }

  return false;
}

/**
 * Safely validate and fetch remote HTTPS URL with DNS rebinding and SSRF protection
 */
async function validateAndFetchRemoteUrl(urlStr) {
  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr);
  } catch (err) {
    throw new Error('Invalid URL format');
  }

  // Strictly enforce HTTPS
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('Access denied: Only secure HTTPS URLs are permitted for remote report retrieval');
  }

  const hostname = parsedUrl.hostname;
  if (!isAllowedRemoteHost(hostname)) {
    throw new Error(`Access denied: Destination host "${hostname}" is not on the permitted storage allowlist`);
  }

  // Resolve DNS to verify all destination IPs (prevents DNS rebinding and internal network scanning)
  const resolved = await dns.promises.lookup(hostname, { all: true });
  if (!resolved || resolved.length === 0) {
    throw new Error(`Unable to resolve destination host: ${hostname}`);
  }

  for (const record of resolved) {
    if (isPrivateOrReservedIP(record.address)) {
      throw new Error(`Access denied: Destination address ${record.address} resolves to a restricted network range`);
    }
  }

  // Fetch with axios: strictly disable redirects and impose size/time limits
  const response = await axios.get(urlStr, {
    responseType: 'arraybuffer',
    timeout: 15000,
    maxRedirects: 0, // Prevent redirect-based SSRF
    maxContentLength: 15 * 1024 * 1024 // 15 MB limit
  });

  return Buffer.from(response.data);
}

/**
 * Safely resolve local report files strictly confined within the uploads directory
 */
async function resolveLocalReportFile(fileUrl) {
  const safeUploadsDir = path.resolve(__dirname, '../../uploads/patient-reports');

  let filename = null;
  const reportsMatch = fileUrl.match(/\/api\/patients\/reports\/([^?#]+)/);
  const uploadsMatch = fileUrl.match(/\/uploads\/patient-reports\/([^?#]+)/);

  if (reportsMatch) {
    filename = decodeURIComponent(reportsMatch[1]);
  } else if (uploadsMatch) {
    filename = decodeURIComponent(uploadsMatch[1]);
  } else if (!fileUrl.includes('/') && !fileUrl.includes('\\') && !fileUrl.startsWith('.')) {
    filename = fileUrl;
  }

  if (!filename) {
    return null;
  }

  const safeFilename = path.basename(filename);
  const candidate = path.resolve(safeUploadsDir, safeFilename);

  // Path traversal check
  if (!candidate.startsWith(safeUploadsDir) || safeFilename.includes('..') || safeFilename !== filename) {
    throw new Error('Access denied: Invalid local file path');
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return await fs.promises.readFile(candidate);
  }

  return null;
}

/**
 * Universal file buffer fetcher: handles base64 data URIs, safe local disk files,
 * and allowlisted remote HTTPS URLs with strict SSRF controls.
 */
async function fetchFileBuffer(fileUrl) {
  if (!fileUrl || typeof fileUrl !== 'string') {
    throw new Error('File URL string is required');
  }

  const cleanUrl = fileUrl.trim();

  // Case 1: Base64 data URL
  if (cleanUrl.startsWith('data:')) {
    const base64Index = cleanUrl.indexOf(';base64,');
    if (base64Index !== -1) {
      return Buffer.from(cleanUrl.substring(base64Index + 8), 'base64');
    }
    const commaIndex = cleanUrl.indexOf(',');
    return Buffer.from(cleanUrl.substring(commaIndex + 1), 'base64');
  }

  // Case 1b: Private E2E Object Storage (EOS) key, /api/files/view?key=..., or EOS URL
  const eosKey = objectStorage.extractStorageKey(cleanUrl);
  if (eosKey) {
    return await objectStorage.getFileBuffer(eosKey);
  }

  // Case 2: Remote HTTPS URL with SSRF Protection
  if (cleanUrl.startsWith('http://') || cleanUrl.startsWith('https://')) {
    return await validateAndFetchRemoteUrl(cleanUrl);
  }

  // Case 3: Confined local report file
  const localBuffer = await resolveLocalReportFile(cleanUrl);
  if (localBuffer) {
    return localBuffer;
  }

  throw new Error(`Report file not found or inaccessible: ${cleanUrl}`);
}

/**
 * Extract page-numbered plain text from a selectable-text PDF using pdf-parse (zero AI credit cost)
 */
async function extractPdfTextWithPages(buffer) {
  if (!buffer || !Buffer.isBuffer(buffer)) return '';
  try {
    const pdfParse = require('pdf-parse');
    let pageNum = 0;
    const parsed = await pdfParse(buffer, {
      pagerender: (pageData) => pageData.getTextContent().then((tc) => {
        pageNum += 1;
        let lastY = null;
        let text = '';
        for (const item of (tc.items || [])) {
          const y = Array.isArray(item.transform) ? item.transform[5] : null;
          if (lastY === null || lastY === y) {
            text += (item.str || '') + ' ';
          } else {
            text += '\n' + (item.str || '') + ' ';
          }
          lastY = y;
        }
        return `\n<<<PAGE:${pageNum}>>>\n` + text.trim();
      })
    });
    return String(parsed?.text || '').replace(/\n{3,}/g, '\n\n').trim();
  } catch (err) {
    console.warn('[PDF Text Extract Warning]:', err.message);
    return '';
  }
}

/**
 * Convert structured AI summary JSON into searchable plain text
 */
function buildSummarySearchText(summary, reportBasedSuggestions = []) {
  if (!summary) return '';
  if (typeof summary === 'string') return summary.trim();
  const lines = [];
  if (summary.ReportType || summary.ContentType) {
    lines.push(`Report Type: ${summary.ReportType || summary.ContentType}`);
  }
  if (summary.OverallSummary) lines.push(`Summary: ${summary.OverallSummary}`);
  if (Array.isArray(summary.ImportantFindings)) {
    summary.ImportantFindings.forEach((f) => lines.push(`Finding: ${typeof f === 'string' ? f : JSON.stringify(f)}`));
  }
  if (Array.isArray(summary.AbnormalValues)) {
    summary.AbnormalValues.forEach((a) => {
      if (a && typeof a === 'object') {
        const valUnit = [a.value, a.unit].filter(Boolean).join(' ');
        const refPart = a.referenceRange || a.refRange || a.interpretation || '';
        const statusPart = a.status || a.severity || '';
        lines.push(`${a.parameter || a.name || 'Parameter'}: ${valUnit} ${refPart ? `(Ref: ${refPart})` : ''} ${statusPart}`.replace(/\s+/g, ' ').trim());
      } else if (a) {
        lines.push(String(a));
      }
    });
  }
  if (Array.isArray(summary.VisibleObservations)) {
    summary.VisibleObservations.forEach((o) => lines.push(`Observation: ${o}`));
  }
  if (Array.isArray(reportBasedSuggestions)) {
    reportBasedSuggestions.forEach((s) => {
      if (s && typeof s === 'object') {
        lines.push([s.finding, s.suggestedStep, s.why].filter(Boolean).join(' - '));
      }
    });
  }
  return lines.filter(Boolean).join('\n').trim();
}

/**
 * Convert structured Medical365 LMS LabReport document into searchable clinical lines
 */
function buildLabReportSearchText(labRep) {
  if (!labRep) return '';
  const lines = [];
  if (labRep.reportNumber) lines.push(`Report Number: ${labRep.reportNumber}`);
  if (labRep.orderNumber) lines.push(`Order Number: ${labRep.orderNumber}`);
  if (labRep.department) lines.push(`Department: ${labRep.department}`);
  (labRep.tests || []).forEach((t) => {
    lines.push(`Test Panel: ${[t.testName, t.testCode].filter(Boolean).join(' ')}`);
    (t.parameters || []).forEach((p) => {
      lines.push(
        `${p.parameterName || ''} ${p.parameterCode ? '(' + p.parameterCode + ')' : ''}: ${p.enteredValue ?? ''} ${p.unit || ''} [Ref: ${p.referenceRangeText || ''}] ${p.abnormalFlag || ''}`
          .replace(/\s+/g, ' ')
          .trim()
      );
    });
    if (t.overallRemarks) lines.push(`Bench Remarks: ${t.overallRemarks}`);
    if (t.clinicalNotes) lines.push(`Test Clinical Notes: ${t.clinicalNotes}`);
  });
  if (labRep.overallInterpretation) lines.push(`Interpretation: ${labRep.overallInterpretation}`);
  if (labRep.clinicalNotes && labRep.clinicalNotes !== labRep.overallInterpretation) {
    lines.push(`Clinical Notes: ${labRep.clinicalNotes}`);
  }
  if (labRep.qualityNotes) lines.push(`Quality Notes: ${labRep.qualityNotes}`);
  return lines.filter(Boolean).join('\n').trim();
}

/**
 * Cache extracted document text or AI summary onto Report & Patient profile documents
 */
async function cacheSearchableReportContent({ hospitalId, patientId, fileUrl, extractedText = '', aiSummaryText = '' }) {
  try {
    if (!fileUrl) return;
    const setPayload = {};
    if (extractedText && extractedText.trim()) setPayload.extractedText = extractedText.trim();
    if (aiSummaryText && aiSummaryText.trim()) setPayload.aiSummaryText = aiSummaryText.trim();
    if (Object.keys(setPayload).length === 0) return;

    const reportQuery = { url: fileUrl };
    if (hospitalId) reportQuery.hospitalId = hospitalId;
    await Report.updateMany(reportQuery, { $set: setPayload }).catch(() => {});

    if (patientId) {
      const User = require('../models/user.model');
      const mongoose = require('mongoose');
      const isObjId = mongoose.Types.ObjectId.isValid(patientId) && String(patientId).length === 24;
      const uQuery = {
        ...(isObjId ? { _id: patientId } : { $or: [{ patientId }, { mrn: patientId }] }),
        ...(hospitalId ? { hospitalId } : {})
      };
      const uDoc = await User.findOne(uQuery);
      if (uDoc?.fertilityProfile) {
        let modified = false;
        ['documents', 'previousReports', 'reports'].forEach((bucket) => {
          if (Array.isArray(uDoc.fertilityProfile[bucket])) {
            uDoc.fertilityProfile[bucket].forEach((entry) => {
              const entryUrl = entry?.url || entry?.fileUrl || '';
              if (entryUrl === fileUrl || (entryUrl && fileUrl.includes(entryUrl))) {
                if (setPayload.extractedText && !entry.extractedText) {
                  entry.extractedText = setPayload.extractedText;
                  modified = true;
                }
                if (setPayload.aiSummaryText) {
                  entry.aiSummaryText = setPayload.aiSummaryText;
                  modified = true;
                }
              }
            });
          }
        });
        if (modified) {
          uDoc.markModified('fertilityProfile');
          await uDoc.save().catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn('[Cache Searchable Report Content Warning]:', err.message);
  }
}

/**
 * Search keyword across page-marked text and return contextual snippets with page numbers
 */
function findMatchesInText(fullText, keyword, defaultSource = 'Report Content', maxMatches = 5) {
  if (!fullText || !keyword) return [];
  const rawKw = String(keyword).trim();
  if (!rawKw) return [];

  const lowerKw = rawKw.toLowerCase();
  const terms = lowerKw.split(/\s+/).filter(Boolean);

  // Parse page blocks split by <<<PAGE:N>>> markers
  const pageRegex = /<<<PAGE:(\d+)>>>/g;
  const pages = [];
  let lastIndex = 0;
  let currentPage = 1;
  let match;

  while ((match = pageRegex.exec(fullText)) !== null) {
    const slice = fullText.slice(lastIndex, match.index).trim();
    if (slice) pages.push({ pageNumber: currentPage, text: slice });
    currentPage = Number(match[1]) || 1;
    lastIndex = match.index + match[0].length;
  }
  const tail = fullText.slice(lastIndex).trim();
  if (tail) pages.push({ pageNumber: currentPage, text: tail });
  if (pages.length === 0) pages.push({ pageNumber: 1, text: fullText });

  const hits = [];
  const seenSnippets = new Set();

  for (const page of pages) {
    const lines = page.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineLower = line.toLowerCase();

      const exactIdx = lineLower.indexOf(lowerKw);
      const multiTermMatch = terms.length > 1 && terms.every((t) => lineLower.includes(t));
      if (exactIdx === -1 && !multiTermMatch) continue;

      let snippet = line;
      if (snippet.length > 150) {
        const focusIdx = exactIdx !== -1 ? exactIdx : Math.max(0, lineLower.indexOf(terms[0]));
        const start = Math.max(0, focusIdx - 55);
        const end = Math.min(snippet.length, focusIdx + lowerKw.length + 75);
        snippet = (start > 0 ? '...' : '') + snippet.substring(start, end).trim() + (end < line.length ? '...' : '');
      } else if (snippet.length < 28 && (lines[i - 1] || lines[i + 1])) {
        snippet = [lines[i - 1], line, lines[i + 1]].filter(Boolean).join(' • ');
        if (snippet.length > 150) snippet = snippet.substring(0, 147) + '...';
      }

      const dedupeKey = `${page.pageNumber}_${snippet.toLowerCase()}`;
      if (seenSnippets.has(dedupeKey)) continue;
      seenSnippets.add(dedupeKey);

      hits.push({
        pageNumber: page.pageNumber,
        match: snippet,
        matchSource: defaultSource
      });

      if (hits.length >= maxMatches) return hits;
    }
  }

  return hits;
}

// Configure Multer for memory storage (Required for ImageKit)
const SUPPORTED_UPLOAD_TYPES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'
];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024, // 20MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Only images and PDFs are allowed for reports!'), false);
    }
  }
});

// Route: POST /api/reports/upload
router.post('/upload', verifyToken, resolveTenant, upload.single('reportFile'), async (req, res) => {
  try {
    const file = req.file;
    let { appointmentId, patientId, category, reportName, notes } = req.body;
    const hospitalId = req.hospitalId || req.user?.hospitalId || null;
    const isPlatformAdmin = isPlatformAdminUser(req.user);

    if (!isPlatformAdmin && !hospitalId) {
      return res.status(403).json({ success: false, message: "Hospital context required." });
    }

    if (!file) {
      return res.status(400).json({ success: false, message: "No report file uploaded." });
    }

    const validateFileType = require('../utils/validateFileType');
    const typeErr = await validateFileType(file, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
    if (typeErr) {
      return res.status(400).json({ success: false, message: typeErr });
    }

    const Appointment = require('../models/appointment.model');
    const User = require('../models/user.model');
    const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
    const TenantAppointment = tenantModels?.Appointment || null;
    const TenantUser = tenantModels?.User || null;
    const hospScope = hospitalId ? { hospitalId } : {};

    let appt = null;
    let targetPatientId = patientId;

    if (appointmentId) {
      appt = TenantAppointment
        ? await TenantAppointment.findOne({ _id: appointmentId, ...hospScope })
        : null;
      if (!appt) {
        appt = await Appointment.findOne({ _id: appointmentId, ...hospScope });
      }
      if (!appt) {
        return res.status(404).json({ success: false, message: "Appointment not found in your hospital." });
      }
      if (appt.userId) {
        targetPatientId = appt.userId;
      }
    } else if (patientId) {
      const patientDoc = (TenantUser ? await TenantUser.findOne({ _id: patientId, ...hospScope }).select('_id').lean() : null)
        || await User.findOne({ _id: patientId, ...hospScope }).select('_id').lean();
      if (!patientDoc) {
        return res.status(404).json({ success: false, message: "Patient not found in your hospital." });
      }
      appt = TenantAppointment
        ? await TenantAppointment.findOne({ userId: patientId, ...hospScope }).sort({ createdAt: -1 })
        : null;
      if (!appt) {
        appt = await Appointment.findOne({ userId: patientId, ...hospScope }).sort({ createdAt: -1 });
      }
      if (appt) {
        appointmentId = appt._id;
      }
    }

    if ((req.user?.role || '').toString().toLowerCase() === 'patient') {
      const selfId = String(req.user?._id || req.user?.id || '');
      const ownerId = String(targetPatientId || appt?.userId || '');
      if (!ownerId || ownerId !== selfId) {
        return res.status(403).json({ success: false, message: "Access denied: Cannot upload report for another patient." });
      }
    }

    if (!appointmentId && !patientId) {
      return res.status(400).json({ success: false, message: "appointmentId or patientId is required in the request body." });
    }

    // Determine uploader role based on user context
    let uploaderRole = 'Staff';
    if (req.user && req.user.role) {
      const roleStr = (req.user._roleData?.name || req.user.role).toString().toLowerCase();
      if (roleStr.includes('doctor')) {
        uploaderRole = 'Doctor';
      } else if (roleStr.includes('nurse') || roleStr.includes('staffnurse') || roleStr.includes('headnurse')) {
        uploaderRole = 'Nurse';
      } else if (roleStr.includes('reception')) {
        uploaderRole = 'Receptionist';
      } else if (roleStr.includes('admin')) {
        uploaderRole = 'Admin';
      }
    }

    const userContext = {
      userId: req.user?._id,
      userName: req.user?.name || req.user?.username || (uploaderRole + ' Staff'),
      userRole: uploaderRole.toLowerCase(),
      hospitalId: (appt && appt.hospitalId) ? appt.hospitalId : hospitalId,
      patientId: targetPatientId || (appt ? appt.userId : null)
    };

    const uniqueTag = targetPatientId || appointmentId || 'pt';
    const safeOriginalName = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    const result = await imagekit.upload({
      file: file.buffer,
      fileName: `report_${uniqueTag}_${Date.now()}_${safeOriginalName}`,
      folder: "/appointment-reports",
      hospitalId: userContext.hospitalId,
      category: category || 'reports',
      contentType: file.mimetype,
      tags: ['appointment_report', file.mimetype]
    });

    // 1. Free selectable-text PDF extraction (works even without AI credits)
    let extractedText = "";
    if (file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname || '')) {
      extractedText = await extractPdfTextWithPages(file.buffer);
    }

    // 2. Fallback to Gemini OCR only for scanned PDFs or images when hospital has AI budget
    if ((!extractedText || extractedText.replace(/<<<PAGE:\d+>>>/g, '').trim().length < 20) && userContext.hospitalId) {
      const balanceCheck = await aiWalletService.checkBalance(userContext.hospitalId);
      if (balanceCheck.allowed) {
        try {
          extractedText = await aiService.extractReportText(file.buffer.toString('base64'), file.mimetype || 'application/pdf', userContext);
        } catch (ocrErr) {
          console.error('[OCR Extraction Error]:', ocrErr.message);
        }
      } else {
        console.warn(`[Report Upload OCR] AI Credits exhausted for hospital ${userContext.hospitalId}. Skipping auto-OCR.`);
      }
    }

    const newReport = new Report({
      appointmentId: appointmentId || undefined,
      patientId: targetPatientId || undefined,
      category: category || 'LAB_REPORT',
      notes: notes || '',
      fileName: reportName || file.originalname,
      url: result.url,
      fileId: result.fileId,
      storageKey: result.storageKey,
      storageProvider: result.storageProvider,
      mimeType: file.mimetype,
      size: result.size,
      uploadedByRole: uploaderRole,
      hospitalId: userContext.hospitalId,
      uploadedAt: new Date(),
      extractedText: extractedText
    });

    await newReport.save();

    if (targetPatientId || appt?.clinicPatientId || appt?.userId) {
      const resolvedPatientId = appt?.clinicPatientId || targetPatientId || appt?.userId;
      const resolvedPatientModel = appt?.clinicPatientId ? 'ClinicPatient' : 'User';
      if (resolvedPatientId && (newReport.hospitalId || userContext.hospitalId)) {
        void hipAutoHook.onClinicalDocumentUploaded({
          hospitalId: newReport.hospitalId || userContext.hospitalId,
          sourceModel: 'Report',
          sourceRecordId: newReport._id,
          patientId: resolvedPatientId,
          patientModel: resolvedPatientModel,
          recordDate: newReport.uploadedAt || new Date(),
          hiType: newReport.category?.toLowerCase().includes('lab') ? 'DiagnosticReport' : 'HealthDocumentRecord',
        }).catch(() => {});
      }
    }

    // Auto-sync to Patient User profile and Appointment prescriptions
    try {
      if (appt) {
        if (!Array.isArray(appt.prescriptions)) appt.prescriptions = [];
        appt.prescriptions.push({
          type: 'lab_report',
          name: reportName || file.originalname || 'Medical Report',
          url: result.url,
          fileId: result.fileId,
          uploadedAt: new Date()
        });
        await appt.save();
      }

      let userDoc = null;
      const effectiveHospScope = (hospitalId || appt?.hospitalId) ? { hospitalId: hospitalId || appt.hospitalId } : {};
      if (targetPatientId) {
        userDoc = (TenantUser ? await TenantUser.findOne({ _id: targetPatientId, ...effectiveHospScope }) : null)
          || await User.findOne({ _id: targetPatientId, ...effectiveHospScope });
      }
      if (!userDoc && appt?.userId) {
        userDoc = (TenantUser ? await TenantUser.findOne({ _id: appt.userId, ...effectiveHospScope }) : null)
          || await User.findOne({ _id: appt.userId, ...effectiveHospScope });
      }
      if (!userDoc && appt && (appt.patientName || appt.patientPhone)) {
        const contactFilter = {
          ...effectiveHospScope,
          $or: [
            ...(appt.patientPhone ? [{ phone: appt.patientPhone }] : []),
            ...(appt.patientName ? [{ name: appt.patientName }] : [])
          ]
        };
        if (contactFilter.$or.length > 0) {
          userDoc = (TenantUser ? await TenantUser.findOne(contactFilter) : null)
            || await User.findOne(contactFilter);
        }
      }

      if (userDoc) {
        if (!userDoc.fertilityProfile) userDoc.fertilityProfile = {};
        if (!Array.isArray(userDoc.fertilityProfile.reports)) {
          userDoc.fertilityProfile.reports = [];
        }
        userDoc.fertilityProfile.reports.push({
          url: result.url,
          fileId: result.fileId,
          name: reportName || file.originalname,
          category: category || 'LAB_REPORT',
          notes: notes || '',
          date: new Date(),
          mimeType: file.mimetype,
          extractedText: extractedText
        });
        userDoc.markModified('fertilityProfile');
        await userDoc.save();
      }
    } catch (syncErr) {
      console.error('[Report Profile Auto-Sync Warning]:', syncErr.message);
    }

    res.status(201).json({
      success: true,
      message: "Report uploaded successfully!",
      report: newReport
    });
  } catch (error) {
    console.error('[Report Upload Error]:', error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to upload report."
    });
  }
});

// Route: GET /api/reports/patient/:patientId — Fetch all reports for a patient
router.get('/patient/:patientId', verifyToken, resolveTenant, async (req, res) => {
  try {
    const { patientId } = req.params;
    const hospitalId = req.hospitalId || req.user?.hospitalId || null;
    const isPlatformAdmin = isPlatformAdminUser(req.user);

    if (!isPlatformAdmin && !hospitalId) {
      return res.status(403).json({ success: false, message: 'Hospital context required' });
    }
    if ((req.user?.role || '').toString().toLowerCase() === 'patient' &&
        String(patientId) !== String(req.user?._id || req.user?.id || '')) {
      return res.status(403).json({ success: false, message: 'Access denied: Cannot access another patient reports' });
    }

    const User = require('../models/user.model');
    const Appointment = require('../models/appointment.model');
    const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
    const hospScope = hospitalId ? { hospitalId } : {};

    const [tenantUserDoc, masterUserDoc, directReports, tenantAppts, masterAppts] = await Promise.all([
      tenantModels?.User ? tenantModels.User.findById(patientId) : Promise.resolve(null),
      User.findById(patientId),
      Report.find({ patientId, ...hospScope }).sort({ uploadedAt: -1 }),
      tenantModels?.Appointment ? tenantModels.Appointment.find({ userId: patientId, ...hospScope }).select('_id prescriptions') : Promise.resolve([]),
      Appointment.find({ userId: patientId, ...hospScope }).select('_id prescriptions')
    ]);
    const rawUserDoc = tenantUserDoc || masterUserDoc;
    if (rawUserDoc && hospitalId && rawUserDoc.hospitalId && String(rawUserDoc.hospitalId) !== String(hospitalId)) {
      return res.status(403).json({ success: false, message: 'Access denied: Patient belongs to another hospital' });
    }
    const userDoc = rawUserDoc;
    const appts = tenantAppts.length > 0 ? tenantAppts : masterAppts;

    const allReports = [...directReports];
    const seenUrls = new Set(directReports.map(r => r.url));

    // From user fertility profile
    if (userDoc?.fertilityProfile?.reports) {
      userDoc.fertilityProfile.reports.forEach(r => {
        if (r.url && !seenUrls.has(r.url)) {
          seenUrls.add(r.url);
          allReports.push({
            _id: r.fileId || r._id,
            fileName: r.name || 'Medical Report',
            url: r.url,
            fileId: r.fileId,
            category: r.category || 'LAB_REPORT',
            notes: r.notes || '',
            mimeType: r.mimeType || 'application/pdf',
            uploadedAt: r.date || new Date(),
            uploadedByRole: 'Staff'
          });
        }
      });
    }

    // From appointment prescriptions
    appts.forEach(a => {
      if (Array.isArray(a.prescriptions)) {
        a.prescriptions.forEach(p => {
          if (p.url && !seenUrls.has(p.url)) {
            seenUrls.add(p.url);
            allReports.push({
              _id: p.fileId || p._id,
              appointmentId: a._id,
              fileName: p.name || 'Lab Report',
              url: p.url,
              fileId: p.fileId,
              category: 'LAB_REPORT',
              uploadedAt: p.uploadedAt || new Date(),
              uploadedByRole: 'Doctor'
            });
          }
        });
      }
    });

    res.json({
      success: true,
      reports: allReports
    });
  } catch (err) {
    console.error('[Fetch Patient Reports Error]:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch patient reports' });
  }
});

// Route: GET /api/reports/appointment/:appointmentId & /api/reports/:appointmentId
const getReportsByAppointmentHandler = async (req, res) => {
  try {
    const { appointmentId } = req.params;
    const hospitalId = req.hospitalId || req.user?.hospitalId || null;
    const isPlatformAdmin = isPlatformAdminUser(req.user);

    if (!isPlatformAdmin && !hospitalId) {
      return res.status(403).json({ success: false, message: 'Hospital context required' });
    }

    const Appointment = require('../models/appointment.model');
    const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
    const hospScope = hospitalId ? { hospitalId } : {};

    if ((req.user?.role || '').toString().toLowerCase() === 'patient') {
      const appt = (tenantModels?.Appointment
        ? await tenantModels.Appointment.findOne({ _id: appointmentId, ...hospScope }).select('userId').lean()
        : null) || await Appointment.findOne({ _id: appointmentId, ...hospScope }).select('userId').lean();
      if (!appt || String(appt.userId) !== String(req.user?._id || req.user?.id || '')) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }
    }

    const reports = await Report.find({ appointmentId, ...hospScope }).sort({ uploadedAt: -1 });

    res.status(200).json({
      success: true,
      reports
    });
  } catch (error) {
    console.error('[Get Reports Route] Error:', error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch reports."
    });
  }
};

router.get('/appointment/:appointmentId', verifyToken, resolveTenant, getReportsByAppointmentHandler);
router.get('/:appointmentId', verifyToken, resolveTenant, getReportsByAppointmentHandler);

// Route: POST /api/reports/summary
router.post('/summary', verifyToken, resolveTenant, async (req, res) => {
  try {
    const { fileUrl, mimeType, fileName, patientId = null } = req.body;
    
    if (!fileUrl) {
      return res.status(400).json({ success: false, message: "fileUrl is required." });
    }
    
    // Only allow access if Doctor
    let isDoctor = false;
    if (req.user && req.user.role) {
      const roleStr = (req.user._roleData?.name || req.user.role).toString().toLowerCase();
      if (roleStr.includes('doctor')) {
        isDoctor = true;
      }
    }
    
    if (!isDoctor) {
      return res.status(403).json({ success: false, message: "Only doctors can generate AI summaries." });
    }

    const hospitalId = req.user?.hospitalId;
    if (!hospitalId) {
      return res.status(400).json({ success: false, message: "No hospital associated with this user session." });
    }

    // 1. PRE-CHECK AI TOKEN BUDGET BEFORE CALLING GEMINI
    const balanceCheck = await aiWalletService.checkBalance(hospitalId);
    if (!balanceCheck.allowed) {
      return res.status(balanceCheck.httpStatus || 402).json({
        success: false,
        code: balanceCheck.code || 'AI_TOKENS_EXHAUSTED',
        message: balanceCheck.message || "AI tokens exhausted. Please contact your Hospital Admin to request more tokens.",
        wallet: balanceCheck.wallet
      });
    }

    const userContext = {
      userId: req.user?._id,
      userName: req.user?.name || req.user?.username || 'Doctor',
      userRole: 'doctor',
      hospitalId: hospitalId,
      patientId: patientId || null,
      action: 'summary'
    };

    // 2. Download / Read file buffer
    const buffer = await fetchFileBuffer(fileUrl);

    // 3. Validate media
    const validation = validateMedia(buffer, mimeType, fileName);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.error, code: validation.code });
    }

    const base64Data = buffer.toString('base64');

    // Pre-extract text from selectable PDFs so AIService uses compact text summary (~1.5k-2.5k tokens vs ~9k multimodal PDF pages)
    let pdfExtracted = '';
    if (validation.mimeType === 'application/pdf') {
      pdfExtracted = await extractPdfTextWithPages(buffer);
    }

    // 4. Generate AI Summary with content-aware prompt routing and atomic wallet deduction
    const { summary, reportBasedSuggestions = [], usage, truncated = false, finishReason = null } = await aiService.generateReportSummary(base64Data, validation.mimeType, userContext, fileName || '', pdfExtracted);

    // 5. Persist searchable AI summary text (+ free PDF text if applicable) ONLY when summary wasn't truncated into raw/broken text
    const rawOverall = typeof summary === 'string' ? summary : String(summary?.OverallSummary || '');
    const isBrokenJsonFallback = rawOverall.trim().startsWith('{') || rawOverall.trim().startsWith('[') || rawOverall.includes('truncated structured output');
    const summaryText = !isBrokenJsonFallback ? buildSummarySearchText(summary, reportBasedSuggestions) : '';

    if (!truncated || summaryText) {
      await cacheSearchableReportContent({
        hospitalId,
        patientId,
        fileUrl,
        extractedText: pdfExtracted,
        aiSummaryText: isBrokenJsonFallback ? '' : summaryText
      });
    }

    res.status(200).json({
      success: true,
      summary,
      reportBasedSuggestions,
      truncated,
      finishReason,
      usage,
      wallet: usage.wallet || null
    });

  } catch (error) {
    console.error('[Generate Summary Route] Error:', error);
    const msg = error.message || "Failed to generate AI summary.";
    const isClientErr = msg.includes('Access denied:') ||
                        msg.includes('Report file not found') ||
                        msg.includes('Unable to resolve') ||
                        msg.includes('Only secure HTTPS') ||
                        msg.includes('restricted network range') ||
                        msg.includes('storage allowlist');
    res.status(isClientErr ? 400 : 500).json({
      success: false,
      message: msg
    });
  }
});

// Route: POST /api/reports/analyze — General media analysis with optional question
router.post('/analyze', verifyToken, resolveTenant, async (req, res) => {
  try {
    const { fileUrl, mimeType, question, fileName } = req.body;

    if (!fileUrl) {
      return res.status(400).json({ success: false, message: "fileUrl is required." });
    }

    // Only allow access if Doctor
    let isDoctor = false;
    if (req.user && req.user.role) {
      const roleStr = (req.user._roleData?.name || req.user.role).toString().toLowerCase();
      if (roleStr.includes('doctor')) isDoctor = true;
    }
    if (!isDoctor) {
      return res.status(403).json({ success: false, message: "Only doctors can use AI analysis." });
    }

    const hospitalId = req.user?.hospitalId;
    if (!hospitalId) {
      return res.status(400).json({ success: false, message: "No hospital associated with this user session." });
    }

    // 1. PRE-CHECK AI TOKEN BUDGET
    const balanceCheck = await aiWalletService.checkBalance(hospitalId);
    if (!balanceCheck.allowed) {
      return res.status(balanceCheck.httpStatus || 402).json({
        success: false,
        code: balanceCheck.code || 'AI_TOKENS_EXHAUSTED',
        message: balanceCheck.message || "AI tokens exhausted. Please contact your Hospital Admin to request more tokens.",
        wallet: balanceCheck.wallet
      });
    }

    const userContext = {
      userId: req.user?._id,
      userName: req.user?.name || req.user?.username || 'Doctor',
      userRole: 'doctor',
      hospitalId: hospitalId,
      action: 'analyze'
    };

    // 2. Download / Read file buffer
    const buffer = await fetchFileBuffer(fileUrl);

    // 3. Validate
    const validation = validateMedia(buffer, mimeType, fileName);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.error, code: validation.code });
    }

    const base64Data = buffer.toString('base64');

    // 4. Analyze with optional question
    const { analysis, usage } = await aiService.analyzeMedia(base64Data, validation.mimeType, userContext, question || '', fileName || '');

    res.status(200).json({
      success: true,
      analysis,
      usage,
      wallet: usage.wallet || null
    });

  } catch (error) {
    console.error('[Analyze Media Route] Error:', error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to analyze media."
    });
  }
});

// Route: POST /api/reports/compare
router.post('/compare', verifyToken, resolveTenant, async (req, res) => {
  const requestId = `cmp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  try {
    const { 
      latestFileUrl, 
      latestMimeType = 'application/pdf', 
      previousFileUrl, 
      previousMimeType = 'application/pdf',
      url1,
      url2,
      mime1,
      mime2,
      patientId 
    } = req.body;
    
    const targetLatestUrl = latestFileUrl || url1;
    const targetPrevUrl = previousFileUrl || url2;
    const targetLatestMime = latestMimeType || mime1 || 'application/pdf';
    const targetPrevMime = previousMimeType || mime2 || 'application/pdf';

    if (!targetLatestUrl || !targetPrevUrl) {
      return res.status(400).json({ success: false, message: "Both latest and previous report file URLs are required." });
    }
    
    let isDoctor = false;
    if (req.user && req.user.role) {
      const roleStr = (req.user._roleData?.name || req.user.role).toString().toLowerCase();
      if (roleStr.includes('doctor') || roleStr.includes('admin')) isDoctor = true;
    }
    
    if (!isDoctor) {
      return res.status(403).json({ success: false, message: "Only medical staff / doctors can compare reports." });
    }

    const hospitalId = req.hospitalId || req.user?.hospitalId;
    if (!hospitalId) {
      return res.status(403).json({ success: false, message: "No hospital associated with this user session." });
    }

    // 1. Security check: If patientId provided, verify patient belongs to hospital
    if (patientId) {
      const User = require('../models/user.model');
      const mongoose = require('mongoose');
      const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;
      const isObjectId = mongoose.Types.ObjectId.isValid(patientId) && String(patientId).length === 24;
      const userQuery = {
        ...(isObjectId ? { _id: patientId } : { $or: [{ patientId }, { mrn: patientId }] }),
        hospitalId
      };
      const patient = (tenantModels?.User
        ? await tenantModels.User.findOne(userQuery).select('hospitalId').lean()
        : null) || await User.findOne(userQuery).select('hospitalId').lean();
      
      if (!patient) {
        return res.status(403).json({ success: false, message: "Access denied. Patient not found in your hospital." });
      }
    }

    // 2. PRE-CHECK AI TOKEN BUDGET
    const balanceCheck = await aiWalletService.checkBalance(hospitalId);
    if (!balanceCheck.allowed) {
      return res.status(balanceCheck.httpStatus || 402).json({
        success: false,
        code: balanceCheck.code || 'AI_TOKENS_EXHAUSTED',
        message: balanceCheck.message || "AI tokens exhausted. Please contact your Hospital Admin to request more tokens.",
        wallet: balanceCheck.wallet
      });
    }

    const userContext = {
      userId: req.user?._id,
      userName: req.user?.name || req.user?.username || 'Doctor',
      userRole: 'doctor',
      hospitalId: hospitalId,
      patientId: patientId || null,
      action: 'compare'
    };

    // 3. Fetch report data
    const [latestBuffer, prevBuffer] = await Promise.all([
      fetchFileBuffer(targetLatestUrl),
      fetchFileBuffer(targetPrevUrl)
    ]);

    const latestBase64 = latestBuffer.toString('base64');
    const prevBase64 = prevBuffer.toString('base64');

    // 4. Execute comparison using centralized Gemini model
    const { comparison, usage } = await aiService.compareReports(
      latestBase64, 
      targetLatestMime, 
      prevBase64, 
      targetPrevMime, 
      userContext
    );

    res.status(200).json({
      success: true,
      comparison,
      usage,
      wallet: usage?.wallet || null
    });

  } catch (error) {
    console.error(`[Compare Reports Error] reqId: ${requestId} | hosp: ${req.user?.hospitalId} | user: ${req.user?._id} |`, error.message);
    res.status(500).json({
      success: false,
      message: "Unable to compare these reports right now. Please try again.",
      requestId
    });
  }
});

// Route: POST /api/reports/search
router.post('/search', verifyToken, resolveTenant, async (req, res) => {
  try {
    const {
      patientId,
      keyword,
      reportUrl: selectedReportUrl = '',
      scope = 'all',
      activeSummaryText = ''
    } = req.body;

    if (!patientId || !keyword || !String(keyword).trim()) {
      return res.status(400).json({ success: false, message: "patientId and keyword are required." });
    }

    const reqHospId = req.hospitalId || (req.user?.hospitalId ? String(req.user.hospitalId) : null);
    const isPlatformAdmin = isPlatformAdminUser(req.user);
    if (!isPlatformAdmin && !reqHospId) {
      return res.status(403).json({ success: false, message: "Hospital context required." });
    }

    const cleanKeyword = String(keyword).trim();
    const User = require('../models/user.model');
    const Appointment = require('../models/appointment.model');
    const LabReport = require('../models/labReport.model');
    const mongoose = require('mongoose');
    const tenantModels = req.tenantDb ? getTenantModels(req.tenantDb) : null;

    const isObjectId = mongoose.Types.ObjectId.isValid(patientId) && String(patientId).length === 24;
    const userQuery = {
      ...(isObjectId ? { _id: patientId } : { $or: [{ patientId }, { mrn: patientId }] }),
      ...(reqHospId ? { hospitalId: reqHospId } : {})
    };

    const user = (tenantModels?.User ? await tenantModels.User.findOne(userQuery).lean() : null)
      || await User.findOne(userQuery).lean();
    if (!user) {
      return res.status(404).json({ success: false, message: "Patient not found." });
    }

    if ((req.user?.role || '').toString().toLowerCase() === 'patient' &&
        String(user._id) !== String(req.user?._id || req.user?.id || '')) {
      return res.status(403).json({ success: false, message: "Access denied." });
    }

    if (reqHospId && user.hospitalId && String(user.hospitalId) !== String(reqHospId)) {
      return res.status(403).json({ success: false, message: "Access denied. Patient belongs to another facility." });
    }

    // Fetch all patient report sources in parallel (Fertility/Profile docs, Report collection, Appointment uploads, LMS LabReports)
    const idCandidates = [user._id];
    const stringIdCandidates = [String(user._id)];
    if (user.patientId) stringIdCandidates.push(String(user.patientId));
    if (user.mrn) stringIdCandidates.push(String(user.mrn));

    const [directReports, tenantAppts, masterAppts, tenantLmsReports, masterLmsReports] = await Promise.all([
      Report.find({
        ...(reqHospId ? { hospitalId: reqHospId } : {}),
        $or: [{ patientId: user._id }, ...(user.patientId ? [{ patientId: user.patientId }] : [])]
      }).lean().catch(() => []),
      tenantModels?.Appointment ? tenantModels.Appointment.find({
        $or: [{ userId: { $in: idCandidates } }, { patientId: { $in: idCandidates } }],
        ...(reqHospId ? { hospitalId: reqHospId } : {})
      }).select('_id prescriptions').lean().catch(() => []) : Promise.resolve([]),
      Appointment.find({
        $or: [{ userId: { $in: idCandidates } }, { patientId: { $in: idCandidates } }],
        ...(reqHospId ? { hospitalId: reqHospId } : {})
      }).select('_id prescriptions').lean().catch(() => []),
      tenantModels?.LabReport ? tenantModels.LabReport.find({
        ...(reqHospId ? { hospitalId: reqHospId } : {}),
        $or: [
          { userId: { $in: idCandidates } },
          { patientId: { $in: stringIdCandidates } }
        ]
      }).lean().catch(() => []) : Promise.resolve([]),
      LabReport.find({
        ...(reqHospId ? { hospitalId: reqHospId } : {}),
        $or: [
          { userId: { $in: idCandidates } },
          { patientId: { $in: stringIdCandidates } }
        ]
      }).lean().catch(() => [])
    ]);
    const appts = tenantAppts.length > 0 ? tenantAppts : masterAppts;
    const lmsReports = tenantLmsReports.length > 0 ? tenantLmsReports : masterLmsReports;

    const directByUrl = new Map();
    directReports.forEach((dr) => {
      if (dr.url) directByUrl.set(dr.url, dr);
    });

    const fp = user.fertilityProfile || {};
    const baseDocs = Array.isArray(fp.documents) ? fp.documents : [];
    const prevReports = Array.isArray(fp.previousReports) ? fp.previousReports : [];
    const doctorReports = Array.isArray(fp.reports) ? fp.reports : [];
    const apptDocs = [];
    appts.forEach((a) => {
      if (Array.isArray(a.prescriptions)) {
        a.prescriptions.forEach((p) => {
          if (p?.url) {
            apptDocs.push({
              _id: p.fileId || p._id,
              fileName: p.name || 'Lab / Clinical Report',
              url: p.url,
              fileId: p.fileId,
              mimeType: p.mimeType || 'application/pdf',
              notes: p.notes || ''
            });
          }
        });
      }
    });

    const labFileDocs = [];
    const structuredLabDocs = [];
    lmsReports.forEach((lr) => {
      if (lr?.data?.fileUrl) {
        labFileDocs.push({
          _id: lr._id,
          fileName: lr.data?.reportName || lr.data?.testName || 'Lab Investigation Report',
          url: lr.data.fileUrl,
          mimeType: 'application/pdf',
          notes: lr.clinicalNotes || lr.overallInterpretation || ''
        });
      }
      if (Array.isArray(lr.tests) && lr.tests.length > 0 && lr.reportStatus !== 'CANCELLED' && lr.reportStatus !== 'SUPERSEDED') {
        const structuredText = buildLabReportSearchText(lr);
        if (structuredText) {
          structuredLabDocs.push({
            _id: lr._id,
            reportName: `${lr.reportNumber || lr.orderNumber || 'Lab Report'} — ${lr.tests.map((t) => t.testCode || t.testName).filter(Boolean).join(', ')}`,
            url: lr._id ? `/api/lab/reports/${lr._id}/preview` : '',
            mimeType: 'application/pdf',
            isStructuredLab: true,
            extractedText: structuredText
          });
        }
      }
    });

    // Deduplicate file-based reports cleanly by URL or fileId/_id, enriching with Report collection's cached text
    const allReportsMap = new Map();
    [...directReports, ...baseDocs, ...prevReports, ...doctorReports, ...apptDocs, ...labFileDocs].forEach((rep) => {
      if (!rep) return;
      const resolvedUrl = rep.url || rep.fileUrl || (rep.filename ? (rep.filename.startsWith('http') ? rep.filename : `/api/patients/reports/${encodeURIComponent(rep.filename)}`) : '');
      const key = resolvedUrl || rep.fileId || (rep._id ? String(rep._id) : '');
      if (!key) return;

      const matchedDirect = resolvedUrl ? directByUrl.get(resolvedUrl) : null;
      const existing = allReportsMap.get(key);
      const merged = {
        ...(existing || {}),
        ...rep,
        url: resolvedUrl || existing?.url || '',
        fileName: rep.fileName || rep.name || existing?.fileName || 'Medical Report',
        extractedText: rep.extractedText || rep.textContent || matchedDirect?.extractedText || existing?.extractedText || '',
        aiSummaryText: rep.aiSummaryText || matchedDirect?.aiSummaryText || existing?.aiSummaryText || ''
      };
      allReportsMap.set(key, merged);
    });

    let candidateReports = [...Array.from(allReportsMap.values()), ...structuredLabDocs];

    // Optional scope: 'selected' focuses only on the currently selected report
    if (scope === 'selected' && selectedReportUrl) {
      const selectedMatches = candidateReports.filter(
        (r) => r.url === selectedReportUrl || String(r._id) === selectedReportUrl
      );
      if (selectedMatches.length > 0) candidateReports = selectedMatches;
    }

    // Include client's freshly generated active summary text on the selected report if DB write hasn't happened yet
    if (activeSummaryText && selectedReportUrl) {
      let attached = false;
      candidateReports.forEach((rep) => {
        if (rep.url === selectedReportUrl || String(rep._id) === selectedReportUrl) {
          if (!rep.aiSummaryText) rep.aiSummaryText = String(activeSummaryText);
          attached = true;
        }
      });
      if (!attached && scope !== 'selected') {
        candidateReports.unshift({
          _id: 'active-summary',
          fileName: 'Selected Report Summary',
          url: selectedReportUrl,
          aiSummaryText: String(activeSummaryText)
        });
      }
    }

    if (candidateReports.length === 0) {
      return res.status(200).json({
        success: true,
        results: [],
        searchedReportsCount: 0,
        message: "No reports uploaded for this patient yet."
      });
    }

    const results = [];
    let readableReportCount = 0;
    let ocrCreditsExhausted = false;
    let ocrFallbackAttempted = 0;

    for (const report of candidateReports) {
      const reportName = report.fileName || report.reportName || report.name || 'Medical Report';
      let docText = String(report.extractedText || report.textContent || '').trim();
      const summaryText = String(report.aiSummaryText || '').trim();
      const metaText = [report.notes, report.category, report.docType].filter(Boolean).join(' ').trim();

      // On-demand extraction when uploaded PDF/image has no cached extractedText yet
      if (!docText && !report.isStructuredLab && report.url) {
        try {
          const buf = await fetchFileBuffer(report.url);
          const isPdf = (report.mimeType && report.mimeType.includes('pdf'))
            || /\.pdf(\?|$)/i.test(report.url)
            || (buf.length >= 4 && buf.slice(0, 4).toString() === '%PDF');

          if (isPdf) {
            docText = await extractPdfTextWithPages(buf);
          }

          // For scanned PDFs or images, try AI OCR if within cap & budget
          if ((!docText || docText.replace(/<<<PAGE:\d+>>>/g, '').trim().length < 15) && ocrFallbackAttempted < 2) {
            ocrFallbackAttempted += 1;
            const hospIdForWallet = req.user?.hospitalId || user.hospitalId;
            if (hospIdForWallet) {
              const balanceCheck = await aiWalletService.checkBalance(hospIdForWallet);
              if (balanceCheck.allowed) {
                const validation = validateMedia(buf, report.mimeType || (isPdf ? 'application/pdf' : 'image/jpeg'), reportName);
                if (validation.valid) {
                  const ocrText = await aiService.extractReportText(
                    buf.toString('base64'),
                    validation.mimeType,
                    {
                      userId: req.user?._id,
                      userName: req.user?.name || req.user?.username || 'Doctor',
                      userRole: 'doctor',
                      hospitalId: hospIdForWallet,
                      patientId: user._id || null,
                      action: 'search'
                    }
                  );
                  if (ocrText && ocrText.trim()) docText = ocrText.trim();
                }
              } else {
                ocrCreditsExhausted = true;
              }
            }
          }

          if (docText) {
            await cacheSearchableReportContent({
              hospitalId: req.user?.hospitalId || user.hospitalId,
              patientId: user._id,
              fileUrl: report.url,
              extractedText: docText
            });
          }
        } catch (extractErr) {
          console.warn(`[Report Search On-Demand Extract Skip] (${reportName}):`, extractErr.message);
        }
      }

      const hasReadableSource = Boolean(docText || summaryText || metaText);
      if (!hasReadableSource) continue;
      readableReportCount += 1;

      const reportHits = [];
      if (docText) {
        reportHits.push(
          ...findMatchesInText(
            docText,
            cleanKeyword,
            report.isStructuredLab ? 'Lab Report Record' : 'Report Document',
            5
          )
        );
      }
      if (summaryText && reportHits.length < 5) {
        reportHits.push(
          ...findMatchesInText(summaryText, cleanKeyword, 'AI Summary', 5 - reportHits.length)
        );
      }
      if (metaText && reportHits.length < 5) {
        reportHits.push(
          ...findMatchesInText(metaText, cleanKeyword, 'Report Notes', 5 - reportHits.length)
        );
      }

      reportHits.forEach((hit) => {
        results.push({
          reportId: report._id || report.fileId || report.url,
          reportName,
          reportUrl: report.url || '',
          mimeType: report.mimeType || 'application/pdf',
          isStructuredLab: Boolean(report.isStructuredLab),
          pageNumber: hit.pageNumber || 1,
          match: hit.match,
          matchSource: hit.matchSource,
          keyword: cleanKeyword
        });
      });
    }

    if (readableReportCount === 0) {
      return res.status(200).json({
        success: false,
        results: [],
        searchedReportsCount: 0,
        message: ocrCreditsExhausted
          ? "AI tokens exhausted. Please contact your Hospital Admin to request more tokens."
          : "No readable text could be extracted from these reports (scanned image without OCR)."
      });
    }

    res.status(200).json({
      success: true,
      results,
      searchedReportsCount: readableReportCount
    });
  } catch (error) {
    console.error('[Search Reports Route] Error:', error);
    res.status(500).json({
      success: false,
      message: "Failed to search reports."
    });
  }
});

const chatAttachmentUpload = (req, res, next) => {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('multipart/form-data')) return next();
  upload.array('attachments', 5)(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message || 'Invalid attachment upload.'
      });
    }
    next();
  });
};

// Route: POST /api/reports/chat — supports optional mediaUrls and multipart file attachments
router.post('/chat', verifyToken, resolveTenant, chatAttachmentUpload, async (req, res) => {
  try {
    let { messages, mediaUrls, reportContext } = req.body || {};
    if (typeof messages === 'string') {
      try { messages = JSON.parse(messages); } catch { messages = null; }
    }
    if (typeof mediaUrls === 'string') {
      try { mediaUrls = JSON.parse(mediaUrls); } catch { mediaUrls = []; }
    }
    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ success: false, message: "messages array is required." });
    }
    
    const hospitalId = req.user?.hospitalId;
    if (!hospitalId) {
      return res.status(400).json({ success: false, message: "No hospital associated with this user session." });
    }

    // 1. PRE-CHECK AI TOKEN BUDGET BEFORE CALLING GEMINI
    const balanceCheck = await aiWalletService.checkBalance(hospitalId);
    if (!balanceCheck.allowed) {
      return res.status(balanceCheck.httpStatus || 402).json({
        success: false,
        code: balanceCheck.code || 'AI_TOKENS_EXHAUSTED',
        message: balanceCheck.message || "AI tokens exhausted. Please contact your Hospital Admin to request more tokens.",
        wallet: balanceCheck.wallet
      });
    }

    const userContext = {
      userId: req.user?._id,
      userName: req.user?.name || req.user?.username || 'Doctor',
      userRole: 'doctor',
      hospitalId: hospitalId,
      action: 'chat'
    };

    // Compress optional context or selectable-text PDF attachments so chat avoids resending heavy multimodal PDFs
    let workingMessages = messages.map(m => ({ ...m }));
    const extractedParts = [];
    if (reportContext && typeof reportContext === 'string' && reportContext.trim()) {
      extractedParts.push(aiService.compressClinicalText(reportContext, 1200));
    }

    const mediaInputs = [];

    // Process direct multipart uploaded chat attachments first
    if (Array.isArray(req.files) && req.files.length > 0) {
      for (const file of req.files.slice(0, 5)) {
        const validation = validateMedia(file.buffer, file.mimetype, file.originalname);
        if (!validation.valid) {
          return res.status(400).json({ success: false, message: validation.error || 'Unsupported attachment file format.' });
        }
        if (validation.mimeType === 'application/pdf') {
          const pdfText = await extractPdfTextWithPages(file.buffer);
          const cleanPdfText = String(pdfText || '').replace(/<<<PAGE:\d+>>>/g, '').trim();
          if (cleanPdfText.length >= 100) {
            extractedParts.push(`Attached PDF (${file.originalname}):\n${aiService.compressClinicalText(pdfText, 3500)}`);
            continue;
          }
        }
        mediaInputs.push({
          data: file.buffer.toString('base64'),
          mimeType: validation.mimeType
        });
      }
    }

    if (mediaUrls && Array.isArray(mediaUrls) && mediaUrls.length > 0) {
      for (const media of mediaUrls.slice(0, 2)) {
        try {
          const mediaBuffer = await fetchFileBuffer(media.url);
          const validation = validateMedia(mediaBuffer, media.mimeType);
          if (!validation.valid) continue;

          if (validation.mimeType === 'application/pdf') {
            const pdfText = await extractPdfTextWithPages(mediaBuffer);
            const cleanPdfText = String(pdfText || '').replace(/<<<PAGE:\d+>>>/g, '').trim();
            if (cleanPdfText.length >= 100) {
              extractedParts.push(`Report Text:\n${aiService.compressClinicalText(pdfText, 3500)}`);
              continue;
            }
          }

          mediaInputs.push({
            data: mediaBuffer.toString('base64'),
            mimeType: validation.mimeType
          });
        } catch (dlErr) {
          console.warn('[Chat Media Download Warning]:', dlErr.message);
        }
      }
    }

    if (extractedParts.length > 0 && workingMessages.length > 0) {
      const lastIdx = workingMessages.length - 1;
      const prevContent = String(workingMessages[lastIdx].content || workingMessages[lastIdx].text || '');
      workingMessages[lastIdx] = {
        ...workingMessages[lastIdx],
        content: `[Context: ${extractedParts.join(' | ')}]\n\n${prevContent}`.trim()
      };
    }

    if (mediaInputs.length > 0) {
      const { reply, usage } = await aiService.chatWithMedia(workingMessages, mediaInputs, userContext);
      return res.status(200).json({ success: true, reply, usage, wallet: usage.wallet || null });
    }

    // Fall back to text-only chat
    const { reply, usage } = await aiService.chatWithAssistant(workingMessages, userContext);
    
    res.status(200).json({
      success: true,
      reply,
      usage,
      wallet: usage.wallet || null
    });
  } catch (error) {
    console.error('[AI Chat Route] Error:', error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to get AI response."
    });
  }
});

// Route: GET /api/reports/ai-usage/stats (Backward Compatibility bridge -> AIWalletService)
router.get('/ai-usage/stats', verifyToken, resolveTenant, async (req, res) => {
  try {
    const hospitalId = req.user?.hospitalId;
    if (!hospitalId) {
      return res.status(200).json({ success: true, stats: { totalRequests: 0, totalTokens: 0, usedTokens: 0, remainingTokens: 100000, budgetAmount: 100000, remainingAmount: 100000 } });
    }

    const walletStats = await aiWalletService.getWalletStats(hospitalId);

    res.status(200).json({
      success: true,
      stats: {
        totalRequests: walletStats.totalRequests || 0,
        totalTokens: walletStats.totalTokens ?? 100000,
        usedTokens: walletStats.usedTokens ?? 0,
        remainingTokens: walletStats.remainingTokens ?? 100000,
        budgetAmount: walletStats.totalTokens ?? 100000,
        remainingAmount: walletStats.remainingTokens ?? 100000,
        warningLevel: walletStats.warningLevel || 'ACTIVE',
        todayRequests: walletStats.today.requests || 0,
        todayTokens: walletStats.today.tokens || 0,
        actionBreakdown: walletStats.breakdown.map(a => ({
          actionType: a.operation,
          count: a.count,
          tokens: a.tokens
        }))
      },
      wallet: walletStats
    });
  } catch (error) {
    console.error('[AI Usage Stats Route] Error:', error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch AI usage stats."
    });
  }
});

// Route: GET /api/reports/ai-usage/history (Backward Compatibility bridge -> AIWalletService)
router.get('/ai-usage/history', verifyToken, resolveTenant, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 30;
    const hospitalId = req.user?.hospitalId;
    if (!hospitalId) {
      return res.status(200).json({ success: true, logs: [] });
    }

    const logs = await aiWalletService.getUsageHistory(hospitalId, limit);

    res.status(200).json({
      success: true,
      logs
    });
  } catch (error) {
    console.error('[AI Usage History Route] Error:', error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch AI usage history."
    });
  }
});

module.exports = router;
