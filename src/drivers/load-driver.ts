import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface MysqlConnectionOptions {
    uri?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    socketPath?: string;
    ssl?: string | object;
    connectionLimit?: number;
    [key: string]: unknown;
}

export interface MongoConnectionOptions {
    [key: string]: unknown;
}

export function loadDriverPackage<T>(id: string, pkg: string): T {
    try {
        return require(id) as T;
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'MODULE_NOT_FOUND') {
            throw new Error(`Missing driver package "${pkg}" — install it with: npm install ${pkg}`);
        }
        throw err;
    }
}
