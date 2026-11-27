import { beforeAll, beforeEach, afterAll, expect, it, describe } from 'vitest';
import { Client } from 'pg';
import { PostgresDriver } from '../src/drivers/postgres/postgres-driver.js';

// These tests need a live PostgreSQL server. Set ALDARETH_TEST_POSTGRES=1 to run them;
// otherwise the whole file is skipped. Connection details come from the
// ALDARETH_TEST_POSTGRES_* environment variables, never from source.
const enabled = process.env.ALDARETH_TEST_POSTGRES === '1';
const conn = {
    host: process.env.ALDARETH_TEST_POSTGRES_HOST ?? '127.0.0.1',
    port: Number(process.env.ALDARETH_TEST_POSTGRES_PORT ?? 5432),
    user: process.env.ALDARETH_TEST_POSTGRES_USER ?? 'postgres',
    password: process.env.ALDARETH_TEST_POSTGRES_PASSWORD ?? '',
    database: process.env.ALDARETH_TEST_POSTGRES_DATABASE ?? 'aldareth_test',
};
const auth = conn.password ? `${conn.user}:${encodeURIComponent(conn.password)}` : conn.user;
const uri = `postgres://${auth}@${conn.host}:${conn.port}/${conn.database}`;
const mk = () => new PostgresDriver(uri, { prefix: 't_' });

describe.skipIf(!enabled)('postgres driver', () => {
    let admin: Client;

    beforeAll(async () => {
        const d = mk();
        await d.migrate();
        await d.close();
        admin = new Client(conn);
        await admin.connect();
    });
    beforeEach(async () => {
        await admin.query('TRUNCATE TABLE t_jobs RESTART IDENTITY');
    });
    afterAll(async () => {
        await admin.end();
    });

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const job = { queue: 'default', name: 'x', payload: '{}', maxAttempts: 3, delaySeconds: 0 };

    it('dua worker paralel tidak pernah meng-claim job yang sama', async () => {
        const setup = mk();
        for (let i = 0; i < 100; i++) await setup.push(job);
        await setup.close();

        const drain = async (id: string) => {
            const d = mk();
            const got: string[] = [];
            for (;;) {
                const batch = await d.claim({ queues: ['default'], limit: 5, workerId: id, leaseSeconds: 60 });
                if (batch.length === 0) break;
                got.push(...batch.map((j) => j.id));
            }
            await d.close();
            return got;
        };

        const [a, b] = await Promise.all([drain('A'), drain('B')]);
        const all = [...a, ...b];
        expect(new Set(all).size).toBe(all.length); // tidak ada duplikat
        expect(all.length).toBe(100); // tidak ada yang hilang
    });

    it('worker lama tidak bisa menyelesaikan job yang sudah di-claim ulang', async () => {
        const d = mk();
        const id = await d.push(job);
        const [first] = await d.claim({ queues: ['default'], limit: 1, workerId: 'A', leaseSeconds: 1 });
        await sleep(2200);
        expect(await d.recoverExpired()).toBe(1);
        const [second] = await d.claim({ queues: ['default'], limit: 1, workerId: 'B', leaseSeconds: 60 });
        expect(second!.id).toBe(id);
        expect(await d.complete(id, first!.lockToken)).toBe(false); // token lama ditolak
        expect(await d.complete(id, second!.lockToken)).toBe(true);
        await d.close();
    });

    it('tryLock menolak lock kedua selama lock pertama ditahan', async () => {
        const a = mk();
        const b = mk();
        const first = await a.tryLock('scheduler');
        expect(first).not.toBeNull();
        expect(await b.tryLock('scheduler')).toBeNull();

        await first!.release();
        const second = await b.tryLock('scheduler');
        expect(second).not.toBeNull();

        await second!.release();
        await a.close();
        await b.close();
    });
});
