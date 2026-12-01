// Stands in for the framework CLI inside the server build process: writes the
// server bundles into the staging directory and records what it was given.
const fs = require('fs');
const path = require('path');

const cwd = process.cwd();
const stageDir = path.join(cwd, 'dist.server-stage');
fs.mkdirSync(path.join(stageDir, 'bundles'), { recursive: true });
fs.writeFileSync(path.join(stageDir, 'bundles', 'main.js'), 'server bundle');
fs.writeFileSync(path.join(stageDir, 'route.json'), '{}');

fs.writeFileSync(
  path.join(cwd, 'child-record.json'),
  JSON.stringify({
    argv: process.argv.slice(2),
    role: process.env.MODERN_BUILD_PROCESS_ROLE,
    nodeOptions: process.env.NODE_OPTIONS,
    rayonThreads: process.env.RAYON_NUM_THREADS,
  }),
);

console.log('fake server build finished');

if (process.env.FAKE_CHILD_FAIL === '1') {
  console.error('fake server build failure');
  process.exit(3);
}
