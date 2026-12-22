const cron = require('node-cron');
const Hospital = require('../models/hospital.model');
const { getTenantConnection } = require('../db/tenantDb');
const { getTenantModels } = require('../db/tenantModels');
const { sendVaccinationReminderEmail } = require('./vaccinationEmail.service');

let dailyReminderTask = null;
let isRunInProgress = false;

/**
 * Convert a Date into IST YYYY-MM-DD calendar day number (days since epoch)
 * so 0, 1, and 30 day diffs match exact India calendar dates cleanly.
 */
function toIstDayNumber(dateInput) {
    const d = new Date(dateInput);
    if (Number.isNaN(d.getTime())) return null;
    const istStr = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
    const [y, m, day] = istStr.split('-').map(Number);
    if (!y || !m || !day) return null;
    return Math.floor(Date.UTC(y, m - 1, day) / 86400000);
}

/**
 * Inspect all pending vaccinations across active hospitals and send due reminders
 * (30 days before, 1 day before, same day), marking each flag atomically after sending.
 */
async function runDailyVaccinationReminders(referenceDate = new Date()) {
    if (isRunInProgress) {
        return { skipped: true, reason: 'ALREADY_RUNNING' };
    }
    isRunInProgress = true;
    const summary = { checked: 0, sentSevenDays: 0, sentOneDay: 0, sentSameDay: 0, errors: 0 };

    try {
        const todayNum = toIstDayNumber(referenceDate);
        if (todayNum === null) return summary;

        const hospitals = await Hospital.find({ status: { $ne: 'Inactive' } })
            .select('_id name address city state phone email')
            .lean();

        for (const hosp of hospitals) {
            try {
                const tenantDb = await getTenantConnection(hosp._id);
                const { VaccinationRecord, User } = getTenantModels(tenantDb);
                if (!VaccinationRecord) continue;

                const pendingRecords = await VaccinationRecord.find({
                    hospitalId: hosp._id,
                    status: 'pending'
                }).lean();

                if (!pendingRecords || pendingRecords.length === 0) continue;

                const missingEmailPatientIds = [...new Set(
                    pendingRecords
                        .filter(r => !r.parentEmail && r.patientId)
                        .map(r => String(r.patientId))
                )];
                const patientMap = new Map();
                if (missingEmailPatientIds.length > 0 && User) {
                    const users = await User.find({ _id: { $in: missingEmailPatientIds } })
                        .select('name email patientId mrn')
                        .lean();
                    users.forEach(u => patientMap.set(String(u._id), u));
                }

                const hospitalAddress = [hosp.address, hosp.city, hosp.state].filter(Boolean).join(', ');

                for (const rec of pendingRecords) {
                    summary.checked += 1;
                    const dueNum = toIstDayNumber(rec.dueDate);
                    if (dueNum === null) continue;

                    const diffDays = dueNum - todayNum;
                    let reminderType = null;
                    if (diffDays === 7 && !rec.remindersSent?.sevenDaysBefore) {
                        reminderType = 'sevenDaysBefore';
                    } else if (diffDays === 1 && !rec.remindersSent?.oneDayBefore) {
                        reminderType = 'oneDayBefore';
                    } else if (diffDays === 0 && !rec.remindersSent?.sameDay) {
                        reminderType = 'sameDay';
                    }
                    if (!reminderType) continue;

                    const fallbackUser = patientMap.get(String(rec.patientId));
                    const targetEmail = (rec.parentEmail || fallbackUser?.email || '').trim();
                    if (!targetEmail || !/^\S+@\S+\.\S+$/.test(targetEmail)) continue;

                    const sendResult = await sendVaccinationReminderEmail({
                        reminderType,
                        hospitalId: hosp._id,
                        childName: rec.patientName || fallbackUser?.name || 'Child',
                        parentEmail: targetEmail,
                        mrn: rec.patientMrn || fallbackUser?.patientId || fallbackUser?.mrn || '',
                        vaccineName: rec.vaccineName,
                        doseNumber: rec.doseNumber,
                        dueDate: rec.dueDate,
                        hospitalName: hosp.name,
                        hospitalAddress,
                        hospitalPhone: hosp.phone
                    });

                    if (sendResult?.sent) {
                        await VaccinationRecord.updateOne(
                            { _id: rec._id },
                            {
                                $set: {
                                    [`remindersSent.${reminderType}`]: true,
                                    ...(rec.parentEmail ? {} : { parentEmail: targetEmail.toLowerCase() })
                                }
                            }
                        );
                        if (reminderType === 'sevenDaysBefore') summary.sentSevenDays += 1;
                        else if (reminderType === 'oneDayBefore') summary.sentOneDay += 1;
                        else if (reminderType === 'sameDay') summary.sentSameDay += 1;
                    }
                }
            } catch (hospErr) {
                summary.errors += 1;
                console.warn(`[vaccination-cron] Hospital ${hosp._id} check error:`, hospErr.message);
            }
        }
    } catch (err) {
        summary.errors += 1;
        console.error('[vaccination-cron] Daily reminder sweep failed:', err.message);
    } finally {
        isRunInProgress = false;
    }

    return summary;
}

/**
 * Start daily 09:00 AM IST vaccination email reminder job.
 */
function startVaccinationReminderCron() {
    if (dailyReminderTask) return dailyReminderTask;

    dailyReminderTask = cron.schedule(
        '0 9 * * *',
        () => {
            console.log('💉 [Vaccination Cron] Running daily 09:00 AM IST immunization reminder check...');
            runDailyVaccinationReminders()
                .then((res) => console.log('✅ [Vaccination Cron] Daily summary:', res))
                .catch((err) => console.error('❌ [Vaccination Cron] Error:', err.message));
        },
        {
            scheduled: true,
            timezone: 'Asia/Kolkata'
        }
    );

    console.log('✅ [Vaccination Cron] Scheduled daily email reminders at 09:00 AM IST (Asia/Kolkata)');
    return dailyReminderTask;
}

function stopVaccinationReminderCron() {
    if (dailyReminderTask) {
        dailyReminderTask.stop();
        dailyReminderTask = null;
    }
}

module.exports = {
    startVaccinationReminderCron,
    stopVaccinationReminderCron,
    runDailyVaccinationReminders,
    toIstDayNumber
};
