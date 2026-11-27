import { expect, it } from 'vitest';
import { createConsoleReporter, createConsoleScheduleReporter, Job, Registry, Worker } from '../src/index.js';
import type { QueueDriver } from '../src/index.js';

function capture() {
    let buffer = '';
    const stream = {
        isTTY: false,
        write: (chunk: string) => {
            buffer += chunk;
            return true;
        },
    } as unknown as NodeJS.WritableStream;
    return {
        stream,
        lines: () => buffer.split('\n').filter(Boolean),
    };
}

const fail = { type: 'job:fail', id: '1', name: 'send-email', ms: 12, error: 'boom\nsecond line' } as const;
const done = { type: 'job:done', id: '1', name: 'send-email', ms: 12 } as const;

it('level warn menyembunyikan job:done dan menulis satu baris untuk job:fail', () => {
    const out = capture();
    const reporter = createConsoleReporter({ level: 'warn', format: 'plain', stream: out.stream });

    reporter(done);
    expect(out.lines()).toHaveLength(0);

    reporter(fail);
    const lines = out.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('error');
    expect(lines[0]).toContain('job:fail');
    expect(lines[0]).toContain('boom second line');
});

it('format json menghasilkan satu objek per baris', () => {
    const out = capture();
    const reporter = createConsoleReporter({ level: 'debug', format: 'json', stream: out.stream });

    reporter(done);
    reporter(fail);

    const lines = out.lines();
    expect(lines).toHaveLength(2);
    for (const line of lines) {
        const parsed = JSON.parse(line);
        expect(parsed).toHaveProperty('ts');
        expect(parsed).toHaveProperty('level');
        expect(parsed).toHaveProperty('event');
    }
    expect(JSON.parse(lines[0]!).event).toBe('job:done');
    expect(JSON.parse(lines[1]!).level).toBe('error');
});

it('silent tidak menulis apa pun', () => {
    const out = capture();
    const reporter = createConsoleReporter({ level: 'silent', stream: out.stream });
    reporter(fail);
    expect(out.lines()).toHaveLength(0);
});

it('schedule reporter mengikuti level yang sama', () => {
    const quiet = capture();
    const warnReporter = createConsoleScheduleReporter({ level: 'warn', format: 'plain', stream: quiet.stream });
    warnReporter({ type: 'schedule:skipped-lock', key: 'scheduler' });
    expect(quiet.lines()).toHaveLength(0);

    const noisy = capture();
    const debugReporter = createConsoleScheduleReporter({ level: 'debug', format: 'plain', stream: noisy.stream });
    debugReporter({ type: 'schedule:skipped-lock', key: 'scheduler' });
    expect(noisy.lines()).toHaveLength(1);
    expect(noisy.lines()[0]).toContain('schedule:skipped-lock');
});

class NoopJob extends Job {
    static jobName = 'noop';

    async handle() {}
}

const registry = new Registry();
registry.register(NoopJob);

const idleDriver: QueueDriver = {
    push: async () => '1',
    claim: async () => [],
    complete: async () => true,
    retry: async () => true,
    fail: async () => true,
    release: async () => true,
    recoverExpired: async () => 0,
    hasActive: async () => false,
    close: async () => {},
};

it('tick kosong tidak menulis apa pun di level warn', async () => {
    const out = capture();
    const worker = new Worker(idleDriver, registry, {
        stopWhenEmpty: true,
        heartbeatMs: 0,
        reporter: createConsoleReporter({ level: 'warn', format: 'plain', stream: out.stream }),
    });

    const result = await worker.run();

    expect(result.processed).toBe(0);
    expect(out.lines()).toHaveLength(0);
});
