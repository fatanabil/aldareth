import { expect, it, vi } from 'vitest';
import { createAldareth, Job, Queue, Registry, Worker } from '../src/index.js';
import type { ClaimedJob, QueueDriver } from '../src/index.js';

class NoopJob extends Job {
    static jobName = 'noop';

    async handle() {}
}

function fakeDriver(overrides: Partial<QueueDriver> = {}) {
    const state = { jobs: [] as ClaimedJob[], claims: 0, closes: 0 };
    const driver: QueueDriver = {
        push: async () => '1',
        claim: async () => {
            state.claims++;
            const job = state.jobs.shift();
            return job ? [job] : [];
        },
        complete: async () => true,
        retry: async () => true,
        fail: async () => true,
        release: async () => true,
        recoverExpired: async () => 0,
        hasActive: async () => false,
        close: async () => {
            state.closes++;
        },
        ...overrides,
    };
    return { driver, state };
}

const claimed = (id: string): ClaimedJob => ({
    id,
    queue: 'default',
    name: 'noop',
    payload: null,
    attempts: 1,
    maxAttempts: 3,
    lockToken: `t-${id}`,
});

const registry = new Registry();
registry.register(NoopJob);

it('worker tidak menutup driver dan bisa dipakai dua kali', async () => {
    const { driver, state } = fakeDriver();
    const worker = new Worker(driver, registry, { stopWhenEmpty: true, reporter: () => {}, heartbeatMs: 0 });

    state.jobs.push(claimed('1'));
    expect(await worker.run()).toMatchObject({ processed: 1 });

    state.jobs.push(claimed('2'));
    expect(await worker.run()).toMatchObject({ processed: 1 });

    expect(state.closes).toBe(0);
});

it('lock contention tidak claim dan melaporkan skipped-by-lock', async () => {
    const events: string[] = [];
    const { driver, state } = fakeDriver({ tryLock: async () => null });
    state.jobs.push(claimed('1'));

    const worker = new Worker(driver, registry, {
        stopWhenEmpty: true,
        heartbeatMs: 0,
        lock: { key: 'worker' },
        reporter: (e) => events.push(e.type),
    });
    const result = await worker.run();

    expect(result).toMatchObject({ processed: 0, skippedByLock: true });
    expect(state.claims).toBe(0);
    expect(state.jobs).toHaveLength(1);
    expect(events).toContain('worker:skipped-lock');
});

it('lock dilepas setelah run selesai', async () => {
    const release = vi.fn(async () => {});
    const { driver, state } = fakeDriver({ tryLock: async () => ({ release }) });
    state.jobs.push(claimed('1'));

    const worker = new Worker(driver, registry, {
        stopWhenEmpty: true,
        heartbeatMs: 0,
        lock: { key: 'worker' },
        reporter: () => {},
    });
    expect((await worker.run()).processed).toBe(1);
    expect(release).toHaveBeenCalledOnce();
    expect(state.closes).toBe(0);
});

it('Queue.close idempotent', async () => {
    const { driver, state } = fakeDriver();
    const queue = new Queue(driver);
    await queue.close();
    await queue.close();
    expect(state.closes).toBe(1);
});

it('Aldareth.close menutup driver sekali saja', async () => {
    const savedUrl = process.env.ALDARETH_DB_URL;
    const savedDriver = process.env.ALDARETH_DRIVER;
    process.env.ALDARETH_DB_URL = 'mongodb://127.0.0.1:27017/aldareth';
    delete process.env.ALDARETH_DRIVER;

    try {
        const a = createAldareth({ jobs: [] });
        const close = vi.spyOn(a.driver, 'close');
        await a.close();
        await a.close();
        expect(close).toHaveBeenCalledOnce();
    } finally {
        if (savedUrl === undefined) delete process.env.ALDARETH_DB_URL;
        else process.env.ALDARETH_DB_URL = savedUrl;
        if (savedDriver === undefined) delete process.env.ALDARETH_DRIVER;
        else process.env.ALDARETH_DRIVER = savedDriver;
    }
});
