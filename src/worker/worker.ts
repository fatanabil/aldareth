import { hostname } from 'node:os';
import type { ClaimedJob, Lock, LockOptions, QueueDriver } from '../drivers/driver.js';
import type { Registry } from '../core/registry.js';
import { consoleReporter, type Reporter } from './reporter.js';

export interface WorkerOptions {
    queues?: string[];
    maxTimeMs?: number;
    maxJobs?: number;
    stopWhenEmpty?: boolean;
    pollMs?: number;
    leaseSeconds?: number;
    graceMs?: number;
    workerId?: string;
    reporter?: Reporter;
    handleSignals?: boolean;
    heartbeatMs?: number;
    lock?: LockOptions;
    /** Jobs handled at the same time in this process. Handlers must be I/O-bound to benefit. */
    concurrency?: number;
}

type ResolvedWorkerOptions = Required<Omit<WorkerOptions, 'maxJobs' | 'reporter' | 'lock'>> & {
    maxJobs?: number;
    reporter?: Reporter;
    lock?: LockOptions;
};

export interface WorkerResult {
    processed: number;
    timedOut: boolean;
    skippedByLock?: boolean;
}

class JobTimeoutError extends Error {}
type Outcome = 'done' | 'failed' | 'timeout' | 'deferred';

const MIN_START_MS = 1000;

export class Worker {
    private emit: Reporter;
    private opts: ResolvedWorkerOptions;
    private activeJobs = new Map<string, string>();

    constructor(
        private driver: QueueDriver,
        private registry: Registry,
        opts: WorkerOptions = {},
    ) {
        const maxTimeMs = opts.maxTimeMs ?? 50000;
        const concurrency = opts.concurrency ?? 1;
        if (!Number.isInteger(concurrency) || concurrency < 1) {
            throw new Error(`concurrency (${concurrency}) must be a positive integer`);
        }
        this.opts = {
            queues: opts.queues ?? ['default'],
            maxTimeMs,
            stopWhenEmpty: opts.stopWhenEmpty ?? false,
            pollMs: opts.pollMs ?? 1000,
            leaseSeconds: opts.leaseSeconds ?? Math.ceil(maxTimeMs / 1000) + 60,
            graceMs: opts.graceMs ?? 5000,
            workerId: opts.workerId ?? `${hostname()}:${process.pid}`,
            maxJobs: opts.maxJobs,
            reporter: opts.reporter,
            handleSignals: opts.handleSignals ?? false,
            heartbeatMs: opts.heartbeatMs ?? (opts.reporter ? 30000 : 0),
            lock: opts.lock,
            concurrency,
        };
        this.emit = this.opts.reporter ?? consoleReporter;
    }

    async run(): Promise<WorkerResult> {
        const graceMs = this.opts.graceMs;
        if (graceMs >= this.opts.maxTimeMs) {
            throw new Error(`graceMs (${graceMs}) must be less than maxTimeMs (${this.opts.maxTimeMs})`);
        }

        const lock = this.opts.lock ? await this.acquireLock() : null;
        if (this.opts.lock && !lock) {
            this.emit({ type: 'worker:skipped-lock', key: this.opts.lock.key ?? 'worker' });
            return { processed: 0, timedOut: false, skippedByLock: true };
        }

        const deadline = Date.now() + this.opts.maxTimeMs;
        const startedAt = Date.now();
        const inFlight = new Set<Promise<void>>();
        let processed = 0;
        let failed = 0;
        let timedOut = false;
        let stopping = false;
        let claimsClosed = false;
        let fatal: unknown;
        const stop = () => {
            stopping = true;
        };

        if (this.opts.handleSignals) {
            process.on('SIGINT', stop);
            process.on('SIGTERM', stop);
        }

        const heartbeat =
            this.opts.heartbeatMs > 0
                ? setInterval(
                      () =>
                          this.emit({
                              type: 'worker:heartbeat',
                              workerId: this.opts.workerId,
                              processed,
                              currentJob: this.activeJobName(),
                              active: this.activeJobs.size,
                              uptimeMs: Date.now() - startedAt,
                          }),
                      this.opts.heartbeatMs,
                  )
                : undefined;
        heartbeat?.unref();

        const start = (claimed: ClaimedJob) => {
            this.activeJobs.set(claimed.id, claimed.name);
            const task: Promise<void> = this.process(claimed, deadline)
                .then((outcome) => {
                    if (outcome === 'deferred') {
                        claimsClosed = true;
                        return;
                    }
                    if (outcome === 'timeout') timedOut = true;
                    if (outcome === 'timeout' || outcome === 'failed') failed++;
                    processed++;
                })
                .catch((err) => {
                    if (fatal === undefined) fatal = err;
                    stopping = true;
                })
                .finally(() => {
                    this.activeJobs.delete(claimed.id);
                    inFlight.delete(task);
                });
            inFlight.add(task);
        };

        try {
            this.emit({ type: 'worker:start', workerId: this.opts.workerId, queues: this.opts.queues });
            await this.driver.recoverExpired();
            while (!timedOut && !stopping && !claimsClosed && Date.now() < deadline) {
                const room =
                    this.opts.maxJobs !== undefined ? this.opts.maxJobs - processed - inFlight.size : Infinity;
                if (room <= 0) break;
                const slots = Math.min(this.opts.concurrency - inFlight.size, room);
                if (slots <= 0) {
                    await Promise.race(inFlight);
                    continue;
                }
                const claimed = await this.driver.claim({
                    queues: this.opts.queues,
                    limit: slots,
                    workerId: this.opts.workerId,
                    leaseSeconds: this.opts.leaseSeconds,
                });
                if (claimed.length === 0) {
                    if (inFlight.size > 0) {
                        await Promise.race(inFlight);
                        continue;
                    }
                    if (this.opts.stopWhenEmpty) break;
                    await sleep(Math.min(this.opts.pollMs, Math.max(0, deadline - Date.now())));
                    continue;
                }
                for (const job of claimed) start(job);
            }
        } finally {
            await Promise.allSettled([...inFlight]);
            if (heartbeat) clearInterval(heartbeat);
            if (this.opts.handleSignals) {
                process.off('SIGINT', stop);
                process.off('SIGTERM', stop);
            }
            if (stopping) this.emit({ type: 'worker:stopping', workerId: this.opts.workerId });
            this.emit({ type: 'worker:stop', processed, timedOut });
            if (processed > 0 || failed > 0) this.emit({ type: 'worker:run', processed, failed });
            await lock?.release();
        }
        if (fatal !== undefined) throw fatal;
        return { processed, timedOut };
    }

