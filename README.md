# Aldareth

A job queue and cron scheduler for Node.js, backed by MySQL or MongoDB.

Jobs are plain classes. Your app pushes them into the database, a worker process runs
them. The database is the source of truth — if a worker dies, its jobs come back.

## Requirements

- Node.js >= 20
- MySQL 5.7+ or MongoDB 5.0+

## Installation

```bash
npm install aldareth
```

## Quick start

### 1. Scaffold the files

```bash
npx aldareth init
```

This creates a config module, an example job, a worker and a scheduler entry point, a
`.env`, and three npm scripts. It also installs `tsx`, the TypeScript runner the scripts
use. Nothing that already exists is overwritten, so it is safe to run twice.

It asks where the files should go — press Enter to keep `src`. To skip the prompt:

```bash
npx aldareth init --dir=app/queue
```

### 2. Point it at your database

```bash
# .env
ALDARETH_DB_URL=mysql://root:secret@127.0.0.1:3306/aldareth
```

For MongoDB, use a `mongodb://` URI instead.

### 3. Create the queue storage

```bash
npm run aldareth:migrate
```

Once per database, before the first worker. It creates the table (MySQL) or the indexes
(MongoDB).

### 4. Run a worker

```bash
npm run aldareth:worker
```

The worker picks up the example job created by `init` and runs it. That is the whole loop.

### 5. Dispatch from your app

```ts
import { ExampleJob } from "./jobs/example-job.js";

await ExampleJob.dispatch({ message: "hello" });
```

Always `await` the dispatch. The worker picks the job up, runs `handle()`, and removes it
when it is done.

## Writing your own jobs

A job is a class with a unique name and a `handle()` method.

```ts
// src/jobs/send-email.ts
import { Job } from "aldareth";

export class SendEmailJob extends Job<{ to: string; subject: string }> {
    static jobName = "send-email";

    async handle() {
        await sendEmail(this.data.to, this.data.subject);
    }
}
```

Register it in the config module, then dispatch it from anywhere:

```ts
// src/aldareth.ts
import { createAldareth } from "aldareth";
import { SendEmailJob } from "./jobs/send-email.js";

export default createAldareth({
    jobs: [SendEmailJob],
});
```

```ts
await SendEmailJob.dispatch({ to: "user@example.com", subject: "Hello" });
```

The type parameter on `Job` checks the payload when you dispatch it. Jobs are retried
automatically: 3 attempts by default, waiting 10, 60, then 300 seconds between tries.
Payload data must be JSON-serializable.

## Scheduling

To run a job on a schedule, add it to `src/schedule.ts`:

```ts
import { Schedule } from "aldareth";
import { SendReportJob } from "./jobs/send-report.js";

const schedule = new Schedule();

schedule.job(SendReportJob).dailyAt("08:00");

export default schedule;
```

Run it in a second process:

```bash
npm run aldareth:schedule
```

Other frequencies: `everyMinute()`, `everyFiveMinutes()`, `hourlyAt(minute)`,
`weeklyOn(day, time)`, `monthlyOn(day, time)`. A `timezone` option sets the timezone for
the whole schedule.

## Going to production

Build first and run the compiled files — no TypeScript loader involved:

```json
{
    "scripts": {
        "aldareth:migrate": "aldareth migrate",
        "aldareth:worker": "node dist/worker.js",
        "aldareth:schedule": "node dist/run-schedule.js"
    }
}
```

Run `migrate` once, as many workers as you like, and exactly one scheduler. Workers
coordinate through the database, so several can run at the same time without processing a
job twice. A worker killed mid-job loses nothing: the job stays locked until its lease
expires and the next worker picks it up.

## Troubleshooting

| Message / symptom                       | Fix                                              |
| --------------------------------------- | ------------------------------------------------ |
| `Database connection is not configured` | Set `ALDARETH_DB_URL` or create `<cwd>/.env`     |
| `dispatch() result was not awaited`     | `await Job.dispatch(...)`                        |
| `Table 'aldareth_jobs' doesn't exist`   | Run `npm run aldareth:migrate`                   |
| Jobs stay `processing` after a crash    | Wait for the lease to expire, or restart workers |
| Scheduler dispatches twice              | Run exactly one scheduler process                |

## License

ISC
