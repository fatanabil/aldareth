import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

// Only ALDARETH_TEST_*: ALDARETH_DB_URL and friends must not leak into the test process.
try {
    const env = parseEnv(readFileSync('.env', 'utf8'));
    for (const [key, value] of Object.entries(env)) {
        if (key.startsWith('ALDARETH_TEST_') && value !== undefined && process.env[key] === undefined) {
            process.env[key] = value;
        }
    }
} catch {
    // no .env — the suites read the environment as-is
}
