#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import {
    AldarethConfig,
    closeDefaultQueue,
    createAldareth,
    createConsoleScheduleReporter,
    getDefaultQueue,
    Worker,
    Schedule,
    resolveDriver,
    type Lock,
    type QueueDriver,
    type Registry,
} from '../index.js';
import { createConsoleReporter, type Reporter } from '../worker/reporter.js';
import { MysqlDriver } from '../drivers/mysql/mysql-driver.js';
import { MongoDriver } from '../drivers/mongodb/mongodb-driver.js';
import { PostgresDriver } from '../drivers/postgres/postgres-driver.js';
import { runInit } from './init.js';
import type { LogFormat, LogLevel, LogOptions } from '../core/log.js';
import { createFileLogStream, startLogCleanup, type LogChannel } from '../core/file-log.js';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { hostname } from 'node:os';

let tsLoader: Promise<boolean> | undefined;

function buildDriver(uri: string, prefix?: string) {
    const kind = resolveDriver(uri);
    if (kind === 'mongodb') return new MongoDriver(uri, { prefix });
    if (kind === 'postgres') return new PostgresDriver(uri, { prefix });
    return new MysqlDriver(uri, { prefix });
}

// .env dari working directory; variabel yang sudah ada di environment tidak ditimpa
function loadDotEnv() {
    if (typeof process.loadEnvFile !== 'function') return; // Node < 20.12
    try {
        process.loadEnvFile();
    } catch {
        // tidak ada .env — variabel bisa datang dari shell
    }
}

// Node tidak bisa meng-import .ts tanpa loader; tsx biasanya sudah ada di project TS,
// jadi daftarkan hook-nya di sini alih-alih memaksa pengguna memanggil `node --import tsx`.
// tsx dicari dari project pengguna: kalau aldareth di-link ke app, resolusi dari file CLI
// hanya akan menyusuri node_modules package aldareth sendiri.
function loadTsLoader(): Promise<boolean> {
    tsLoader ??= (async () => {
        try {
            const { register } = createRequire(path.join(process.cwd(), 'package.json'))('tsx/esm/api') as { register: () => void };
            register();
            return true;
        } catch {
            return false;
        }
    })();
    return tsLoader;
}

// Modul CJS hasil transpile: mod.default adalah module.exports, jadi `export default` ada satu level di bawahnya.
// `any` di sini karena ini batas dengan modul pengguna yang belum bertipe.
function moduleExport(mod: any): any {
    const exp = mod.default as { __esModule?: boolean; default?: unknown } | undefined;
    if (exp && typeof exp === 'object' && exp.__esModule && 'default' in exp) return exp.default;
    return mod.default;
}

