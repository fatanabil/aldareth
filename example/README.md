# Example app

A small app that uses the built package the way a real project does: dispatch from a script,
one bounded worker tick, one scheduler tick, a job that retries, and a job that fails on
purpose.

`example/` is not published: the root `package.json` uses a `files` allowlist, so the tarball
only carries `dist`, `migrations`, `CHANGELOG.md`, `README.md` and `package.json`.

## Setup

```bash
# repo root — the example imports the built package
npm run build

cd example
npm install
cp .env.example .env      # adjust ALDARETH_DB_URL if your MySQL is not root@localhost
mysql -uroot -e 'CREATE DATABASE IF NOT EXISTS aldareth_example'

npm run build
npm run migrate
```

MongoDB instead of MySQL: set `ALDARETH_DB_URL=mongodb://127.0.0.1:27017/aldareth_example`
and skip the `CREATE DATABASE` step — the database is created on first write.

`npm run build` uses the `tsc` from the repo root devDependencies.

## Try it

```bash
npm run dispatch
npm run worker
```

`dispatch` queues two jobs; `worker` runs one bounded pass and exits:

```
queued send-welcome-email #1 for user@example.com, sync-daily-report #2
[job] welcome Example User <user@example.com> attempt=1
[job] syncing report for 2026-11-27
[job] report for 2026-11-27 synced
processed=2 timedOut=false skippedByLock=false
```

Retries and the `failed()` hook:

```bash
npm run dispatch bad@invalid
npm run worker
```

The email job throws, so the worker schedules a retry. Each tick is its own process and the
retry is not due yet, so run `npm run worker` again after the backoff (10s, then 60s). On the
third failure the job is marked failed and `failed()` prints
`[job] gave up on bad@invalid: bounce: bad@invalid`.

Scheduler:

```bash
npm run schedule     # dispatches the every-minute job, exits 0
npm run worker
```

Two worker ticks at once — the second one skips on the database lock and exits 0:

```bash
npm run worker & npm run worker
```

Graceful shutdown: run `npm run dispatch`, then `npm run worker` and press `Ctrl+C` while
the report job is running. The worker stops claiming, lets the current job finish, releases
the lock and exits 0.

## Cron

One bounded pass per entry, no `flock` wrapper and no `process.exit()` in app code:

```cron
* * * * * cd /path/to/aldareth/example && node dist/worker.js
* * * * * cd /path/to/aldareth/example && node dist/run-schedule.js
```

`cd` matters: `.env` is read from the working directory.

## Logs and flags

Diagnostics go to stderr; an empty tick writes nothing. The default level is `info` on a TTY
and `warn` elsewhere, so cron only sees retries and failures. `ALDARETH_LOG_LEVEL` and
`ALDARETH_LOG_FORMAT` come from the shell here — `.env` is loaded after the reporter is
built:

```bash
ALDARETH_LOG_LEVEL=debug npm run worker        # lifecycle + per-job lines
ALDARETH_LOG_FORMAT=json npm run worker        # one object per line
```

`worker.ts` uses the library API. The same run through the CLI, with flags:

```bash
npm run work:cli                               # one-shot with --lock
npm run work:cli -- --log=json
npm run work:cli -- --quiet
```

Exit codes: `0` finished, queue empty, or skipped by the lock; `1` fatal error; `2` lock
contention when `--fail-on-lock` is set.
