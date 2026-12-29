import type * as Pg from 'pg';
import type { Pool, QueryResult } from 'pg';
import { ClaimedJob, Lock, NewJob, QueueDriver } from '../driver.js';
import { loadDriverPackage } from '../load-driver.js';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

export interface PostgresDriverOptions {
    prefix?: string;
    removeOnComplete?: boolean;
}

function dbNameOf(uri: string): string {
    let name: string;
    try {
        name = new URL(uri).pathname.replace(/^\//, '');
    } catch {
        throw new Error('PostgreSQL URI invalid');
    }
    if (!name) throw new Error('PostgreSQL URI must name a database, e.g. postgres://localhost:5432/aldareth');
    return name;
}

function advisoryKey(prefix: string, db: string, key: string): string {
    const digest = createHash('sha1').update(`${prefix}${db}:${key}`).digest('hex').slice(0, 15);
    return BigInt(`0x${digest}`).toString();
}

export class PostgresDriver implements QueueDriver {
    private pool: Pool;
    private table: string;
    private prefix: string;
    private removeOnComplete: boolean;
    private dbName: string;
    private closed = false;

    constructor(connection: string, opts: PostgresDriverOptions = {}) {
        if (!/^postgres(ql)?:\/\//i.test(connection)) {
            throw new Error('PostgreSQL URI must start with postgres:// or postgresql://');
        }
        const prefix = opts.prefix ?? 'aldareth_';
        if (!/^[A-Za-z0-9_]*$/.test(prefix)) throw new Error('Table prefix invalid');
        this.prefix = prefix;
        this.table = `${prefix}jobs`;
        this.dbName = dbNameOf(connection);
        const pg = loadDriverPackage<typeof Pg>('pg', 'pg');
        this.pool = new pg.Pool({ connectionString: connection, max: 2 });
        this.removeOnComplete = opts.removeOnComplete ?? true;
    }

    private run(sql: string, params: unknown[] = []): Promise<QueryResult> {
        return this.pool.query(sql, params);
    }

    async migrate(): Promise<void> {
        const url = new URL('../../../migrations/postgres/001_create_jobs.sql', import.meta.url);
        const sql = (await readFile(url, 'utf8')).replaceAll('{{prefix}}', this.prefix);
        await this.run(sql);
    }

    async push(job: NewJob): Promise<string> {
        const res = await this.run(
            `INSERT INTO ${this.table}
        (queue, name, payload, status, attempts, max_attempts, available_at, created_at, updated_at)
       VALUES ($1, $2, $3, 'pending', 0, $4, now() + make_interval(secs => $5::double precision), now(), now())
       RETURNING id`,
            [job.queue, job.name, job.payload, job.maxAttempts, job.delaySeconds],
        );
        return String(res.rows[0].id);
    }

    async claim(opts: { queues: string[]; limit: number; workerId: string; leaseSeconds: number }): Promise<ClaimedJob[]> {
        const token = randomUUID();
        const res = await this.run(
            `UPDATE ${this.table}
        SET status='processing', attempts=attempts+1, locked_by=$1, lock_token=$2,
            locked_until=now() + make_interval(secs => $3::double precision), updated_at=now()
      WHERE id IN (
          SELECT id FROM ${this.table}
          WHERE status='pending' AND available_at <= now() AND queue = ANY($4::text[])
          ORDER BY id
          LIMIT $5
          FOR UPDATE SKIP LOCKED
      )`,
            [opts.workerId, token, opts.leaseSeconds, opts.queues, opts.limit],
        );
        if (res.rowCount === 0) return [];

        const rows = await this.run(
            `SELECT id, queue, name, payload, attempts, max_attempts FROM ${this.table}
       WHERE lock_token = $1 AND status = 'processing' ORDER BY id`,
            [token],
        );
        const claimed: ClaimedJob[] = [];
        for (const r of rows.rows) {
            let payload: unknown;
            try {
                payload = JSON.parse(r.payload);
            } catch {
                await this.fail(String(r.id), token, 'Invalid job payload');
                continue;
            }
            claimed.push({
                id: String(r.id),
                queue: r.queue,
                name: r.name,
                payload,
                attempts: r.attempts,
                maxAttempts: r.max_attempts,
                lockToken: token,
            });
        }
        return claimed;
    }

    private async guarded(sql: string, params: unknown[]): Promise<boolean> {
        const res = await this.run(sql, params);
        return res.rowCount === 1;
    }

    complete(id: string, token: string) {
        return this.removeOnComplete
            ? this.guarded(`DELETE FROM ${this.table} WHERE id=$1 AND lock_token=$2 AND status='processing'`, [id, token])
            : this.guarded(
                  `UPDATE ${this.table} SET status='completed', locked_until=NULL, lock_token=NULL, updated_at=now()
         WHERE id=$1 AND lock_token=$2 AND status='processing'`,
                  [id, token],
              );
    }

    retry(id: string, token: string, delaySeconds: number, error: string) {
        return this.guarded(
            `UPDATE ${this.table} SET status='pending', locked_until=NULL, lock_token=NULL, last_error=$1,
         available_at=now() + make_interval(secs => $2::double precision), updated_at=now()
       WHERE id=$3 AND lock_token=$4 AND status='processing'`,
            [error, delaySeconds, id, token],
        );
    }

    fail(id: string, token: string, error: string) {
        return this.guarded(
            `UPDATE ${this.table} SET status='failed', locked_until=NULL, lock_token=NULL, last_error=$1, updated_at=now()
       WHERE id=$2 AND lock_token=$3 AND status='processing'`,
            [error, id, token],
        );
    }

    release(id: string, token: string) {
        return this.guarded(
            `UPDATE ${this.table} SET status='pending', attempts=attempts-1, locked_until=NULL, lock_token=NULL, updated_at=now()
       WHERE id=$1 AND lock_token=$2 AND status='processing'`,
            [id, token],
        );
    }

    async recoverExpired(): Promise<number> {
        // Attempts exhausted -> failed; the rest go back to the queue
        const failed = await this.run(
            `UPDATE ${this.table} SET status='failed', locked_until=NULL, lock_token=NULL,
         last_error='Lease expired and attempts exhausted', updated_at=now()
       WHERE status='processing' AND locked_until < now() AND attempts >= max_attempts`,
        );
        const requeued = await this.run(
            `UPDATE ${this.table} SET status='pending', locked_until=NULL, lock_token=NULL, updated_at=now()
       WHERE status='processing' AND locked_until < now() AND attempts < max_attempts`,
        );
        return (failed.rowCount ?? 0) + (requeued.rowCount ?? 0);
    }

    async hasActive(name: string): Promise<boolean> {
        const res = await this.run(
            `SELECT 1 AS active
        FROM ${this.table}
        WHERE name = $1
            AND status IN ('pending', 'processing')
        LIMIT 1`,
            [name],
        );
        return (res.rowCount ?? 0) > 0;
    }

    async tryLock(key: string, _ttlSeconds?: number): Promise<Lock | null> {
        const client = await this.pool.connect();
        try {
            const db = await client.query<{ db: string }>('SELECT current_database() AS db');
            const lockKey = advisoryKey(this.prefix, String(db.rows[0]?.db ?? this.dbName), key);
            const res = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [
                lockKey,
            ]);
            if (!res.rows[0]?.acquired) {
                client.release();
                return null;
            }
            let released = false;
            return {
                release: async () => {
                    if (released) return;
                    released = true;
                    try {
                        await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]);
                        client.release();
                    } catch (err) {
                        client.release(err as Error);
                        throw err;
                    }
                },
            };
        } catch (err) {
            client.release();
            throw err;
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.pool.end();
    }
}
