import { closeDefaultQueue } from 'aldareth';
import { SendWelcomeEmail } from './jobs/send-welcome-email.js';
import { SyncDailyReport } from './jobs/sync-daily-report.js';

const email = process.argv[2] ?? 'user@example.com';

try {
    const emailId = await SendWelcomeEmail.dispatch({ email, name: 'Example User' });
    const reportId = await SyncDailyReport.dispatch({ day: new Date().toISOString().slice(0, 10) });
    console.log(`queued send-welcome-email #${emailId} for ${email}, sync-daily-report #${reportId}`);
} finally {
    await closeDefaultQueue();
}