async function main() {
    loadDotEnv();
    const [command, ...rest] = process.argv.slice(2);
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            'stop-when-empty': { type: 'boolean', default: false },
            once: { type: 'boolean', default: false },
            daemon: { type: 'boolean', default: false },
            'max-time': { type: 'string', default: '50' },
            'max-jobs': { type: 'string' },
            concurrency: { type: 'string', default: '1' },
            queue: { type: 'string', default: 'default' },
            module: { type: 'string' },
            dir: { type: 'string' },
            quiet: { type: 'boolean', default: false },
            verbose: { type: 'boolean', default: false },
            log: { type: 'string' },
            'log-level': { type: 'string' },
            'log-file': { type: 'boolean', default: false },
            'log-dir': { type: 'string' },
            'log-channel': { type: 'string' },
            'log-file-format': { type: 'string' },
            'log-cleanup': { type: 'boolean', default: false },
            'log-max-size': { type: 'string' },
            'log-max-lines': { type: 'string' },
            'log-retention-days': { type: 'string' },
            lock: { type: 'boolean', default: false },
            'lock-key': { type: 'string' },
            heartbeat: { type: 'boolean', default: false },
            'fail-on-timeout': { type: 'boolean', default: false },
            'fail-on-lock': { type: 'boolean', default: false },
        },
    });

    const maxTimeSec = Number(values['max-time']);

    switch (command) {
        case 'migrate': {
            const uri = process.env.ALDARETH_DB_URL;
            if (!uri) {
                console.error('[aldareth] ALDARETH_DB_URL is required');
                console.error('[aldareth] set it in the .env created by `aldareth init`, or in the environment');
                process.exit(1);
            }
            const driver = buildDriver(uri, process.env.ALDARETH_PREFIX);
            await driver.migrate();
            await driver.close();
            console.log('[aldareth] migration completed');
            return;
        }
        case 'schedule:run': {
            let schedule: Schedule;
            let stopCleanup: (() => void) | undefined;

            try {
                const schedulePath = values.module ?? process.env.ALDARETH_MODULE ?? 'src/aldareth.ts';
                if (/\.m?tsx?$/.test(schedulePath) && !(await loadTsLoader())) {
                    throw new Error(`'${schedulePath}' is TypeScript and no loader was found. Install tsx, or point --module to the compiled .js.`);
                }
                const url = pathToFileURL(path.resolve(process.cwd(), schedulePath)).href;
                const mod = await import(url);

                const exported = moduleExport(mod);
                if (exported instanceof Schedule) {
                    schedule = exported;
                } else {
                    throw new Error(`Module '${schedulePath}' must export a Schedule instance as default export`);
                }

                // CLI flags own the reporter; a module-level onEvent is overridden.
                stopCleanup = attachScheduleReporter(values, schedule);
            } catch (err) {
                console.error(`[aldareth] failed to load schedule module:`, err instanceof Error ? err.message : err);
                process.exit(1);
            }

            const reporter = schedule.opts.onEvent!;

            let lock: Lock | null = null;
            let lockKey = 'scheduler';
            if (values.lock) {
                lockKey = typeof values['lock-key'] === 'string' ? values['lock-key'] : 'scheduler';
                const driver = getDefaultQueue().driver;
                const tryLock = driver.tryLock?.bind(driver);
                if (!tryLock) throw new Error('Locking requires a driver that implements tryLock()');
                lock = await tryLock(lockKey, 120);
                if (!lock) {
                    reporter({ type: 'schedule:skipped-lock', key: lockKey });
                    if (values['fail-on-lock']) process.exitCode = 2;
                    stopCleanup?.();
                    await closeDefaultQueue();
                    return;
                }
            }

            try {
                if (values.daemon) {
                    if (!values.quiet) {
                        if (!process.stderr.isTTY) {
                            process.stderr.write('[aldareth] --daemon without a TTY looks like a cron tick; use the one-shot default instead\n');
                        }
                        process.stderr.write('[aldareth] scheduler started, press Ctrl+C to stop\n');
                    }

                    const intervalMs = 60_000;
                    let running = true;
                    const stop = () => {
                        running = false;
                    };
                    const tick = async () => {
                        try {
                            const result = await schedule.run();
                            if (result.dispatched || result.ran || result.failed) {
                                reporter({
                                    type: 'schedule:run',
                                    dispatched: result.dispatched,
                                    ran: result.ran,
                                    failed: result.failed,
                                });
                            }
                        } catch (err) {
                            reporter({ type: 'schedule:error', task: 'schedule', error: err });
                        }
                    };

                    process.on('SIGINT', stop);
                    process.on('SIGTERM', stop);

                    await tick();
                    while (running) {
                        await new Promise((resolve) => setTimeout(resolve, intervalMs));
                        if (!running) break;
                        await tick();
                    }
                    return;
                }

                const result = await schedule.run();
                if (result.dispatched || result.ran || result.failed) {
                    reporter({ type: 'schedule:run', dispatched: result.dispatched, ran: result.ran, failed: result.failed });
                }
                if (result.failed > 0) process.exitCode = 1;
            } finally {
                stopCleanup?.();
                await lock?.release();
                await closeDefaultQueue();
            }
            return;
        }
        case 'queue:work': {
            // Load user's aldareth module — expected to export AldarethConfig or createAldareth result
            let registry: Registry;
            let driver: QueueDriver;
            try {
                const modulePath = values.module ?? process.env.ALDARETH_MODULE ?? 'src/aldareth.ts';
                if (/\.m?tsx?$/.test(modulePath) && !(await loadTsLoader())) {
                    throw new Error(`'${modulePath}' is TypeScript and no loader was found. Install tsx, or point --module to the compiled .js.`);
                }
                const url = pathToFileURL(path.resolve(process.cwd(), modulePath)).href;
                const mod = await import(url);

                const exported = moduleExport(mod);
                if (exported && typeof exported === 'object' && 'queue' in exported) {
                    // Module exported createAldareth() result — driver sudah menyelesaikan config dari env
                    ({ registry, driver } = exported);
                } else if (exported && typeof exported === 'object' && 'jobs' in exported) {
                    // Module exported AldarethConfig
                    ({ registry, driver } = createAldareth(exported as AldarethConfig));
                } else {
                    throw new Error(`Module '${modulePath}' must export an AldarethConfig or createAldareth result`);
                }
            } catch (err) {
                console.error(`[aldareth] failed to load module:`, err instanceof Error ? err.message : err);
                process.exit(1);
            }

            const { reporter, stopCleanup } = buildWorkerReporter(values);
            const worker = new Worker(driver, registry, buildWorkerOpts(values, maxTimeSec, reporter));
            const runWorker = async () => {
                try {
                    return await worker.run();
                } finally {
                    stopCleanup?.();
                    await driver.close();
                }
            };
            const result = await runWorker();
            if (result.skippedByLock && values['fail-on-lock']) process.exitCode = 2;
            if (result.timedOut && values['fail-on-timeout']) process.exitCode = 1;
            return;
        }
        case 'init': {
            await runInit(values.dir ?? positionals[0]);
            return;
        }
        default:
            console.error(`Command unknown: ${command ?? '(blank)'}`);
            console.error('available: init, migrate, queue:work, schedule:run');
            process.exit(1);
    }
}

