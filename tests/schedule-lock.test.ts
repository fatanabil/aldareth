import { expect, it, vi } from 'vitest';
import { Queue, Schedule, scheduleRun } from '../src/index.js';
import type { QueueDriver, ScheduleEvent } from '../src/index.js';
import { setDefaultQueue } from '../src/core/queue.js';

function fakeDriver(overrides: Partial<QueueDriver> = {}): QueueDriver {
    return {
        push: async () => '1',
        claim: async () => [],
        complete: async () => true,
        retry: async () => true,
        fail: async () => true,
        release: async () => true,
        recoverExpired: async () => 0,
        hasActive: async () => false,
        close: async () => {},
        ...overrides,
    };
}

it('lock contention membuat schedule skip tanpa dispatch', async () => {
    const dispatch = vi.fn(async () => '1');
    const schedule = new Schedule();
    schedule.job({ jobName: 'task', dispatch }, {}).everyMinute();

    setDefaultQueue(new Queue(fakeDriver({ tryLock: async () => null })));

    const events: ScheduleEvent[] = [];
    await scheduleRun(schedule, { once: true, lock: true, onEvent: (e) => events.push(e) });

    expect(dispatch).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'schedule:skipped-lock')).toBe(true);
});

it('lock dilepas setelah schedule run selesai', async () => {
    const release = vi.fn(async () => {});
    const dispatch = vi.fn(async () => '1');
    const schedule = new Schedule();
    schedule.job({ jobName: 'task', dispatch }, {}).everyMinute();

    setDefaultQueue(new Queue(fakeDriver({ tryLock: async () => ({ release }) })));

    await scheduleRun(schedule, { once: true, lock: true, onEvent: () => {} });

    expect(dispatch).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
});
