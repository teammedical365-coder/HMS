const { transporter } = require('./email.service');
const { isDemoAccount, isPredefinedDemoEmail } = require('../config/demoConfig');
const { isPacificDemoEmail } = require('../config/pacificDemoConfig');

function isDemoRecipient(email) {
    if (!email || typeof email !== 'string') return false;
    const clean = email.toLowerCase().trim();
    return isPacificDemoEmail(clean) ||
        isPredefinedDemoEmail(clean) ||
        isDemoAccount(clean) ||
        clean.endsWith('@demo.com') ||
        clean.endsWith('@medical365.com');
}

function formatIndiaDate(dateVal) {
    if (!dateVal) return 'Not Scheduled';
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return 'Not Scheduled';
    return d.toLocaleDateString('en-IN', {
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Kolkata'
    });
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function isSmtpConfigured() {
    return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

/**
 * Send clean HTML confirmation email immediately when a vaccination dose is completed.
 * Never throws; returns { sent, reason } status metadata.
 */
async function sendVaccinationConfirmationEmail({
    hospitalId,
    childName,
    parentEmail,
    mrn,
    vaccineName,
    doseNumber,
    administeredDate,
    batchNumber,
    givenByName,
    nextVaccineName,
    nextDoseDate,
    hospitalName,
    hospitalAddress,
    hospitalPhone
}) {
    try {
        if (!parentEmail || !/^\S+@\S+\.\S+$/.test(String(parentEmail).trim())) {
            return {
                sent: false,
                reason: 'NO_VALID_EMAIL',
                error: 'No valid parent/patient email address provided.'
            };
        }
        if (isDemoRecipient(parentEmail)) {
            console.log(`[vaccination-email] [DEMO SAFEGUARD] Skipped confirmation email for synthetic demo address: ${parentEmail}`);
            return {
                sent: false,
                simulated: true,
                reason: 'DEMO_RECIPIENT_SKIPPED',
                error: 'Synthetic demo email addresses (@demo.com / demo sandbox) do not receive external emails.'
            };
        }
        if (!isSmtpConfigured()) {
            console.warn('[vaccination-email] SMTP not configured — skipping confirmation email.');
            return {
                sent: false,
                reason: 'SMTP_NOT_CONFIGURED',
                error: 'SMTP server credentials are not configured.'
            };
        }

        const safeHospital = escapeHtml(hospitalName || 'Medical365 Clinic & Hospital');
        const safeChild = escapeHtml(childName || 'Child');
        const safeMrn = escapeHtml(mrn || 'N/A');
        const safeVaccine = escapeHtml(vaccineName || 'Vaccine');
        const safeBatch = escapeHtml(batchNumber || 'Standard Lot');
        const safeGivenBy = escapeHtml(givenByName || 'Immunization Clinic Staff');
        const givenOnStr = formatIndiaDate(administeredDate || new Date());
        const hasNext = Boolean(nextDoseDate);
        const nextDueStr = hasNext ? formatIndiaDate(nextDoseDate) : null;
        const safeNextVaccine = escapeHtml(nextVaccineName || 'Next Scheduled Dose');
        const clinicContact = [hospitalAddress, hospitalPhone ? `Ph: ${hospitalPhone}` : ''].filter(Boolean).join(' • ');

        const htmlBody = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:'Segoe UI',Roboto,Arial,sans-serif;color:#1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px;background:#f1f5f9;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(15,23,42,0.08);">
          <tr>
            <td style="background:linear-gradient(135deg,#0f766e 0%,#0284c7 100%);padding:26px 32px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;opacity:0.9;">Immunization Confirmation</div>
              <h1 style="margin:6px 0 0;font-size:22px;font-weight:800;">${safeHospital}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <div style="display:inline-block;padding:5px 12px;background:#dcfce7;color:#15803d;border-radius:999px;font-size:12px;font-weight:700;margin-bottom:14px;">
                ✓ Dose Administered Successfully
              </div>
              <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#334155;">
                Dear Parent / Guardian, this confirms that <strong>${safeChild}</strong> (MRN: <strong>${safeMrn}</strong>) received the following immunization today:
              </p>

              <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:20px;">
                <tr>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#64748b;width:42%;">Vaccine & Dose</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:700;color:#0f172a;">${safeVaccine} (Dose #${Number(doseNumber) || 1})</td>
                </tr>
                <tr>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#64748b;">Date Administered</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:600;color:#0f172a;">${escapeHtml(givenOnStr)}</td>
                </tr>
                <tr>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#64748b;">Batch Number</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:600;color:#0f172a;">${safeBatch}</td>
                </tr>
                <tr>
                  <td style="padding:12px 16px;font-size:13px;color:#64748b;">Administered By</td>
                  <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#0f172a;">${safeGivenBy}</td>
                </tr>
              </table>

              ${hasNext ? `
              <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:16px 20px;margin-bottom:20px;">
                <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#1d4ed8;letter-spacing:0.5px;">Next Scheduled Vaccine</div>
                <div style="margin-top:6px;font-size:16px;font-weight:800;color:#1e3a8a;">${safeNextVaccine} — Due on ${escapeHtml(nextDueStr)}</div>
                <div style="margin-top:4px;font-size:13px;color:#475569;">Automated email reminders will be sent 7 days before, 1 day before, and on the morning of the due date.</div>
              </div>` : `
              <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:16px 20px;margin-bottom:20px;">
                <div style="font-size:14px;font-weight:700;color:#166534;">Vaccination course completed — no further follow-up doses scheduled at this time.</div>
              </div>`}

              <p style="margin:0;font-size:13px;color:#64748b;line-height:1.5;">
                Please keep this email for your child's immunization record.${clinicContact ? ` For queries or rescheduling, contact ${escapeHtml(clinicContact)}.` : ''}
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#0f172a;padding:18px 32px;text-align:center;color:#94a3b8;font-size:12px;">
              ${safeHospital} • Powered by <strong style="color:#2dd4bf;">Medical365 HMS</strong>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

        const fromEmail = process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;
        const info = await transporter.sendMail({
            from: `"${hospitalName || 'Medical365 Immunization'}" <${fromEmail}>`,
            to: String(parentEmail).trim(),
            subject: `Vaccination Confirmed: ${vaccineName} (Dose #${doseNumber}) for ${childName}`,
            text: `${hospitalName || 'Medical365'}: ${childName} received ${vaccineName} (Dose #${doseNumber}) on ${givenOnStr}. Batch: ${batchNumber || 'N/A'}. ${hasNext ? `Next vaccine: ${nextVaccineName || 'Next Scheduled Dose'} — Due on ${nextDueStr}.` : 'Vaccination course completed — no further follow-up doses scheduled.'}`,
            html: htmlBody
        });

        console.log(`[vaccination-email] Confirmation sent to ${parentEmail} | messageId=${info?.messageId || 'n/a'} (${vaccineName} for ${childName})`);
        return { sent: true, messageId: info?.messageId || null, reason: 'SENT' };
    } catch (err) {
        console.error('[vaccination-email] Confirmation send error:', err?.code || '', err?.responseCode || '', err?.message || err);
        return { sent: false, reason: 'SMTP_SEND_FAILED', error: err?.message || 'SMTP send failed' };
    }
}

/**
 * Send scheduled HTML reminder email (30 days before, 1 day before, or same day).
 */
async function sendVaccinationReminderEmail({
    reminderType, // 'thirtyDaysBefore' | 'oneDayBefore' | 'sameDay'
    hospitalId,
    childName,
    parentEmail,
    mrn,
    vaccineName,
    doseNumber,
    dueDate,
    hospitalName,
    hospitalAddress,
    hospitalPhone
}) {
    try {
        if (!parentEmail || !/^\S+@\S+\.\S+$/.test(String(parentEmail).trim())) {
            return { sent: false, reason: 'NO_VALID_EMAIL', error: 'No valid email address provided.' };
        }
        if (isDemoRecipient(parentEmail)) {
            console.log(`[vaccination-email] [DEMO SAFEGUARD] Skipped ${reminderType} reminder for synthetic demo address: ${parentEmail}`);
            return { sent: false, simulated: true, reason: 'DEMO_RECIPIENT_SKIPPED' };
        }
        if (!isSmtpConfigured()) {
            console.warn('[vaccination-email] SMTP not configured — skipping reminder email.');
            return { sent: false, reason: 'SMTP_NOT_CONFIGURED' };
        }

        const badgeMap = {
            sevenDaysBefore: {
                title: '7-Day Advance Immunization Reminder',
                pill: 'Due in 7 Days (1 Week)',
                pillBg: '#e0f2fe',
                pillColor: '#0369a1',
                lead: 'This is a friendly 1-week advance reminder for your child’s upcoming vaccination.'
            },
            thirtyDaysBefore: {
                title: '30-Day Advance Immunization Reminder',
                pill: 'Due in 30 Days',
                pillBg: '#e0f2fe',
                pillColor: '#0369a1',
                lead: 'This is a friendly 30-day advance reminder for your child’s upcoming vaccination.'
            },
            oneDayBefore: {
                title: 'Tomorrow: Immunization Due',
                pill: 'Due Tomorrow',
                pillBg: '#fef3c7',
                pillColor: '#b45309',
                lead: 'Your child’s scheduled vaccination is due tomorrow. Please plan a visit to our clinic.'
            },
            sameDay: {
                title: 'Today: Immunization Due',
                pill: 'Due Today',
                pillBg: '#fee2e2',
                pillColor: '#b91c1c',
                lead: 'Your child’s scheduled vaccination is due today. Please visit the clinic to complete this dose.'
            }
        };

        const cfg = badgeMap[reminderType] || badgeMap.sameDay;
        const safeHospital = escapeHtml(hospitalName || 'Medical365 Clinic & Hospital');
        const safeChild = escapeHtml(childName || 'Child');
        const safeMrn = escapeHtml(mrn || 'N/A');
        const safeVaccine = escapeHtml(vaccineName || 'Vaccine');
        const dueStr = formatIndiaDate(dueDate);
        const clinicContact = [hospitalAddress, hospitalPhone ? `Ph: ${hospitalPhone}` : ''].filter(Boolean).join(' • ');

        const htmlBody = `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:'Segoe UI',Roboto,Arial,sans-serif;color:#1e293b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px;background:#f1f5f9;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(15,23,42,0.08);">
          <tr>
            <td style="background:linear-gradient(135deg,#1d4ed8 0%,#0284c7 100%);padding:26px 32px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;opacity:0.9;">${escapeHtml(cfg.title)}</div>
              <h1 style="margin:6px 0 0;font-size:22px;font-weight:800;">${safeHospital}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <div style="display:inline-block;padding:5px 12px;background:${cfg.pillBg};color:${cfg.pillColor};border-radius:999px;font-size:12px;font-weight:700;margin-bottom:14px;">
                ${escapeHtml(cfg.pill)}
              </div>
              <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#334155;">
                Dear Parent / Guardian, ${escapeHtml(cfg.lead)}
              </p>

              <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:20px;">
                <tr>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#64748b;width:42%;">Child Name (MRN)</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:700;color:#0f172a;">${safeChild} (${safeMrn})</td>
                </tr>
                <tr>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#64748b;">Vaccine & Dose</td>
                  <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:700;color:#0f172a;">${safeVaccine} (Dose #${Number(doseNumber) || 1})</td>
                </tr>
                <tr>
                  <td style="padding:12px 16px;font-size:13px;color:#64748b;">Scheduled Due Date</td>
                  <td style="padding:12px 16px;font-size:14px;font-weight:800;color:#1d4ed8;">${escapeHtml(dueStr)}</td>
                </tr>
              </table>

              <p style="margin:0;font-size:13px;color:#64748b;line-height:1.5;">
                Please bring your immunization card when visiting.${clinicContact ? ` Clinic Details: ${escapeHtml(clinicContact)}.` : ''}
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#0f172a;padding:18px 32px;text-align:center;color:#94a3b8;font-size:12px;">
              ${safeHospital} • Automated Immunization Care by <strong style="color:#38bdf8;">Medical365 HMS</strong>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

        const fromEmail = process.env.MAIL_FROM || process.env.SMTP_FROM || process.env.SMTP_USER;
        const info = await transporter.sendMail({
            from: `"${hospitalName || 'Medical365 Immunization'}" <${fromEmail}>`,
            to: String(parentEmail).trim(),
            subject: `[${cfg.pill}] ${vaccineName} (Dose #${doseNumber}) for ${childName} — ${dueStr}`,
            text: `${hospitalName || 'Medical365'}: ${cfg.lead} Child: ${childName} (${mrn || 'N/A'}), Vaccine: ${vaccineName} Dose #${doseNumber}, Due Date: ${dueStr}. ${clinicContact}`,
            html: htmlBody
        });

        console.log(`[vaccination-email] ${reminderType} reminder sent to ${parentEmail} | messageId=${info?.messageId || 'n/a'} (${vaccineName} for ${childName})`);
        return { sent: true, messageId: info?.messageId || null, reason: 'SENT' };
    } catch (err) {
        console.error(`[vaccination-email] ${reminderType} send error:`, err?.code || '', err?.responseCode || '', err?.message || err);
        return { sent: false, reason: 'SMTP_SEND_FAILED', error: err?.message || 'SMTP send failed' };
    }
}

module.exports = {
    sendVaccinationConfirmationEmail,
    sendVaccinationReminderEmail,
    formatIndiaDate
};
