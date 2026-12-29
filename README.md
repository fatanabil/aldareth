# Aldareth

A job queue and cron scheduler for Node.js, backed by MySQL, MongoDB, or PostgreSQL.

Jobs are plain classes. Your app pushes them into the database, a worker process runs
them. The database is the source of truth — if a worker dies, its jobs come back.

## Requirements

- Node.js >= 20.19 (ESM-only; `require()` from CommonJS needs 20.19+ / 22.12+)
- MySQL 5.7+, MongoDB 5.0+, or PostgreSQL 13+

## Installation

```bash
npm install aldareth
npm install mysql2   # or: pg, or mongodb
```

The database driver is an optional peer dependency: install only the one matching your
database (`mysql2` for MySQL, `pg` for PostgreSQL, `mongodb` for MongoDB). Aldareth itself
ships with just the cron parser, so installing it does not pull in all three drivers.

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

For MongoDB, use a `mongodb://` URI instead; for PostgreSQL, `postgres://` or
`postgresql://`.

### 3. Create the queue storage

```bash
npm run aldareth:migrate
```

Once per database, before the first worker. It creates the table (MySQL, PostgreSQL) or
the indexes (MongoDB).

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

One invocation runs the tasks due for this minute and exits — the cron-friendly default.
Add `--daemon` to keep the old loop running.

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

On a cron-only host (cPanel, shared hosting), point one-minute cron at both entry points.
Each run is one bounded pass and the process exits by itself:

```cron
* * * * * cd /path/to/app && node dist/worker.js --lock
* * * * * cd /path/to/app && node dist/run-schedule.js --lock
```

`cd` matters: `.env` is read from the working directory. No shell `flock` wrapper and no
`process.exit()` in your code are required.

### Concurrency on a cron-only host

A tick can run longer than the default 50 seconds while `--lock` keeps the next tick out,
which is how a cron-only host (cPanel, shared hosting) gets a near-continuous worker
without a supervisor:

```cron
* * * * * cd /path/to/app && node dist/worker.js --lock --max-time=900 --concurrency=4
* * * * * cd /path/to/app && node dist/run-schedule.js --lock
```

`--concurrency=N` (default 1) lets one process handle several jobs at once. Handlers must
be I/O-bound — HTTP, mail, database — since Node runs them on a single thread; CPU-heavy
work still needs a real process manager. Keep the number small on shared hosting.

The lock is still what prevents overlapping ticks, so do not add more cron lines to scale.

Recovery follows the lease, `max-time + 60` seconds: with `--max-time=900`, a job left by a
killed process is picked up again after about 16 minutes. Lower `max-time` when that delay
matters more than fewer restarts.

The same option exists in the library: `work({ concurrency: 4 })`.

### Exit codes

| Exit | Meaning                                                          |
| ---- | ---------------------------------------------------------------- |
| 0    | completed, queue empty, max-time cutoff, or skipped by the lock   |
| 1    | fatal error: config, connection, migrate, uncaught exception      |
| 2    | lock contention when `--fail-on-lock` is set                      |

### Logs

Diagnostics go to stderr; an idle tick writes nothing. The default level is `info` on a TTY
and `warn` elsewhere, so cron only sees retries and failures.

| Flag                                      | Effect                                              |
| ----------------------------------------- | --------------------------------------------------- |
| `--quiet`                                 | silence everything (`--log=none`)                   |
| `--verbose`                               | `debug` level: start/stop, per-job, heartbeat lines |
| `--log=plain\|json\|none`                 | output format; `json` is one object per line        |
| `--log-level=error\|warn\|info\|debug`    | explicit level                                      |

`ALDARETH_LOG_LEVEL` and `ALDARETH_LOG_FORMAT` set the same knobs from the environment.

#### File logs

Pass `--log-file` (or `--log-dir=<path>`, or `ALDARETH_LOG_DIR`) to also write to disk. Console
output is kept; the file is written alongside it with `info` level and `plain` format by default.
Files land in `<cwd>/logs/aldareth/`:

| Flag                              | Effect                                                    |
| --------------------------------- | --------------------------------------------------------- |
| `--log-file`                      | enable file logging (default dir `./logs/aldareth`)       |
| `--log-dir=<path>`                | log directory; also enables file logging                  |
| `--log-channel=single\|daily`     | `single` (default) keeps one file, `daily` opens one a day |
| `--log-file-format=plain\|json`   | file format, independent from `--log`                     |
| `--log-cleanup`                   | enable the daily cleanup task (off by default)            |
| `--log-max-size=5mb`              | `single`: trim oldest lines past this size                |
| `--log-max-lines=N`               | `single`: trim oldest lines past this count               |
| `--log-retention-days=7`          | `daily`: delete day files older than this                 |

`ALDARETH_LOG_CHANNEL`, `ALDARETH_LOG_FILE_FORMAT`, `ALDARETH_LOG_CLEANUP`,
`ALDARETH_LOG_MAX_SIZE`, `ALDARETH_LOG_MAX_LINES` and `ALDARETH_LOG_RETENTION_DAYS` mirror the
flags.

Channels follow Laravel's naming:

- `single` writes `worker.log` / `scheduler.log`. Cleanup keeps the newest tail and drops the
  oldest lines once the file passes `--log-max-size` (default 5MB) or `--log-max-lines`.
- `daily` writes `worker-YYYY-MM-DD.log` / `scheduler-YYYY-MM-DD.log`. Cleanup deletes day
  files older than `--log-retention-days` (default 7).

Cleanup runs once per day from an internal timer (a single check at startup for one-shot cron
ticks, then at each local midnight for long-running processes), per process: the worker trims
`worker*`, the scheduler trims `scheduler*`. It is off by default — without `--log-cleanup` the
file grows unbounded, so enable it (or use `--log-channel=daily`) on any host that runs
continuously.


### Locking and shutdown

`--lock` takes a database advisory lock for the run, so a second cron tick exits 0 without
doing work. It is safe on a shared server: MySQL lock names include the database name,
PostgreSQL advisory lock keys are derived from it. MongoDB locks carry a TTL and are
refreshed while the run is active. Use `--lock-key` to name the lock, or `--fail-on-lock`
to exit 2 instead of 0 on contention.

Workers handle SIGTERM/SIGINT: they stop claiming, let the current job settle, release the
lock, and close the connection. `--heartbeat` emits a heartbeat event (debug level) every
30 seconds.

Run `migrate` once, as many workers as you like, and one scheduler. Workers coordinate
through the database, so several can run at the same time without processing a job twice.
A worker killed mid-job loses nothing: the job stays locked until its lease expires and the
next worker picks it up.

## Troubleshooting

| Message / symptom                       | Fix                                                              |
| --------------------------------------- | ---------------------------------------------------------------- |
| `Database connection is not configured` | Set `ALDARETH_DB_URL` or create `<cwd>/.env`                     |
| `Missing driver package "..."`          | Run `npm install mysql2` (or `pg` / `mongodb`)                   |
| `dispatch() result was not awaited`     | `await Job.dispatch(...)`                                        |
| `Table 'aldareth_jobs' doesn't exist`   | Run `npm run aldareth:migrate`                                   |
| Jobs stay `processing` after a crash    | Wait for the lease to expire, or restart workers                 |
| Scheduler dispatches twice              | Run exactly one scheduler, or use `--lock`                       |
| Cron sends mail every minute            | Use `--quiet` (or drop `--daemon`); an idle tick is silent        |
| Process count keeps growing             | Run one-shot with `--lock`; do not put a worker loop in cron     |

## License

ISC
