import { createAldareth } from 'aldareth';
import { SendWelcomeEmail } from './jobs/send-welcome-email.js';
import { SyncDailyReport } from './jobs/sync-daily-report.js';

export default createAldareth({
    jobs: [SendWelcomeEmail, SyncDailyReport],
    schedule: (schedule) => {
        schedule.job(SendWelcomeEmail, { email: 'cron@example.com', name: 'Cron' }).everyMinute();
        schedule.job(SyncDailyReport, { day: 'today' }).dailyAt('02:00').withoutOverlapping();
    },
});
