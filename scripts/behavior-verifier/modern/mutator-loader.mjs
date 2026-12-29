import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { realPath, wrapMutation } from '../core/mutation-runtime.mjs';
import { instrumentSpreads } from '../core/property-mutant.mjs';
import { targetsBuilder, instrumentBuilder } from './builder-hook.mjs';

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC ?? 'null');
const target = spec?.filePath && realPath(spec.filePath);
const targetsFile = file => target && realPath(file) === target;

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
