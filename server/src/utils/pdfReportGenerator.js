const PDFDocument = require('pdfkit');
const axios = require('axios');
const objectStorage = require('../services/storage/objectStorage.service');

/**
 * Professional Diagnostic Pathology PDF Report Generator (A4 Selectable Vector PDF)
 * Matches Clinical Pathology Reference Layout:
 * - Dynamic white-label Laboratory Logo & Laboratory Name
 * - DIAGNOSTIC PATHOLOGY REPORT title + Code-128 vector barcode + unique Ref number
 * - Two-column Patient & Specimen/Timestamp metadata block
 * - Department section banner (DEPARTMENT OF ...)
 * - Multi-page A4 results table with repeated column headers across page breaks:
 *   | Test / Investigation Name | Result | Unit | Biological Ref. Interval |
 * - Abnormal (LOW / HIGH) & Panic (CRITICAL LOW / CRITICAL HIGH) visual indicators
 * - Draft vs Digitally Verified Pathologist signature block & END OF DIAGNOSTIC REPORT footer
 */

// Code-128B pattern table (values 0..106) for sharp native vector barcodes
const CODE128_PATTERNS = [
  '11011001100','11001101100','11001100110','10010011000','10010001100','10001001100','10011001000','10011000100',
  '10001100100','11001001000','11001000100','11000100100','10110011100','10011011100','10011001110','10111001100',
  '10011101100','10011100110','11001110010','11001011100','11001001110','11011100100','11001110100','11101101110',
  '11101001100','11100101100','11100100110','11101100100','11100110100','11100110010','11011011000','11011000110',
  '11000110110','10100011000','10001011000','10001000110','10110001000','10001101000','10001100010','11010001000',
  '11000101000','11000100010','10110111000','10110001110','10001101110','10111011000','10111000110','10001110110',
  '11101110110','11010001110','11000101110','11011101000','11011100010','11011101110','11101011000','11101000110',
  '11100010110','11101101000','11101100010','11100011010','11101111010','11001000010','11110001010','10100110000',
  '10100001100','10010110000','10010000110','10000101100','10000100110','10110010000','10110000100','10011010000',
  '10011000010','10000110100','10000110010','11000010010','11001010000','11110111010','11000010100','10001111010',
  '10100111100','10010111100','10010011110','10111100100','10011110100','10011110010','11110100100','11110010100',
  '11110010010','11011011110','11011110110','11110110110','10101111000','10100011110','10001011110','10111101000',
  '10111100010','11110101000','11110100010','10111011110','10111101110','11101011110','11110101110','11010000100',
  '11010010000','11010011100','1100011101011'
];

