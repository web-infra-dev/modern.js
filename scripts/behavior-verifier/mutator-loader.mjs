import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC ?? 'null');

export function mutate(source, filePath) {
  if (filePath !== spec?.filePath) return source;
  const { start, end, before, after, markerFile } = spec;
  if (source.slice(start, end) !== before)
    throw new Error(`Stale mutation at ${filePath}:${start}`);
  // One O_APPEND byte per load. Concurrent or interrupted loaders need no lock.
  appendFileSync(markerFile, '1');
  return source.slice(0, start) + after + source.slice(end);
}

const builderDir = fileURLToPath(
  new URL('../../packages/cli/builder/dist/', import.meta.url),
);
const builders = new Set(
  ['cjs/createBuilder.js', 'esm-node/createBuilder.mjs'].map(file =>
    path.resolve(builderDir, file),
  ),
);

function targetsBuilder(file) {
  return spec?.targetRuntime === 'browser' && builders.has(file);
}

export function transformModule(source, file) {
  if (spec?.targetRuntime !== 'browser') return mutate(source, file);
  if (!targetsBuilder(file)) return source;
  const anchor = 'rsbuildConfig.plugins = [';
  if (source.split(anchor).length !== 2)
    throw new Error(`Cannot instrument builder: ${file}`);
  const plugin = new URL('./browser-builder-plugin.mjs', import.meta.url).href;
  return source.replace(
    anchor,
    () => `${anchor}(await import(${JSON.stringify(plugin)})).default,`,
  );
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (
    result.format === 'module' &&
    url.startsWith('file:') &&
    (targetsBuilder(fileURLToPath(url)) ||
      (spec?.targetRuntime !== 'browser' &&
        fileURLToPath(url) === spec?.filePath))
  ) {
    return {
      ...result,
      source: transformModule(
        Buffer.from(result.source).toString('utf8'),
        fileURLToPath(url),
      ),
    };
  }
  return result;
}
