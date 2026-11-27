import aldareth from './aldareth.js';

try {
    const result = await aldareth.work({
        stopWhenEmpty: true,
        maxTime: 55,
        lock: { key: 'example-worker' },
    });
    console.log(`processed=${result.processed} timedOut=${result.timedOut} skippedByLock=${result.skippedByLock ?? false}`);
} finally {
    await aldareth.close();
}
