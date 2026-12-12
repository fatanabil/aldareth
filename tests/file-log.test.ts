import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConsoleReporter, createFileLogStream, startLogCleanup } from '../src/index.js';

const dirs: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'aldareth-logs-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const pad2 = (n: number) => String(n).padStart(2, '0');

function dayName(offset = 0): string {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

describe('createFileLogStream', () => {
    it('single menulis dan meng-append ke <name>.log', () => {
        const dir = tempDir();
        const stream = createFileLogStream({ dir, name: 'worker' });

        stream.write('satu\n');
        stream.write('dua\n');

        expect(readFileSync(path.join(dir, 'worker.log'), 'utf8')).toBe('satu\ndua\n');
    });

    it('daily menamai file dengan tanggal lokal', () => {
        const dir = tempDir();
        createFileLogStream({ dir, name: 'scheduler', channel: 'daily' }).write('x\n');

        const file = path.join(dir, `scheduler-${dayName()}.log`);
        expect(readFileSync(file, 'utf8')).toBe('x\n');
    });

    it('membuat direktori log bila belum ada', () => {
        const dir = path.join(tempDir(), 'nested', 'aldareth');
        createFileLogStream({ dir, name: 'worker' }).write('a\n');

        expect(readFileSync(path.join(dir, 'worker.log'), 'utf8')).toBe('a\n');
    });

    it('menjadi stream untuk reporter', () => {
        const dir = tempDir();
        const reporter = createConsoleReporter({
            level: 'info',
            format: 'plain',
            stream: createFileLogStream({ dir, name: 'worker' }),
        });

        reporter({ type: 'job:fail', id: '1', name: 'send-email', ms: 5, error: 'boom' });

        expect(readFileSync(path.join(dir, 'worker.log'), 'utf8')).toContain('job:fail');
    });
});

describe('startLogCleanup single', () => {
    it('memangkas byte tertua dan menyisakan ekor terbaru', () => {
        const dir = tempDir();
        const file = path.join(dir, 'worker.log');
        const lines = Array.from({ length: 20 }, (_, i) => `baris-${pad2(i)}-xxxxxxxx`);
        writeFileSync(file, `${lines.join('\n')}\n`);

        startLogCleanup({ dir, name: 'worker', channel: 'single', maxBytes: 100 })();

        const text = readFileSync(file, 'utf8');
        expect(statSync(file).size).toBeLessThanOrEqual(100);
        expect(text).toContain(lines.at(-1)!);
        expect(text).not.toContain(lines[0]!);
    });

    it('memangkas baris tertua saat melewati maxLines', () => {
        const dir = tempDir();
        const file = path.join(dir, 'worker.log');
        writeFileSync(file, `${Array.from({ length: 10 }, (_, i) => `line-${i}`).join('\n')}\n`);

        startLogCleanup({ dir, name: 'worker', channel: 'single', maxBytes: 1024 * 1024, maxLines: 3 })();

        expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toEqual(['line-7', 'line-8', 'line-9']);
    });

    it('tidak menyentuh file tanpa isi berlebih', () => {
        const dir = tempDir();
        const file = path.join(dir, 'worker.log');
        writeFileSync(file, 'pendek\n');

        startLogCleanup({ dir, name: 'worker', channel: 'single', maxBytes: 1024 })();

        expect(readFileSync(file, 'utf8')).toBe('pendek\n');
    });
});

describe('startLogCleanup daily', () => {
    it('menghapus file lebih tua dari retentionDays dan menyisakan milik proses lain', () => {
        const dir = tempDir();
        for (const offset of [0, -1, -2, -3, -10]) {
            writeFileSync(path.join(dir, `scheduler-${dayName(offset)}.log`), 'x\n');
        }
        writeFileSync(path.join(dir, `worker-${dayName(-10)}.log`), 'x\n');
        writeFileSync(path.join(dir, 'notes.txt'), 'x\n');

        startLogCleanup({ dir, name: 'scheduler', channel: 'daily', retentionDays: 3 })();

        expect(existsSync(path.join(dir, `scheduler-${dayName(0)}.log`))).toBe(true);
        expect(existsSync(path.join(dir, `scheduler-${dayName(-1)}.log`))).toBe(true);
        expect(existsSync(path.join(dir, `scheduler-${dayName(-2)}.log`))).toBe(true);
        expect(existsSync(path.join(dir, `scheduler-${dayName(-3)}.log`))).toBe(false);
        expect(existsSync(path.join(dir, `scheduler-${dayName(-10)}.log`))).toBe(false);
        expect(existsSync(path.join(dir, `worker-${dayName(-10)}.log`))).toBe(true);
        expect(existsSync(path.join(dir, 'notes.txt'))).toBe(true);
    });
});

describe('marker harian', () => {
    it('hanya menjalankan cleanup sekali per hari', () => {
        const dir = tempDir();
        const file = path.join(dir, 'worker.log');
        const blob = `${'x'.repeat(500)}\n`;

        writeFileSync(file, blob);
        startLogCleanup({ dir, name: 'worker', channel: 'single', maxBytes: 50 })();

        expect(statSync(file).size).toBeLessThanOrEqual(50);
        expect(existsSync(path.join(dir, '.worker.cleanup'))).toBe(true);

        writeFileSync(file, blob);
        startLogCleanup({ dir, name: 'worker', channel: 'single', maxBytes: 50 })();

        expect(statSync(file).size).toBeGreaterThan(50);
    });

    it('menyimpan tanggal hari ini di marker', () => {
        const dir = tempDir();
        writeFileSync(path.join(dir, 'worker.log'), 'x\n');

        startLogCleanup({ dir, name: 'worker', channel: 'single' })();

        expect(readFileSync(path.join(dir, '.worker.cleanup'), 'utf8')).toBe(dayName());
    });
});
