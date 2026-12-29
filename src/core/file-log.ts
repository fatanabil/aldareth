import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type LogChannel = 'single' | 'daily';

export interface FileLogStreamOptions {
    dir?: string;
    name: string;
    channel?: LogChannel;
}

export interface FileLogCleanupOptions {
    dir?: string;
    name: string;
    channel?: LogChannel;
    maxBytes?: number;
    maxLines?: number;
    retentionDays?: number;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 7;

const pad2 = (n: number) => String(n).padStart(2, '0');

function localDate(d = new Date()): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function defaultDir(): string {
    return path.join(process.cwd(), 'logs', 'aldareth');
}

function assertName(name: string): void {
    if (!name || /[/\\]|\.\.|[\x00-\x1f\x7f]/.test(name)) throw new Error(`Log name invalid: ${JSON.stringify(name)}`);
}

function fileName(dir: string, name: string, channel: LogChannel): string {
    return channel === 'daily'
        ? path.join(dir, `${name}-${localDate()}.log`)
        : path.join(dir, `${name}.log`);
}

export function createFileLogStream(opts: FileLogStreamOptions): NodeJS.WritableStream {
    assertName(opts.name);
    const dir = opts.dir ?? defaultDir();
    mkdirSync(dir, { recursive: true });
    const channel = opts.channel ?? 'single';

    return {
        write(chunk: string) {
            try {
                appendFileSync(fileName(dir, opts.name, channel), chunk);
            } catch {
                return false;
            }
            return true;
        },
    } as unknown as NodeJS.WritableStream;
}

/** Daily self-scheduled cleanup. Returns a stop function for the midnight timer. */
export function startLogCleanup(opts: FileLogCleanupOptions): () => void {
    assertName(opts.name);
    const dir = opts.dir ?? defaultDir();
    mkdirSync(dir, { recursive: true });
    const channel = opts.channel ?? 'single';
    const marker = path.join(dir, `.${opts.name}.cleanup`);

    const tick = () => {
        if (readMarker(marker) === localDate()) return;
        try {
            if (channel === 'daily') {
                sweepDaily(dir, opts.name, opts.retentionDays ?? DEFAULT_RETENTION_DAYS);
            } else {
                trimSingle(fileName(dir, opts.name, 'single'), opts.maxBytes ?? DEFAULT_MAX_BYTES, opts.maxLines);
            }
            writeFileSync(marker, localDate());
        } catch {
            return;
        }
    };

    tick();

    let timer: NodeJS.Timeout | undefined;
    const scheduleNext = () => {
        timer = setTimeout(() => {
            tick();
            scheduleNext();
        }, msUntilMidnight());
        timer.unref();
    };
    scheduleNext();

    return () => {
        if (timer) clearTimeout(timer);
    };
}

function readMarker(marker: string): string | undefined {
    try {
        return readFileSync(marker, 'utf8').trim();
    } catch {
        return undefined;
    }
}

function msUntilMidnight(now = new Date()): number {
    const next = new Date(now);
    next.setHours(24, 0, 0, 0);
    return Math.max(1000, next.getTime() - now.getTime());
}

function trimSingle(file: string, maxBytes: number, maxLines?: number): void {
    let size: number;
    try {
        size = statSync(file).size;
    } catch {
        return;
    }
    if (maxBytes > 0 && size > maxBytes) trimBytes(file, maxBytes);
    if (maxLines && maxLines > 0) trimLines(file, maxLines);
}

function trimBytes(file: string, maxBytes: number): void {
    const size = statSync(file).size;
    if (size <= maxBytes) return;

    const buffer = Buffer.alloc(maxBytes);
    const fd = openSync(file, 'r');
    let bytesRead = 0;
    try {
        bytesRead = readSync(fd, buffer, 0, maxBytes, size - maxBytes);
    } finally {
        closeSync(fd);
    }

    const data = buffer.subarray(0, bytesRead);
    const newline = data.indexOf(0x0a);
    writeAtomic(file, newline >= 0 ? data.subarray(newline + 1) : data);
}

function trimLines(file: string, maxLines: number): void {
    let text: string;
    try {
        text = readFileSync(file, 'utf8');
    } catch {
        return;
    }
    const body = text.endsWith('\n') ? text.slice(0, -1) : text;
    const lines = body.split('\n');
    if (lines.length <= maxLines) return;
    writeAtomic(file, `${lines.slice(-maxLines).join('\n')}\n`);
}

function writeAtomic(file: string, data: string | Buffer): void {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, file);
}

function sweepDaily(dir: string, name: string, retentionDays: number): void {
    const cutoff = new Date();
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - (retentionDays - 1));

    const pattern = new RegExp(`^${escapeRegExp(name)}-(\\d{4})-(\\d{2})-(\\d{2})\\.log$`);
    for (const entry of readdirSync(dir)) {
        const match = pattern.exec(entry);
        if (!match) continue;
        const day = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
        if (day.getTime() < cutoff.getTime()) unlinkSync(path.join(dir, entry));
    }
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
