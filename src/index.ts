import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { Job, JobClass, DispatchOptions } from './core/job.js';
import { MysqlDriver } from './drivers/mysql/mysql-driver.js';
import { createDriver, driverFromUri, resolveDriver } from './drivers/resolve.js';
import { Registry } from './core/registry.js';
import { Queue, setDefaultQueue, getDefaultQueue, closeDefaultQueue } from './core/queue.js';
import { Worker } from './worker/worker.js';
import { Schedule, consoleScheduleReporter, type ScheduleEvent } from './scheduler/schedule.js';
import type { Lock, LockOptions, QueueDriver } from './drivers/driver.js';
import type { MysqlConnectionOptions } from './drivers/load-driver.js';

export interface AldarethConfigOptions {
    prefix?: string;
    removeOnComplete?: boolean;
}

export type ScheduleConfig =
    | Schedule
    | string
    | ((schedule: Schedule) => void);

export type DriverKind = 'mysql' | 'mongodb' | 'postgres';

export interface AldarethConfig {
    /** Connection URI: mysql://, mongodb:// or postgres://. MySQL pool options are also accepted. ALDARETH_DB_URL takes precedence over a URI. */
    connection?: string | MysqlConnectionOptions;
    /** Driver to use. ALDARETH_DRIVER takes precedence; otherwise it follows the URI scheme. */
    driver?: DriverKind;
    jobs: JobClass[];
    opts?: AldarethConfigOptions;
    schedule?: ScheduleConfig;
}

export interface WorkOptions {
    stopWhenEmpty?: boolean;
    maxTime?: number;
    maxJobs?: number;
    queues?: string[];
    /** Jobs handled at the same time in this process. Handlers must be I/O-bound to benefit. */
    concurrency?: number;
    /** Set `process.exitCode = 1` when the run ends on the max-time cutoff. */
    failOnTimeout?: boolean;
    lock?: LockOptions;
    /** Defaults to `true` for an instance-created worker. */
    handleSignals?: boolean;
    heartbeatMs?: number;
}

export interface ScheduleRunOptions {
    intervalMs?: number;
    onEvent?: (e: ScheduleEvent) => void;
    /** Run the tasks due for this minute, then return — for cron-driven hosts. */
    once?: boolean;
    lock?: LockOptions | boolean;
    /** For the standalone `scheduleRun`: keep the lazily created queue open. */
    closeQueue?: boolean;
}

export interface Aldareth {
    queue: Queue;
    registry: Registry;
    driver: QueueDriver;
    work(opts?: WorkOptions): Promise<{ processed: number; timedOut: boolean; skippedByLock?: boolean }>;
    scheduleRun(opts?: ScheduleRunOptions): Promise<void>;
    close(): Promise<void>;
}

export const defineConfig = (c: AldarethConfig) => c;

export { driverFromUri, resolveDriver };

async function resolveSchedule(config: ScheduleConfig | undefined): Promise<Schedule | undefined> {
    if (!config) return undefined;

    if (config instanceof Schedule) return config;

    if (typeof config === 'string') {
        const url = pathToFileURL(path.resolve(process.cwd(), config)).href;
        const mod = await import(url);
        if (mod.default instanceof Schedule) return mod.default;
        throw new Error(`Module '${config}' must export a Schedule instance`);
    }

    // callback function
    const schedule = new Schedule();
    config(schedule);
    return schedule;
}

interface ScheduleContext {
    driver?: QueueDriver;
    closeAfter?: boolean;
}

function scheduleLockOptions(opts: ScheduleRunOptions): LockOptions | undefined {
    if (!opts.lock) return undefined;
    return typeof opts.lock === 'object' ? opts.lock : {};
}

async function acquireScheduleLock(opts: ScheduleRunOptions, ctx: ScheduleContext): Promise<Lock | null> {
    const cfg = scheduleLockOptions(opts);
    if (!cfg) return null;
    const tryLock = ctx.driver?.tryLock?.bind(ctx.driver);
    if (!tryLock) throw new Error('Locking requires a driver that implements tryLock()');
    const ttl = cfg.ttlSeconds ?? Math.ceil((opts.intervalMs ?? 60_000) / 1000) + 120;
    return tryLock(cfg.key ?? 'scheduler', ttl);
}