    private activeJobName(): string | null {
        const [first] = this.activeJobs.values();
        return first ?? null;
    }

    private async acquireLock(): Promise<Lock | null> {
        const tryLock = this.driver.tryLock?.bind(this.driver);
        if (!tryLock) throw new Error('Locking requires a driver that implements tryLock()');
        const key = this.opts.lock?.key ?? 'worker';
        const ttl = this.opts.lock?.ttlSeconds ?? Math.ceil(this.opts.maxTimeMs / 1000) + 60;
        return tryLock(key, ttl);
    }

    private async process(claimed: ClaimedJob, deadline: number): Promise<Outcome> {
        const { id, name, lockToken } = claimed;
        const cls = this.registry.resolve(name);

        if (!cls) {
            const error = `No handler registered for job: ${name}`;
            this.emit({ type: 'job:fail', id, name, ms: 0, error });
            await this.settle(this.driver.fail(id, lockToken, error), id, name);
            return 'failed';
        }

        const job = new cls();
        job.data = claimed.payload;
        job.attempt = claimed.attempts;

        const declaredMs = job.timeout !== undefined ? job.timeout * 1000 : undefined;

        if (declaredMs !== undefined && (declaredMs > this.opts.maxTimeMs || job.timeout! + 5 > this.opts.leaseSeconds)) {
            const error = 'Job timeout exceeds the worker max-time or lease';
            this.emit({ type: 'job:fail', id, name, ms: 0, error });
            await this.settle(this.driver.fail(id, lockToken, error), id, name);
            return 'failed';
        }

        const remainingMs = deadline - Date.now();
        if ((declaredMs !== undefined && remainingMs < declaredMs) || remainingMs < MIN_START_MS) {
            this.emit({ type: 'job:defer', id, name });
            await this.settle(this.driver.release(id, lockToken), id, name);
            return 'deferred';
        }

        const effectiveMs = Math.min(declaredMs ?? remainingMs, remainingMs);
        this.emit({ type: 'job:start', id, name, attempt: claimed.attempts, maxAttempts: claimed.maxAttempts });
        const t0 = Date.now();

        try {
            await withTimeout(job.handle(), effectiveMs);
            if (await this.settle(this.driver.complete(id, lockToken), id, name)) {
                this.emit({ type: 'job:done', id, name, ms: Date.now() - t0 });
            }
            return 'done';
        } catch (err) {
            const ms = Date.now() - t0;
            const error = err instanceof Error ? err : new Error(String(err));

            if (claimed.attempts >= claimed.maxAttempts) {
                if (await this.settle(this.driver.fail(id, lockToken, error.message), id, name)) {
                    this.emit({ type: 'job:fail', id, name, ms, error: error.message });
                }
                try {
                    await job.failed?.(error);
                } catch (e) {
                    console.error(`[aldareth] failed() hook threw for job ${id}`, e);
                }
                return error instanceof JobTimeoutError ? 'timeout' : 'failed';
            }

            const delaySeconds = job.backoff[claimed.attempts - 1] ?? job.backoff.at(-1) ?? 60;
            if (await this.settle(this.driver.retry(id, lockToken, delaySeconds, error.message), id, name)) {
                this.emit({
                    type: 'job:retry',
                    id,
                    name,
                    ms,
                    error: error.message,
                    delaySeconds,
                    attempt: claimed.attempts,
                    maxAttempts: claimed.maxAttempts,
                });
            }
            return error instanceof JobTimeoutError ? 'timeout' : 'done';
        }
    }

    /** true jika status berhasil diubah; false jika lease sudah hilang */
    private async settle(op: Promise<boolean>, id: string, name: string): Promise<boolean> {
        const ok = await op;
        if (!ok) this.emit({ type: 'job:lease-lost', id, name });
        return ok;
    }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new JobTimeoutError(`Timeout setelah ${ms}ms`)), ms);
        p.then(
            (v) => {
                clearTimeout(t);
                resolve(v);
            },
            (e) => {
                clearTimeout(t);
                reject(e);
            },
        );
    });
}
