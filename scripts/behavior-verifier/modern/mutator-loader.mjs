import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isInternalThread } from 'node:worker_threads';
import {
  realPath,
  recordHitKey,
  wrapMutation,
} from '../core/mutation-runtime.mjs';
import { targetsBuilder, instrumentBuilder } from './builder-hook.mjs';

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC ?? 'null');
const target = spec?.filePath && realPath(spec.filePath);
const targetsFile = file => target && realPath(file) === target;

if (isInternalThread && spec?.targetRuntime !== 'browser' && spec?.markerFile) {
  // Node's asynchronous hook thread does not run the process preload.
  // Append at the hit so loader shutdown cannot drop a buffered tail.
  globalThis[Symbol.for(recordHitKey)] = () =>
    appendFileSync(spec.markerFile, '1\n');
}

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
  return targetsBuilder(file) ? instrumentBuilder(source, file) : source;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (result.format !== 'module' || !url.startsWith('file:')) return result;
  const file = fileURLToPath(url);
  if (
    !targetsBuilder(file) &&
    !(spec?.targetRuntime !== 'browser' && targetsFile(file))
  )
    return result;
  return {
    ...result,
    source: transformModule(Buffer.from(result.source).toString('utf8'), file),
  };
}
