import aldareth from './aldareth.js';

try {
    await aldareth.scheduleRun({ once: true, lock: { key: 'example-scheduler' } });
} finally {
    await aldareth.close();
}
