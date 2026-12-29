import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { driverFromUri } from '../drivers/resolve.js';
import path from 'node:path';

const FILES: Record<string, string> = {
    'aldareth.ts': `import { createAldareth } from 'aldareth';
import { ExampleJob } from './jobs/example-job.js';

// The worker resolves jobs by name, so every job class has to be listed here.
export default createAldareth({
    jobs: [ExampleJob],
});
`,
    'jobs/example-job.ts': `import { Job } from 'aldareth';

export class ExampleJob extends Job<{ message?: string }> {
    static jobName = 'example';

    async handle() {
        console.log('ExampleJob ran:', this.data.message ?? 'dispatch me from your app');

        // Dispatch it from anywhere in your app:
        // await ExampleJob.dispatch({ message: 'hello' });
    }
}
`,
    'worker.ts': `import aldareth from './aldareth.js';

// One bounded run per cron tick (max 55s so it ends before the next minute).
// Cron: * * * * * cd /path/to/app && node dist/worker.js
aldareth
    .work({ stopWhenEmpty: true, maxTime: 55 })
    .finally(() => aldareth.close())
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
`,
    'schedule.ts': `import { Schedule } from 'aldareth';

export default new Schedule({
    timezone: 'UTC',

    // Required by withoutOverlapping() — uncomment together with the import above it:
    //   import aldareth from './aldareth.js';
    //   hasActive: (jobName) => aldareth.driver.hasActive(jobName),

    // Dispatch the example job daily at 08:00 — also import ExampleJob from './jobs/example-job.js':
    // schedule.job(ExampleJob).dailyAt('08:00');
});
`,
    'run-schedule.ts': `import { scheduleRun } from 'aldareth';
import schedule from './schedule.js';

// Runs the tasks due for this minute and exits. Cron:
//   * * * * * cd /path/to/app && node dist/run-schedule.js
scheduleRun(schedule, { once: true }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
`,
};

const SCRIPTS = (base: string): Record<string, string> => ({
    'aldareth:migrate': 'aldareth migrate',
    'aldareth:worker': `tsx ${path.posix.join(base, 'worker.ts')}`,
    'aldareth:schedule': `tsx ${path.posix.join(base, 'run-schedule.ts')}`,
});

const DOTENV = `ALDARETH_DB_URL=mysql://user:password@127.0.0.1:3306/aldareth\n`;

function createFile(rel: string, content: string) {
    const full = path.resolve(process.cwd(), rel);
    if (existsSync(full)) {
        console.log(`[aldareth] skip    ${rel} (already exists)`);
        return;
    }
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    console.log(`[aldareth] created ${rel}`);
}

function addScripts(base: string) {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    if (!existsSync(pkgPath)) {
        console.log('[aldareth] skip    package.json (not found)');
        return;
    }

    const raw = readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw);
    pkg.scripts ??= {};

    const added: string[] = [];
    for (const [name, command] of Object.entries(SCRIPTS(base))) {
        if (pkg.scripts[name]) {
            console.log(`[aldareth] skip    script "${name}" (already exists)`);
            continue;
        }
        pkg.scripts[name] = command;
        added.push(name);
    }
    if (!added.length) return;

    const indent = /^[ \t]+/m.exec(raw)?.[0] ?? '  ';
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, indent)}\n`);
    console.log(`[aldareth] added   scripts: ${added.join(', ')}`);
}

function tsxInstalled(): boolean {
    try {
        createRequire(path.join(process.cwd(), 'package.json')).resolve('tsx/package.json');
        return true;
    } catch {
        return false;
    }
}

function installTsx(): boolean {
    console.log('[aldareth] installing tsx...');
    try {
        execSync('npm install --save-dev tsx', { stdio: 'inherit' });
        return true;
    } catch {
        return false;
    }
}

// Non-TTY (CI, piped input) takes the default instead of blocking on a prompt.
async function askDir(): Promise<string> {
    if (!process.stdin.isTTY) return 'src';
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await rl.question('Folder for the Aldareth files [src]: ');
        return answer.trim() || 'src';
    } finally {
        rl.close();
    }
}

function driverPackage(): string {
    const envPath = path.resolve(process.cwd(), '.env');
    if (existsSync(envPath)) {
        const match = /^\s*ALDARETH_DB_URL\s*=\s*['"]?([^'"\s#]+)/m.exec(readFileSync(envPath, 'utf8'));
        if (match) {
            const kind = driverFromUri(match[1]!);
            return kind === 'postgres' ? 'pg' : kind === 'mongodb' ? 'mongodb' : 'mysql2';
        }
    }
    return 'mysql2';
}

export async function runInit(dir?: string) {
    // posix path: the npm scripts must work on Windows shells too
    const base = (dir ?? (await askDir())).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9._/-]+$/.test(base) || base.startsWith('/') || base.split('/').includes('..')) {
        throw new Error(`Folder must be a relative path inside the project: ${JSON.stringify(base)}`);
    }

    for (const [rel, content] of Object.entries(FILES)) createFile(path.posix.join(base, rel), content);
    createFile('.env', DOTENV);
    addScripts(base);

    const hasTsx = tsxInstalled() || installTsx();
    if (hasTsx) console.log('[aldareth] tsx is available');

    const steps: string[] = [];
    if (!hasTsx) steps.push('npm install --save-dev tsx');
    steps.push(
        `npm install ${driverPackage()}`,
        'set ALDARETH_DB_URL in .env',
        'npx aldareth migrate',
        'npm run aldareth:worker   |   npm run aldareth:schedule',
    );

    console.log(
        ['', 'next:', ...steps.map((s, i) => `  ${i + 1}. ${s}`)].join('\n'),
    );
}
