# Changelog

## 0.2.0-beta.4

- `mysql2`, `pg` and `mongodb` are now optional peer dependencies loaded on demand, so
  installing `aldareth` no longer installs all three database drivers; install the one
  your project uses (`npm install mysql2`, `npm install pg`, or `npm install mongodb`)
- `AldarethConfig.connection` and `MongoDriverOptions.clientOptions` accept local
  structural option types (`MysqlConnectionOptions`, `MongoConnectionOptions`) instead
  of importing driver types, so TypeScript works without the unused drivers installed

## 0.2.0-beta.3

- File logging for the worker and scheduler: `--log-file` (or `ALDARETH_LOG_DIR`) writes
  `worker.log` / `scheduler.log` under `logs/aldareth`, keeping console output; pick a
  `single` or `daily` channel with `--log-channel`
- Automatic cleanup per channel, driven by an internal daily timer (`--log-cleanup`):
  `single` truncates the oldest lines past `--log-max-size` or `--log-max-lines`, `daily`
  deletes day files older than `--log-retention-days`
- `concurrency` option (`--concurrency=N`, `work({ concurrency })`) lets one worker process
  handle several jobs at once; each job still obeys the shared max-time deadline and lease
- PostgreSQL driver with the same claim/lease/fencing protocol as MySQL and MongoDB;
  the connection is a `postgres://` or `postgresql://` URI, and `ALDARETH_DRIVER=postgres`
  selects it explicitly

## 0.2.0-beta.2

- `work()` no longer closes the database driver: the worker is reusable, and the owner of
  the driver closes it via `close()`. `closeDefaultQueue()` releases a lazily created
  queue, so a cron script no longer needs `process.exit()`
- `schedule:run` defaults to one-shot; add `--daemon` for the old loop (`--once` is still
  accepted as a no-op)
- Reaching `maxTime` no longer sets exit code 1. `--fail-on-timeout` restores the old
  behavior; exit codes are 0 (ok/skip), 1 (fatal), 2 (lock contention with `--fail-on-lock`)
- `--lock` takes a database advisory lock for the run: MySQL `GET_LOCK` scoped to the
  database, MongoDB lease with a refresh heartbeat
- Workers handle SIGTERM/SIGINT (stop claiming, settle the current job, release the lock)
  and can emit a heartbeat with `--heartbeat`
- Log output goes to stderr with levels (`error`, `warn`, `info`, `debug`) and formats
  (`pretty`, `plain`, `json`, `none`); an idle cron tick writes nothing
- The CLI no longer prints a summary line per tick; the reporter emits one summary event
  only when a run processed something
- `init` scaffolds cron-safe `worker.ts` and `run-schedule.ts` entry points
- `engines.node` is now `>=20.19` (ESM-only, `require()` floor)

## 0.1.0-beta.3

- The library loads `.env` from the working directory when `ALDARETH_DB_URL` is unset — existing variables are never overridden; `ALDARETH_NO_DOTENV=1` disables it
- `init` scaffolds the npm scripts as `aldareth:migrate`, `aldareth:worker` and `aldareth:schedule` so they cannot collide with the app's own `migrate`/`worker` scripts
- The README uses the same script names throughout

## 0.1.0-beta.2

- MongoDB driver with the same claim/lease/fencing protocol as MySQL
- Config resolved from `ALDARETH_DB_URL`, `ALDARETH_DRIVER` and `ALDARETH_PREFIX` — the env wins over the config module
- `Job.dispatch()` works from the env alone, no config module needed
- Warning when a dispatch result is not awaited
- CLI `init` command: scaffolds the config module, the worker and scheduler entry points, `.env` and the npm scripts
- CLI `init` asks for the target folder; `--dir` answers it without a prompt
- CLI `schedule:run --once` for cron-driven hosts
- CLI resolves the TypeScript loader from the consumer project, so `queue:work` works in a TypeScript app
- README rewritten as a linear quick start

## 0.1.0-beta.1

- Initial beta release: MySQL-backed queue, worker and cron scheduler
