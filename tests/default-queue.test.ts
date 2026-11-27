import { expect, it } from 'vitest';
import { Queue, closeDefaultQueue, getDefaultQueue, type QueueDriver } from '../src/index.js';
import { setDefaultQueue } from '../src/core/queue.js';

it('tanpa env -> error yang menyebut ALDARETH_DB_URL', () => {
    delete process.env.ALDARETH_DB_URL;
    expect(() => getDefaultQueue()).toThrow(/ALDARETH_DB_URL/);
});

it('env cukup untuk static dispatch, tanpa createAldareth()', async () => {
    process.env.ALDARETH_DB_URL = 'mysql://root:secret@127.0.0.1:3306/aldareth';
    expect(getDefaultQueue()).toBeInstanceOf(Queue);
    await closeDefaultQueue();
});

it('closeDefaultQueue tidak menutup queue milik instance', async () => {
    let closes = 0;
    const driver = {
        close: async () => {
            closes++;
        },
    } as unknown as QueueDriver;
    setDefaultQueue(new Queue(driver));

    await closeDefaultQueue();
    expect(closes).toBe(0);

    await getDefaultQueue().close();
    expect(closes).toBe(1);
});