function encodeCode128B(text) {
  const clean = String(text || 'REP-0001').replace(/[^\x20-\x7E]/g, '').slice(0, 28) || 'REP-0001';
  const codes = [104]; // Start Code B
  let checksum = 104;
  for (let i = 0; i < clean.length; i++) {
    const val = clean.charCodeAt(i) - 32;
    codes.push(val);
    checksum += val * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop
  return codes.map((c) => CODE128_PATTERNS[c] || '').join('');
}

function drawCode128Barcode(doc, text, x, y, width, height) {
  const bits = encodeCode128B(text);
  if (!bits) return;
  const moduleWidth = width / bits.length;
  doc.save();
  doc.fillColor('#0f172a');
  let i = 0;
  while (i < bits.length) {
    if (bits[i] === '1') {
      let run = 1;
      while (i + run < bits.length && bits[i + run] === '1') run++;
      doc.rect(x + i * moduleWidth, y, run * moduleWidth, height).fill();
      i += run;
    } else {
      i++;
    }
  }
  doc.restore();
}

function formatReportDateTime(date) {
  if (!date) return '—';
  try {
    const d = new Date(date);
    if (isNaN(d.getTime())) return '—';
    const day = String(d.getDate()).padStart(2, '0');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const mon = months[d.getMonth()];
    const yr = d.getFullYear();
    let hrs = d.getHours();
    const mins = String(d.getMinutes()).padStart(2, '0');
    const ampm = hrs >= 12 ? 'pm' : 'am';
    hrs = hrs % 12 || 12;
    return `${day} ${mon} ${yr}, ${String(hrs).padStart(2, '0')}:${mins} ${ampm}`;
  } catch (_) {
    return '—';
  }
}

function sanitizePdfUnit(u) {
  return String(u || '')
    .replace(/μ/g, '\u00B5') // Greek mu -> Latin-1 micro sign supported by Helvetica
    .trim();
}

function formatRefInterval(param) {
  const snap = param.referenceRangeSnapshot || {};
  if (snap.normalMin != null && snap.normalMax != null) {
    return `${snap.normalMin} - ${snap.normalMax}`;
  }
  if (param.referenceRangeText && param.referenceRangeText !== 'Not Configured' && param.referenceRangeText !== 'No Matching Interval') {
    const unitStr = sanitizePdfUnit(param.unit);
    let txt = sanitizePdfUnit(param.referenceRangeText);
    if (unitStr && txt.endsWith(` ${unitStr}`)) {
      txt = txt.slice(0, -unitStr.length).trim();
    }
    return txt;
  }
  return '—';
}

async function fetchLogoBufferSafe(logoUrl) {
  if (!logoUrl || typeof logoUrl !== 'string') return null;
  const trimmed = logoUrl.trim();
  const dataUriMatch = trimmed.match(/^data:image\/(png|jpe?g);base64,(.+)$/i);
  if (dataUriMatch) {
    try {
      return Buffer.from(dataUriMatch[2], 'base64');
    } catch (_) {
      return null;
    }
  }
  const eosKey = objectStorage.extractStorageKey(trimmed);
  if (eosKey) {
    try {
      const buf = await objectStorage.getFileBuffer(eosKey);
      if (buf && buf.length >= 8) {
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
        if (isPng || isJpg) {
          return buf;
        }
      }
    } catch (_) {
      // Non-fatal fallback if private EOS logo cannot be fetched
    }
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  try {
    const res = await axios.get(trimmed, { responseType: 'arraybuffer', timeout: 3500 });
    const ct = String(res.headers['content-type'] || '').toLowerCase();
    if (ct.includes('png') || ct.includes('jpeg') || ct.includes('jpg')) {
      return Buffer.from(res.data);
    }
  } catch (_) {
    // Non-fatal fallback to text lab name if remote logo cannot be fetched
  }
  return null;
}

async function generateReportPDF(report, template = {}, options = {}) {
  const hospitalHeader = template?.hospitalHeader || {};
  const logoBuffer = options.logoBuffer || await fetchLogoBufferSafe(hospitalHeader.logoUrl || report.logoUrl);

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 34, bottom: 42, left: 34, right: 34 },
        bufferPages: true,
        info: {
          Title: `Diagnostic Pathology Report - ${report.reportNumber || 'DRAFT'}`,
          Author: hospitalHeader.name || report.hospitalName || 'Diagnostic Laboratory',
          Subject: `Diagnostic Pathology Report for ${report.patientSnapshot?.name || 'Patient'}`,
          Keywords: 'Pathology, Diagnostic Report, Laboratory'
        }
      });

      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

      const pageLeft = 34;
      const pageRight = doc.page.width - 34; // 561.28 on A4 (595.28w)
      const contentWidth = pageRight - pageLeft;

      const labName = String(hospitalHeader.name || report.hospitalName || 'Medical365 Laboratory').toUpperCase();
      const status = String(report.reportStatus || 'GENERATED').toUpperCase();
      const isFinalized = status === 'APPROVED' || status === 'RELEASED';

      const pat = report.patientSnapshot || {};
      const refDoc = report.referringDoctor || {};
      const firstTest = (Array.isArray(report.tests) && report.tests[0]) || {};

      const barcodeValue = firstTest.barcode || report.orderNumber || report.reportNumber || 'LAB-REPORT';
      const reportRef = report.reportNumber || 'DRAFT';
      const mrnVal = pat.mrn || pat.uhid || report.patientId || 'N/A';
      const ageUnitShort = String(pat.ageUnit || 'Years').toUpperCase().startsWith('D')
        ? 'D'
        : String(pat.ageUnit || 'Years').toUpperCase().startsWith('M')
          ? 'M'
          : 'Y';
      const ageGenderStr = `${pat.age != null ? pat.age : '—'} ${ageUnitShort} / ${String(pat.gender || 'OTHER').toUpperCase()}`;

      const consultDocName = report.consultingDoctorName || refDoc.consultingName || refDoc.name || 'Attending Clinician';
      const referByDocName = refDoc.name || report.referringDoctorName || 'Self / Direct';
      const specimenDisplay = firstTest.sampleType || 'Clinical Specimen';
      const collectedAtStr = formatReportDateTime(firstTest.collectedAt || report.collectedAt);
      const receivedAtStr = formatReportDateTime(firstTest.receivedAt || firstTest.collectedAt || report.createdAt);
      const reportedAtStr = isFinalized
        ? formatReportDateTime(report.releasedAt || report.approvedAt || firstTest.verifiedAt || report.generatedAt)
        : 'DRAFT (Pending Finalization)';

      const drawTopReportHeader = () => {
        let headerY = 30;
        let nameX = pageLeft;
        if (logoBuffer) {
          try {
            doc.image(logoBuffer, pageLeft, headerY - 4, { fit: [34, 30] });
            nameX = pageLeft + 40;
          } catch (_) {
            nameX = pageLeft;
          }
        }

        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(14)
          .text(labName, nameX, headerY + 3, { width: 155, lineBreak: false, ellipsis: true });

        const reportHeading = report.supersededBy ? 'AMENDED PATHOLOGY REPORT' : 'DIAGNOSTIC PATHOLOGY REPORT';
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11.5)
          .text(reportHeading, pageLeft + 160, headerY + 5, { width: 225, align: 'center' });

        // Top-right barcode + Ref number
        const bcWidth = 128;
        const bcX = pageRight - bcWidth;
        drawCode128Barcode(doc, barcodeValue, bcX, headerY - 6, bcWidth, 22);
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(6.8)
          .text(barcodeValue, bcX, headerY + 18, { width: bcWidth, align: 'center' });
        doc.fillColor('#334155').font('Helvetica').fontSize(7.8)
          .text(`Ref: ${reportRef}`, bcX - 10, headerY + 28, { width: bcWidth + 10, align: 'right' });

        const ruleY = headerY + 42;
        doc.lineWidth(0.9).strokeColor('#1e293b').moveTo(pageLeft, ruleY).lineTo(pageRight, ruleY).stroke();
        return ruleY + 8;
      };

      const drawPatientMetadataBlock = (startY) => {
        const leftLabelX = pageLeft + 10;
        const leftValX = pageLeft + 92;
        const rightLabelX = pageLeft + 272;
        const rightValX = pageLeft + 358;
        const rowH = 13.5;

        const leftRows = [
          ['Patient Name', pat.name || 'N/A', true],
          ['Patient MRN', mrnVal, false],
          ['Age / Gender', ageGenderStr, false],
          ['Doctor / Consult', consultDocName, false],
          ['Refer By Doctor', referByDocName, true]
        ];
        const rightRows = [
          ['Order / Lab No', report.orderNumber || 'N/A', false],
          ['Sample / Specimen', specimenDisplay, false],
          ['Collected On', collectedAtStr, false],
          ['Received On', receivedAtStr, false],
          ['Reported On', reportedAtStr, isFinalized]
        ];

        for (let i = 0; i < leftRows.length; i++) {
          const ry = startY + i * rowH;
          const [lLbl, lVal, lBold] = leftRows[i];
          const [rLbl, rVal, rBold] = rightRows[i];

          doc.fillColor('#334155').font('Helvetica').fontSize(8.2).text(lLbl, leftLabelX, ry);
          doc.fillColor('#0f172a').font(lBold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.3)
            .text(`: ${lVal}`, leftValX, ry, { width: 172, lineBreak: false, ellipsis: true });

          doc.fillColor('#334155').font('Helvetica').fontSize(8.2).text(rLbl, rightLabelX, ry);
          doc.fillColor('#0f172a').font(rBold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.3)
            .text(`: ${rVal}`, rightValX, ry, { width: 196, lineBreak: false, ellipsis: true });
        }

        const bottomRuleY = startY + leftRows.length * rowH + 6;
        doc.lineWidth(0.7).strokeColor('#94a3b8').moveTo(pageLeft, bottomRuleY).lineTo(pageRight, bottomRuleY).stroke();
        return bottomRuleY + 8;
      };

      // Column X positions matching Chonexa Lab 4-column table
      const colTestX = pageLeft + 4;
      const colTestW = 248;
      const colResultX = pageLeft + 260;
      const colResultW = 72;
      const colUnitX = pageLeft + 340;
      const colUnitW = 68;
      const colRefX = pageLeft + 414;
      const colRefW = contentWidth - 418;

      const drawDepartmentBanner = (y, deptName) => {
        const cleanDept = String(deptName || report.department || 'CLINICAL PATHOLOGY').toUpperCase();
        const heading = cleanDept.startsWith('DEPARTMENT OF') ? cleanDept : `DEPARTMENT OF ${cleanDept}`;
        doc.lineWidth(0.8).strokeColor('#1e293b').moveTo(pageLeft, y).lineTo(pageRight, y).stroke();
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.2)
          .text(heading, pageLeft, y + 5, { width: contentWidth, align: 'center' });
        doc.lineWidth(0.8).strokeColor('#1e293b').moveTo(pageLeft, y + 19).lineTo(pageRight, y + 19).stroke();
        return y + 23;
      };

      const drawTableColumnHeaders = (y) => {
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.4);
        doc.text('Test / Investigation Name', colTestX, y + 3, { width: colTestW });
        doc.text('Result', colResultX, y + 3, { width: colResultW, align: 'center' });
        doc.text('Unit', colUnitX, y + 3, { width: colUnitW });
        doc.text('Biological Ref. Interval', colRefX, y + 3, { width: colRefW });
        doc.lineWidth(1).strokeColor('#0f172a').moveTo(pageLeft, y + 16).lineTo(pageRight, y + 16).stroke();
        return y + 22;
      };

      let curY = drawTopReportHeader();
      curY = drawPatientMetadataBlock(curY);

      if (report.revisionNumber > 1 || report.amendmentReason) {
        doc.rect(pageLeft, curY, contentWidth, 18).fillAndStroke('#fef3c7', '#f59e0b');
        doc.fillColor('#92400e').font('Helvetica-Bold').fontSize(7.6)
          .text(`AMENDED REPORT (Revision #${report.revisionNumber || 2}): ${report.amendmentReason || 'Audited clinical correction'}`, pageLeft + 8, curY + 5, { width: contentWidth - 16 });
        curY += 24;
      }

      const tests = Array.isArray(report.tests) ? report.tests : [];
      let activeDept = '';

      const ensureSpace = (neededHeight, repeatTableHeader = false) => {
        if (curY + neededHeight > doc.page.height - 135) {
          doc.addPage();
          curY = drawTopReportHeader();
          if (repeatTableHeader) {
            if (activeDept) curY = drawDepartmentBanner(curY, activeDept);
            curY = drawTableColumnHeaders(curY);
          }
        }
      };

      for (const t of tests) {
        const dept = String(t.department || report.department || 'Clinical Pathology').trim();
        ensureSpace(70, false);

        if (dept.toUpperCase() !== activeDept.toUpperCase()) {
          activeDept = dept;
          curY = drawDepartmentBanner(curY, activeDept);
          curY = drawTableColumnHeaders(curY);
        }

        // Panel section heading (e.g. "CBC (Complete Blood Count)")
        const panelHeading = t.testCode && !String(t.testName || '').includes(t.testCode)
          ? `${t.testName} (${t.testCode})`
          : (t.testName || 'Diagnostic Panel');
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.8)
          .text(panelHeading, colTestX, curY, { underline: true, width: colTestW + 120 });
        curY += 16;

        const params = Array.isArray(t.parameters) ? t.parameters : [];
        if (params.length === 0) {
          ensureSpace(20, true);
          doc.fillColor('#334155').font('Helvetica').fontSize(8.3)
            .text(t.overallRemarks || 'See clinical impression below', colTestX + 6, curY, { width: contentWidth - 12 });
          curY += 18;
        } else {
          for (const p of params) {
            ensureSpace(20, true);

            const flag = String(p.abnormalFlag || 'NORMAL').toUpperCase();
            const isCrit = Boolean(p.criticalFlag) || flag.includes('CRITICAL');
            const isLow = flag === 'LOW';
            const isHigh = flag === 'HIGH';
            const isAbn = flag === 'ABNORMAL';

            if (isCrit) {
              doc.save();
              doc.rect(pageLeft, curY - 2, contentWidth, 16).fill('#fef2f2');
              doc.restore();
            }

            // 1. Parameter Name
            doc.fillColor('#0f172a').font('Helvetica').fontSize(8.4)
              .text(p.parameterName || 'Parameter', colTestX + 4, curY + 1, { width: colTestW - 6 });

            // 2. Result Value + Flag
            let valDisplay = p.enteredValue != null && String(p.enteredValue).trim() !== '' ? String(p.enteredValue) : '—';
            let flagSuffix = '';
            if (isCrit) flagSuffix = flag.includes('LOW') ? ' [CRIT L]' : flag.includes('HIGH') ? ' [CRIT H]' : ' [CRIT]';
            else if (isLow) flagSuffix = ' (L)';
            else if (isHigh) flagSuffix = ' (H)';
            else if (isAbn) flagSuffix = ' *';

            const resultColor = isCrit ? '#b91c1c' : (isLow || isHigh || isAbn) ? '#92400e' : '#0f172a';
            doc.fillColor(resultColor).font('Helvetica-Bold').fontSize(8.5)
              .text(`${valDisplay}${flagSuffix}`, colResultX, curY + 1, { width: colResultW, align: 'center' });

            // 3. Unit
            doc.fillColor('#334155').font('Helvetica').fontSize(8.2)
              .text(sanitizePdfUnit(p.unit) || '—', colUnitX, curY + 1, { width: colUnitW });

            // 4. Biological Reference Interval
            doc.fillColor('#1e293b').font('Helvetica').fontSize(8.2)
              .text(formatRefInterval(p), colRefX, curY + 1, { width: colRefW });

            const rowLineY = curY + 14;
            doc.lineWidth(0.35).strokeColor('#e2e8f0').moveTo(pageLeft, rowLineY).lineTo(pageRight, rowLineY).stroke();
            curY += 17;
          }
        }

        if (t.clinicalNotes || t.overallRemarks) {
          ensureSpace(22, false);
          const noteStr = [t.overallRemarks, t.clinicalNotes].filter(Boolean).join(' | ');
          doc.fillColor('#475569').font('Helvetica-Oblique').fontSize(7.6)
            .text(`Note: ${noteStr}`, colTestX + 4, curY + 1, { width: contentWidth - 10 });
          curY += 15;
        }

        curY += 4;
      }

      // Closing table rule
      doc.lineWidth(1).strokeColor('#0f172a').moveTo(pageLeft, curY).lineTo(pageRight, curY).stroke();
      curY += 14;

      const uniqueClinicalNotes = Array.from(new Set(
        [report.overallInterpretation, report.clinicalNotes, report.qualityNotes]
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      ));
      if (uniqueClinicalNotes.length > 0) {
        ensureSpace(40, false);
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.4).text('Clinical Interpretation / Pathologist Notes:', pageLeft, curY);
        curY += 12;
        doc.fillColor('#334155').font('Helvetica').fontSize(8)
          .text(uniqueClinicalNotes.join('\n'), pageLeft, curY, { width: contentWidth });
        curY = doc.y + 12;
      }

      // --- FOOTER & DIGITAL VERIFICATION BLOCK ---
      if (curY > doc.page.height - 125) {
        doc.addPage();
        curY = drawTopReportHeader() + 12;
      }

      const sigBlockY = Math.max(curY + 20, doc.page.height - 135);

      // Left disclaimer
      const disclaimerText = isFinalized
        ? '* Computer generated diagnostic medical report. Valid without physical signature if digitally verified.'
        : '* PRELIMINARY / DRAFT REPORT — Pending final Pathologist verification and clinical release.';
      doc.fillColor('#64748b').font('Helvetica-Oblique').fontSize(7.6)
        .text(disclaimerText, pageLeft, sigBlockY + 12, { width: 255 });

      // Right Pathologist signature block
      const sigX = pageRight - 195;
      doc.lineWidth(0.8).strokeColor('#0f172a').moveTo(sigX + 25, sigBlockY).lineTo(pageRight, sigBlockY).stroke();

      const rawPathologistName = report.approvedByName || report.releasedByName || firstTest.verifiedByName || template?.signatureConfig?.signatoryName || 'Authorized Pathologist';
      const formattedPathologist = /^dr\.?\s/i.test(rawPathologistName) || !isFinalized
        ? rawPathologistName
        : `Dr. ${rawPathologistName}`;
      const designation = template?.signatureConfig?.designation || 'Consultant Pathologist & Laboratory Director';

      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.2)
        .text(isFinalized ? formattedPathologist : 'Pending Pathologist Sign-Off', sigX, sigBlockY + 6, { width: 195, align: 'right' });
      doc.fillColor('#334155').font('Helvetica').fontSize(7.8)
        .text(designation, sigX, sigBlockY + 19, { width: 195, align: 'right' });
      doc.fillColor('#64748b').font('Helvetica').fontSize(7.4)
        .text(
          isFinalized
            ? `Digitally Verified: ${formatReportDateTime(report.approvedAt || report.releasedAt || firstTest.verifiedAt || report.updatedAt)}`
            : `Status: ${status}`,
          sigX,
          sigBlockY + 30,
          { width: 195, align: 'right' }
        );

      // End of report marker
      doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(7.6)
        .text('***  E N D   O F   D I A G N O S T I C   R E P O R T  ***', pageLeft, sigBlockY + 52, {
          width: contentWidth,
          align: 'center'
        });

      // Multi-page footers & draft watermark across all buffered pages
      const pageRange = doc.bufferedPageRange();
      const portalFooterLeft = hospitalHeader.websiteUrl || options.portalUrl || template?.footerText || `${labName} — Diagnostic Pathology Portal`;

      for (let i = pageRange.start; i < pageRange.start + pageRange.count; i++) {
        doc.switchToPage(i);

        if (!isFinalized || status === 'SUPERSEDED') {
          const wm = status === 'SUPERSEDED' ? 'SUPERSEDED' : 'DRAFT REPORT';
          doc.save();
          doc.opacity(0.07);
          doc.translate(doc.page.width / 2, doc.page.height / 2);
          doc.rotate(-38);
          doc.font('Helvetica-Bold').fontSize(54).fillColor('#64748b')
            .text(wm, -210, -25, { width: 420, align: 'center' });
          doc.restore();
        }

        const bottomY = doc.page.height - 26;
        doc.fillColor('#475569').font('Helvetica').fontSize(7.5)
          .text(portalFooterLeft, pageLeft, bottomY, { width: contentWidth - 70, lineBreak: false });
        doc.fillColor('#0f172a').font('Helvetica').fontSize(7.5)
          .text(`${i + 1}/${pageRange.count}`, pageRight - 55, bottomY, { width: 55, align: 'right', lineBreak: false });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { generateReportPDF, fetchLogoBufferSafe };
