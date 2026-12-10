import { enabled, oneLine, resolveLogOptions, writeLine, type LogFields, type LogLevel, type LogOptions } from '../core/log.js';

export type WorkerEvent =
    | { type: 'worker:start'; workerId: string; queues: string[] }
    | { type: 'worker:stopping'; workerId: string }
    | { type: 'worker:stop'; processed: number; timedOut: boolean }
    | { type: 'worker:skipped-lock'; key: string }
    | { type: 'worker:heartbeat'; workerId: string; processed: number; currentJob: string | null; active: number; uptimeMs: number }
    | { type: 'worker:run'; processed: number; failed: number }
    | { type: 'job:start'; id: string; name: string; attempt: number; maxAttempts: number }
    | { type: 'job:done'; id: string; name: string; ms: number }
    | { type: 'job:retry'; id: string; name: string; ms: number; error: string; delaySeconds: number; attempt: number; maxAttempts: number }
    | { type: 'job:fail'; id: string; name: string; ms: number; error: string }
    | { type: 'job:defer'; id: string; name: string }
    | { type: 'job:lease-lost'; id: string; name: string };

export type Reporter = (event: WorkerEvent) => void;

const EVENT_LEVEL: Record<WorkerEvent['type'], LogLevel> = {
    'worker:start': 'debug',
    'worker:stopping': 'debug',
    'worker:stop': 'debug',
    'worker:skipped-lock': 'debug',
    'worker:heartbeat': 'debug',
    'worker:run': 'info',
    'job:start': 'debug',
    'job:done': 'debug',
    'job:retry': 'warn',
    'job:fail': 'error',
    'job:defer': 'debug',
    'job:lease-lost': 'error',
};

const WIDTH = 80;

function fields(e: WorkerEvent): LogFields {
    switch (e.type) {
        case 'worker:start':
            return { workerId: e.workerId, queues: e.queues.join(',') };
        case 'worker:stopping':
            return { workerId: e.workerId };
        case 'worker:stop':
            return { processed: e.processed, timedOut: e.timedOut };
        case 'worker:skipped-lock':
            return { key: e.key };
        case 'worker:heartbeat':
            return {
                workerId: e.workerId,
                processed: e.processed,
                currentJob: e.currentJob,
                active: e.active,
                uptimeMs: e.uptimeMs,
            };
        case 'worker:run':
            return { processed: e.processed, failed: e.failed };
        case 'job:start':
            return { id: e.id, name: e.name, attempt: e.attempt, maxAttempts: e.maxAttempts };
        case 'job:done':
            return { id: e.id, name: e.name, ms: e.ms };
        case 'job:retry':
            return {
                id: e.id,
                name: e.name,
                ms: e.ms,
                error: e.error,
                delaySeconds: e.delaySeconds,
                attempt: e.attempt,
                maxAttempts: e.maxAttempts,
            };
        case 'job:fail':
            return { id: e.id, name: e.name, ms: e.ms, error: e.error };
        case 'job:defer':
            return { id: e.id, name: e.name };
        case 'job:lease-lost':
            return { id: e.id, name: e.name };
    }
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function clock(): string {
    const d = new Date();
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function createConsoleReporter(opts: LogOptions = {}): Reporter {
    const resolved = resolveLogOptions(opts);
    const useColor = Boolean((resolved.stream as { isTTY?: boolean }).isTTY) && !process.env.NO_COLOR;
    const paint = (code: number, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
    const write = (line: string) => resolved.stream.write(`${line}\n`);

    const row = (name: string, status: string, color: number, ms?: number, extra = '') => {
        const left = `${clock()} ${name} `;
        const time = ms !== undefined ? `${ms}ms ` : '';
        const right = `${time}${status}${extra}`;
        const dots = '.'.repeat(Math.max(3, WIDTH - left.length - right.length - 1));
        write(`${left}${paint(90, dots)} ${time}${paint(color, status)}${extra}`);
    };

    return (e) => {
        const level = EVENT_LEVEL[e.type];
        if (!enabled(resolved.level, level)) return;

        if (resolved.format !== 'pretty') {
            writeLine(resolved, level, e.type, fields(e));
            return;
        }

        switch (e.type) {
            case 'worker:start':
                write(`[aldareth] worker ${e.workerId} started (queues: ${e.queues.join(',')})`);
                return;
            case 'worker:stopping':
                write(`[aldareth] worker ${e.workerId} stopping`);
                return;
            case 'worker:stop':
                write(`[aldareth] worker stopped, ${e.processed} job(s) processed${e.timedOut ? ' (timed out)' : ''}`);
                return;
            case 'worker:skipped-lock':
                write(`[aldareth] skipped, lock held: ${e.key}`);
                return;
            case 'worker:heartbeat':
                write(
                    `[aldareth] heartbeat ${e.workerId} processed=${e.processed} current=${e.currentJob ?? '-'}${e.active > 1 ? ` (+${e.active - 1})` : ''} uptime=${Math.round(e.uptimeMs / 1000)}s`,
                );
                return;
            case 'worker:run':
                write(`[aldareth] ${e.processed} job(s) processed, ${e.failed} failed`);
                return;
            case 'job:start':
                row(e.name, 'RUNNING', 33);
                return;
            case 'job:done':
                row(e.name, 'DONE', 32, e.ms);
                return;
            case 'job:retry':
                row(e.name, 'RETRY', 33, e.ms, ` ${e.attempt}/${e.maxAttempts} (${e.delaySeconds}s)`);
                write(`   └ ${oneLine(e.error)}`);
                return;
            case 'job:fail':
                row(e.name, 'FAIL', 31, e.ms);
                write(`   └ ${oneLine(e.error)}`);
                return;
            case 'job:defer':
                row(e.name, 'DEFERRED', 36);
                return;
            case 'job:lease-lost':
                row(e.name, 'LEASE LOST', 31);
                return;
        }
    };
}

export const consoleReporter: Reporter = createConsoleReporter();
