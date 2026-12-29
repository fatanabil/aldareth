export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';
export type LogFormat = 'pretty' | 'plain' | 'json' | 'none';

export interface LogOptions {
    level?: LogLevel;
    format?: LogFormat;
    stream?: NodeJS.WritableStream;
}

export interface ResolvedLogOptions {
    level: LogLevel;
    format: LogFormat;
    stream: NodeJS.WritableStream;
}

const RANK: Record<LogLevel, number> = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

const LEVELS = new Set<string>(['silent', 'error', 'warn', 'info', 'debug']);
const FORMATS = new Set<string>(['pretty', 'plain', 'json', 'none']);

function envLevel(): LogLevel | undefined {
    const raw = process.env.ALDARETH_LOG_LEVEL?.trim().toLowerCase();
    return raw && LEVELS.has(raw) ? (raw as LogLevel) : undefined;
}

function envFormat(): LogFormat | undefined {
    const raw = process.env.ALDARETH_LOG_FORMAT?.trim().toLowerCase();
    return raw && FORMATS.has(raw) ? (raw as LogFormat) : undefined;
}

export function resolveLogOptions(opts: LogOptions = {}): ResolvedLogOptions {
    const stream = opts.stream ?? process.stderr;
    const tty = Boolean((stream as { isTTY?: boolean }).isTTY);
    const format = opts.format ?? envFormat() ?? (tty ? 'pretty' : 'plain');
    const level = opts.level ?? envLevel() ?? (tty ? 'info' : 'warn');
    return { level: format === 'none' ? 'silent' : level, format, stream };
}

export function enabled(level: LogLevel, event: LogLevel): boolean {
    return level !== 'silent' && RANK[event] <= RANK[level];
}

export function oneLine(value: unknown, max = 200): string {
    return String(value)
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .slice(0, max);
}

export type LogFields = Record<string, string | number | boolean | null>;

export function writeLine(resolved: ResolvedLogOptions, level: LogLevel, event: string, fields: LogFields): void {
    const { format, stream } = resolved;

    if (format === 'json') {
        stream.write(`${JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields })}\n`);
        return;
    }

    const values = Object.entries(fields)
        .map(([key, value]) => `${key}=${plainValue(key, value)}`)
        .join(' ');
    stream.write(`${new Date().toISOString()} ${level.padEnd(5)} ${event}${values ? ` ${values}` : ''}\n`);
}

function plainValue(key: string, value: string | number | boolean | null): string {
    if (value === null) return 'null';
    if (typeof value !== 'string') return String(value);
    const text = key === 'error' ? oneLine(value) : value;
    return /[\s"\\\x00-\x1f\x7f]/.test(text) ? JSON.stringify(text) : text;
}
