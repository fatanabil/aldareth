import { Job } from 'aldareth';

export class SyncDailyReport extends Job<{ day: string }> {
    static jobName = 'sync-daily-report';

    tries = 2;
    backoff = [10, 60];
    timeout = 30;

    async handle() {
        console.log(`[job] syncing report for ${this.data.day}`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        console.log(`[job] report for ${this.data.day} synced`);
    }
}
