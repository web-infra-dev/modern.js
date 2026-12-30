import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { stopCoverage, takeCoverage } from 'node:v8';

if (process.env.NODE_V8_COVERAGE) {
  if (process.env.BEHAVIOR_NODE_BUNDLE_CAPTURE) {
    try {
      const { captureNodeBundles } = await import('./node-bundle-snapshot.mjs');
      captureNodeBundles(JSON.parse(process.env.BEHAVIOR_NODE_BUNDLE_CAPTURE));
    } catch {
      // The parent checks for missing capture evidence. Do not break the run.
    }
  }
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      takeCoverage();
      // Suppress the exit snapshot of reset counters (filenames use milliseconds).
      stopCoverage();
      process.exit(0);
    });
  }
}

// Test helpers can consume a compiler's stderr without forwarding it to Rstest.
// Keep a per-compiler log regardless of how the test launched the CLI.
const [, cli = '', command] = process.argv;
const logDir =
  process.env.BEHAVIOR_BUILD_LOG_DIR || process.env.NODE_V8_COVERAGE;
if (
  logDir &&
  /^modern(?:\.js)?$/.test(path.basename(cli)) &&
  ['build', 'dev'].includes(command)
) {
  const log = path.join(logDir, `modern-${command}-${process.pid}.log`);
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    stream.write = function (chunk, ...args) {
      appendFileSync(log, chunk);
      return write.call(this, chunk, ...args);
    };
  }
  if (command === 'build')
    process.once('exit', code => {
      if (code > 0)
        appendFileSync(log, `\nmodern build exited with code ${code}\n`);
    });
}
