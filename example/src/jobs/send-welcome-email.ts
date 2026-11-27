import { Job } from 'aldareth';

export class SendWelcomeEmail extends Job<{ email: string; name: string }> {
    static jobName = 'send-welcome-email';

    tries = 3;
    timeout = 10;

    async handle() {
        if (this.data.email.endsWith('@invalid')) throw new Error(`bounce: ${this.data.email}`);
        console.log(`[job] welcome ${this.data.name} <${this.data.email}> attempt=${this.attempt}`);
    }

    failed(error: Error) {
        console.error(`[job] gave up on ${this.data.email}: ${error.message}`);
    }
}
