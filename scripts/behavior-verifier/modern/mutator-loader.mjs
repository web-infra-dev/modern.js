import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInternalThread, threadId } from 'node:worker_threads';
import {
  realPath,
  recordHitKey,
  wrapMutation,
} from '../core/mutation-runtime.mjs';
import {
  instrumentSpreads,
  observeKey,
  spreadRecorder,
} from '../core/property-mutant.mjs';
import { targetsBuilder, instrumentBuilder } from './builder-hook.mjs';

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC ?? 'null');
const target = spec?.filePath && realPath(spec.filePath);
const targetsFile = file => target && realPath(file) === target;

// The preload imports this module in the application, and Node also loads it
// in the asynchronous hook thread. Each needs its own spread recorder.
if (spec?.spreadDir)
  globalThis[Symbol.for(observeKey)] = spreadRecorder(
    join(spec.spreadDir, `${process.pid}-${threadId}.spreads`),
  );

if (isInternalThread && spec?.targetRuntime !== 'browser' && spec?.markerFile) {
  // Node's asynchronous hook thread does not run the process preload.
  // Append at the hit so loader shutdown cannot drop a buffered tail.
  globalThis[Symbol.for(recordHitKey)] = () =>
    appendFileSync(spec.markerFile, '1\n');
}

const observe = file =>
  spec?.spreadDir &&
  file.startsWith(spec.packages) &&
  /\.[cm]?jsx?$/.test(file) &&
  !/[\\/]node_modules[\\/]/.test(file);

// Also called by the browser loader. Compilation proves load, not execution.
export function mutate(source, file) {
  if (!targetsFile(file)) return source;
  const transformed = wrapMutation(source, spec);
  appendFileSync(spec.loadedFile, '1');
  return transformed;
}

export function transformModule(source, file) {
  if (spec?.targetRuntime !== 'browser' && targetsFile(file))
    return mutate(source, file);
  if (targetsBuilder(file)) return instrumentBuilder(source, file);
  return observe(file)
    ? (instrumentSpreads(source, file)?.code ?? source)
    : source;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (result.format !== 'module' || !url.startsWith('file:')) return result;
  const file = fileURLToPath(url);
  if (
    !targetsBuilder(file) &&
    !observe(file) &&
    !(spec?.targetRuntime !== 'browser' && targetsFile(file))
  )
    return result;
  return {
    ...result,
    source: transformModule(Buffer.from(result.source).toString('utf8'), file),
  };
}
