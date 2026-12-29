import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { observeKey, spreadRecorder } from '../core/property-mutant.mjs';
import Module from 'node:module';
import { recordHitKey } from '../core/mutation-runtime.mjs';
import { transformModule } from './mutator-loader.mjs';

function installHitRecorder(markerFile) {
  let pending = 0;
  let first = true;
  let exiting = false;
  function flush() {
    if (pending) appendFileSync(markerFile, `${pending}\n`);
    pending = 0;
  }
  globalThis[Symbol.for(recordHitKey)] = () => {
    pending++;
    if (first || exiting || pending === 256) flush();
    first = false;
  };
  process.once('exit', () => {
    exiting = true;
    flush();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    function onSignal() {
      flush();
      // Preserve application signal handlers, or the default termination.
      if (process.listenerCount(signal) === 1) {
        process.off(signal, onSignal);
        process.kill(process.pid, signal);
      }
    }
    process.on(signal, onSignal);
  }
}

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC ?? 'null');
if (spec) {
  if (spec.spreadDir)
    globalThis[Symbol.for(observeKey)] = spreadRecorder(
      join(spec.spreadDir, `${process.pid}-${threadId}.spreads`),
    );
  if (spec.targetRuntime !== 'browser' && spec.markerFile)
    installHitRecorder(spec.markerFile);
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (source, filename, ...args) {
    return compile.call(
      this,
      transformModule(source, filename),
      filename,
      ...args,
    );
  };
  Module.register('./mutator-loader.mjs', import.meta.url);
}