/** Single scheduler loop shared by the instance method and the standalone function. */
async function runSchedule(schedule: Schedule, opts: ScheduleRunOptions, ctx: ScheduleContext): Promise<void> {
    if (opts.onEvent || !schedule.opts.onEvent) {
        schedule.opts = { ...schedule.opts, onEvent: opts.onEvent ?? consoleScheduleReporter };
    }
    const emit = schedule.opts.onEvent ?? (() => {});

    const lockCfg = scheduleLockOptions(opts);
    const lock = await acquireScheduleLock(opts, ctx);
    if (lockCfg && !lock) {
        emit({ type: 'schedule:skipped-lock', key: lockCfg.key ?? 'scheduler' });
        return;
    }

    const report = (result: { dispatched: number; ran: number; failed: number }) => {
        if (result.dispatched || result.ran || result.failed) {
            emit({ type: 'schedule:run', dispatched: result.dispatched, ran: result.ran, failed: result.failed });
        }
    };

    let running = true;
    const stop = () => {
        running = false;
    };
    const loop = !opts.once;
    if (loop) {
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
    }

    try {
        report(await schedule.run());
        if (!loop) return;

        const intervalMs = opts.intervalMs ?? 60_000;
        while (running) {
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
            if (!running) break;
            try {
                report(await schedule.run());
            } catch (err) {
                emit({ type: 'schedule:error', task: 'schedule', error: err });
            }
        }
    } finally {
        if (loop) {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
        }
        await lock?.release();
        if (ctx.closeAfter) await closeDefaultQueue();
    }
}

export function createAldareth(config: AldarethConfig): Aldareth {
    const driver = createDriver(config);
    const registry = new Registry();
    config.jobs.forEach((j) => registry.register(j));
    const queue = new Queue(driver);
    setDefaultQueue(queue);

    async function work(opts: WorkOptions = {}) {
        const maxTime = opts.maxTime ?? 50;
        const worker = new Worker(driver, registry, {
            queues: opts.queues,
            maxTimeMs: maxTime * 1000,
            maxJobs: opts.maxJobs,
            stopWhenEmpty: opts.stopWhenEmpty,
            concurrency: opts.concurrency,
            leaseSeconds: maxTime + 60,
            lock: opts.lock,
            handleSignals: opts.handleSignals ?? true,
            heartbeatMs: opts.heartbeatMs,
        });
        const result = await worker.run();
        if (opts.failOnTimeout && result.timedOut) process.exitCode = 1;
        return result;
    }

    let _schedule: Schedule | undefined;
    let _scheduleResolved = false;

    async function scheduleRun(opts: ScheduleRunOptions = {}) {
        if (!_scheduleResolved) {
            _schedule = await resolveSchedule(config.schedule);
            _scheduleResolved = true;
        }
        if (!_schedule) throw new Error('No schedule configured');
        if (!_schedule.opts.hasActive) {
            _schedule.opts = { ..._schedule.opts, hasActive: (jobName) => driver.hasActive(jobName) };
        }
        await runSchedule(_schedule, opts, { driver });
    }

    let closing: Promise<void> | undefined;
    function close() {
        return (closing ??= queue.close());
    }

    return { queue, registry, driver, work, scheduleRun, close };
}

export async function scheduleRun(schedule: Schedule, opts: ScheduleRunOptions = {}) {
    const closeAfter = opts.once === true && opts.closeQueue !== false;
    const driver = opts.lock ? getDefaultQueue().driver : undefined;
    await runSchedule(schedule, opts, { driver, closeAfter });
}

export { Job, Queue, Registry, MysqlDriver, getDefaultQueue, closeDefaultQueue };
export { createFileLogStream, startLogCleanup } from './core/file-log.js';
export type { LogChannel, FileLogStreamOptions, FileLogCleanupOptions } from './core/file-log.js';
export type { JobClass, DispatchOptions, Lock, LockOptions, QueueDriver };
export { MongoDriver, type MongoDriverOptions } from './drivers/mongodb/mongodb-driver.js';
export { PostgresDriver, type PostgresDriverOptions } from './drivers/postgres/postgres-driver.js';
export type { ClaimedJob, NewJob } from './drivers/driver.js';
export type { MysqlConnectionOptions, MongoConnectionOptions } from './drivers/load-driver.js';
export { Worker, type WorkerOptions, type WorkerResult } from './worker/worker.js';
export { consoleReporter, createConsoleReporter, type Reporter, type WorkerEvent } from './worker/reporter.js';
export {
    Schedule,
    consoleScheduleReporter,
    createConsoleScheduleReporter,
    type ScheduleOptions,
    type ScheduleEvent,
} from './scheduler/schedule.js';
export { type ScheduleableJob, type ScheduleableHandler, type ScheduleTask } from './scheduler/task.js';
export type { LogLevel, LogFormat, LogOptions } from './core/log.js';