function logOptions(values: Record<string, unknown>): LogOptions {
    const level = values.quiet ? 'silent' : values.verbose ? 'debug' : values['log-level'];
    const format = values.log;
    const opts: LogOptions = {};
    if (typeof level === 'string') opts.level = level as LogLevel;
    if (typeof format === 'string') opts.format = format as LogFormat;
    return opts;
}

interface FileLogConfig {
    enabled: boolean;
    dir?: string;
    channel: LogChannel;
    format: LogFormat;
    cleanup: boolean;
    maxBytes: number;
    maxLines?: number;
    retentionDays: number;
}

function parseBytes(raw: string | undefined): number | undefined {
    if (!raw) return undefined;
    const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(raw.trim());
    if (!match) return undefined;
    const unit = (match[2] ?? 'b').toLowerCase();
    const scale = unit === 'gb' ? 1024 ** 3 : unit === 'mb' ? 1024 ** 2 : unit === 'kb' ? 1024 : 1;
    return Math.floor(Number(match[1]) * scale);
}

function isTruthy(raw: string | undefined): boolean {
    if (!raw) return false;
    return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function fileLogLevel(values: Record<string, unknown>): LogLevel {
    if (values.verbose) return 'debug';
    return typeof values['log-level'] === 'string' ? (values['log-level'] as LogLevel) : 'info';
}

function fileLogConfig(values: Record<string, unknown>): FileLogConfig {
    const dir = (values['log-dir'] as string | undefined) ?? process.env.ALDARETH_LOG_DIR;
    const channel = ((values['log-channel'] as string | undefined) ?? process.env.ALDARETH_LOG_CHANNEL)?.toLowerCase();
    const format = ((values['log-file-format'] as string | undefined) ?? process.env.ALDARETH_LOG_FILE_FORMAT)?.toLowerCase();
    const maxLines = Number((values['log-max-lines'] as string | undefined) ?? process.env.ALDARETH_LOG_MAX_LINES);
    const retention = Number((values['log-retention-days'] as string | undefined) ?? process.env.ALDARETH_LOG_RETENTION_DAYS);

    return {
        enabled: Boolean(values['log-file']) || Boolean(dir),
        dir,
        channel: channel === 'daily' ? 'daily' : 'single',
        format: format === 'json' ? 'json' : 'plain',
        cleanup: Boolean(values['log-cleanup']) || isTruthy(process.env.ALDARETH_LOG_CLEANUP),
        maxBytes: parseBytes((values['log-max-size'] as string | undefined) ?? process.env.ALDARETH_LOG_MAX_SIZE) ?? 5 * 1024 * 1024,
        maxLines: Number.isFinite(maxLines) && maxLines > 0 ? maxLines : undefined,
        retentionDays: Number.isFinite(retention) && retention > 0 ? retention : 7,
    };
}

function buildWorkerReporter(values: Record<string, unknown>): { reporter: Reporter; stopCleanup?: () => void } {
    const base = createConsoleReporter(logOptions(values));
    const cfg = fileLogConfig(values);
    if (!cfg.enabled) return { reporter: base };

    const fileReporter = createConsoleReporter({
        level: fileLogLevel(values),
        format: cfg.format,
        stream: createFileLogStream({ dir: cfg.dir, name: 'worker', channel: cfg.channel }),
    });
    const reporter: Reporter = (e) => {
        base(e);
        fileReporter(e);
    };
    const stopCleanup = cfg.cleanup
        ? startLogCleanup({
              dir: cfg.dir,
              name: 'worker',
              channel: cfg.channel,
              maxBytes: cfg.maxBytes,
              maxLines: cfg.maxLines,
              retentionDays: cfg.retentionDays,
          })
        : undefined;

    return { reporter, stopCleanup };
}

function attachScheduleReporter(values: Record<string, unknown>, schedule: Schedule): (() => void) | undefined {
    const base = createConsoleScheduleReporter(logOptions(values));
    const cfg = fileLogConfig(values);
    if (!cfg.enabled) {
        schedule.opts = { ...schedule.opts, onEvent: base };
        return undefined;
    }

    const fileReporter = createConsoleScheduleReporter({
        level: fileLogLevel(values),
        format: cfg.format,
        stream: createFileLogStream({ dir: cfg.dir, name: 'scheduler', channel: cfg.channel }),
    });
    schedule.opts = {
        ...schedule.opts,
        onEvent: (e) => {
            base(e);
            fileReporter(e);
        },
    };

    return cfg.cleanup
        ? startLogCleanup({
              dir: cfg.dir,
              name: 'scheduler',
              channel: cfg.channel,
              maxBytes: cfg.maxBytes,
              maxLines: cfg.maxLines,
              retentionDays: cfg.retentionDays,
          })
        : undefined;
}

function buildWorkerOpts(values: Record<string, unknown>, maxTimeSec: number, reporter: Reporter) {
    return {
        queues: String(values.queue).split(','),
        maxTimeMs: maxTimeSec * 1000,
        maxJobs: values['max-jobs'] ? Number(values['max-jobs']) : undefined,
        concurrency: Math.max(1, Math.floor(Number(values.concurrency) || 1)),
        stopWhenEmpty: Boolean(values['stop-when-empty']),
        pollMs: 1000,
        leaseSeconds: maxTimeSec + 60,
        workerId: `${hostname()}:${process.pid}`,
        reporter,
        handleSignals: true,
        heartbeatMs: values.heartbeat ? 30000 : 0,
        lock: values.lock
            ? { key: typeof values['lock-key'] === 'string' ? values['lock-key'] : undefined }
            : undefined,
    };
}

main().catch((err) => {
    console.error('[aldareth] fatal error:', err);
    process.exit(1);
});