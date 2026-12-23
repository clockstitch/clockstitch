// The built worker with a backup folder that stops responding. Opening a pipe
// without a writer waits in the system, like a disconnected network drive.
const fs = require('node:fs');
const { join } = require('node:path');
const { workerData } = require('node:worker_threads');
if (workerData.role === 'copies')
  fs.copyFileSync = () => {
    fs.writeFileSync(join(workerData.dir, 'stalled'), '');
    fs.openSync(join(workerData.dir, 'pipe'), 'r');
  };
require('../build/backup-worker.cjs');
