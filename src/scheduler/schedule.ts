import { isDue } from './cron.js';
import { ScheduleableJob, ScheduleableHandler, ScheduleTask } from './task.js';
import type { Job } from '../core/job.js';
import { enabled, oneLine, resolveLogOptions, writeLine, type LogFields, type LogLevel, type LogOptions } from '../core/log.js';

export type ScheduleEvent =
    | { type: 'schedule:dispatched'; task: string }
    | { type: 'schedule:ran'; task: string }
    | { type: 'schedule:skipped-overlap'; task: string }
    | { type: 'schedule:skipped-lock'; key: string }
    | { type: 'schedule:run'; dispatched: number; ran: number; failed: number }
    | { type: 'schedule:error'; task: string; error: unknown };

export interface ScheduleOptions {
    timezone?: string;
    hasActive?: (jobName: string) => Promise<boolean>;
    onEvent?: (e: ScheduleEvent) => void;
}

export class Schedule {
    private tasks: ScheduleTask[] = [];
    constructor(public opts: ScheduleOptions = {}) {}

    /** Schedule a queued job: it is dispatched to the queue and run by a worker (retry, timeout, lease). */
    job<TData>(task: ScheduleableJob<TData>, data: TData) {
        const t = new ScheduleTask(task, data, this.opts.timezone ?? 'UTC');
        this.tasks.push(t);
        return t;
    }

    /** Schedule an inline handler: it runs inside the scheduler process, without retry or timeout. */
    fn<TData>(task: ScheduleableHandler<TData>, data: TData) {
        const t = new ScheduleTask(task, data, this.opts.timezone ?? 'UTC');
        this.tasks.push(t);
        return t;
    }

    async run(now: Date = new Date()): Promise<{ due: number; dispatched: number; ran: number; failed: number }> {
        const defs = this.tasks.map((t) => ({ t, ...t.finalize() }));
        if (defs.some((d) => d.noOverlap) && !this.opts.hasActive) throw new Error('withoutOverlapping() requires hasActive in the schedule options.');

        const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
        const emit = this.opts.onEvent ?? (() => {});
        let due = 0,
            dispatched = 0,
            ran = 0,
            failed = 0;

        for (const d of defs) {
            try {
                if (!isDue(d.expr, minute, d.tz)) continue;
                due++;
                if (d.noOverlap && (await this.opts.hasActive!(d.t.task.jobName))) {
                    emit({ type: 'schedule:skipped-overlap', task: d.name });
                    continue;
                }
                if (d.isHandler) {
                    await (d.t.task as ScheduleableHandler).handle(d.t.data);
                    ran++;
                    emit({ type: 'schedule:ran', task: d.name });
                } else {
                    await (d.t.task as ScheduleableJob).dispatch(d.t.data as never);
                    dispatched++;
                    emit({ type: 'schedule:dispatched', task: d.name });
                }
            } catch (error) {
                failed++;
                emit({ type: 'schedule:error', task: d.name, error });
            }
        }
        return { due, dispatched, ran, failed };
    }
}

export function createConsoleScheduleReporter(opts: LogOptions = {}): (e: ScheduleEvent) => void {
    const resolved = resolveLogOptions(opts);
    const write = (line: string) => resolved.stream.write(`${line}\n`);

    return (e) => {
        const level = EVENT_LEVEL[e.type];
        if (!enabled(resolved.level, level)) return;

        if (resolved.format !== 'pretty') {
            writeLine(resolved, level, e.type, fields(e));
            return;
        }

        const ts = new Date().toISOString();
        switch (e.type) {
            case 'schedule:dispatched':
                write(`${ts} ${e.task} ... DISPATCHED`);
                return;
            case 'schedule:ran':
                write(`${ts} ${e.task} ... RAN`);
                return;
            case 'schedule:skipped-overlap':
                write(`${ts} ${e.task} ... SKIPPED (still active)`);
                return;
            case 'schedule:skipped-lock':
                write(`[aldareth] scheduler skipped, lock held: ${e.key}`);
                return;
            case 'schedule:run':
                write(`[aldareth] ${e.dispatched} dispatched, ${e.ran} ran, ${e.failed} failed`);
                return;
            case 'schedule:error':
                write(`${ts} ${e.task} ... ERROR ${oneLine((e.error as Error)?.message ?? e.error)}`);
                return;
        }
    };
}

const EVENT_LEVEL: Record<ScheduleEvent['type'], LogLevel> = {
    'schedule:dispatched': 'debug',
    'schedule:ran': 'debug',
    'schedule:skipped-overlap': 'debug',
    'schedule:skipped-lock': 'debug',
    'schedule:run': 'info',
    'schedule:error': 'error',
};

function fields(e: ScheduleEvent): LogFields {
    switch (e.type) {
        case 'schedule:dispatched':
        case 'schedule:ran':
        case 'schedule:skipped-overlap':
            return { task: e.task };
        case 'schedule:skipped-lock':
            return { key: e.key };
        case 'schedule:run':
            return { dispatched: e.dispatched, ran: e.ran, failed: e.failed };
        case 'schedule:error':
            return { task: e.task, error: oneLine((e.error as Error)?.message ?? e.error) };
    }
}

export const consoleScheduleReporter = createConsoleScheduleReporter();
