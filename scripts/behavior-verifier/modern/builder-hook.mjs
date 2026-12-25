import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { realPath } from '../core/mutation-runtime.mjs';
import { gateError } from '../core/pipeline.mjs';

const builderDir = new URL(
  '../../../packages/cli/builder/dist/',
  import.meta.url,
);
const builders = new Set(
  [
    'cjs/createBuilder.js',
    'esm-node/createBuilder.mjs',
    'esm/createBuilder.mjs',
  ].map(file => realPath(fileURLToPath(new URL(file, builderDir)))),
);

export function targetsBuilder(file) {
  return builders.has(realPath(file));
}

export function instrumentBuilder(source, file) {
  // Register last so the post hook follows framework/user post hooks too.
  const anchor = '...rsbuildConfig.plugins || []';
  if (source.split(anchor).length !== 2)
    throw new Error(`Cannot instrument builder: ${file}`);
  const plugin = new URL('./browser-builder-plugin.mjs', import.meta.url).href;
  return source.replace(
    anchor,
    () => `${anchor}, (await import(${JSON.stringify(plugin)})).default`,
  );
}

export function findBuildFailure(dir) {
  for (const name of readdirSync(dir).sort()) {
    if (!/^modern-(build|dev)-\d+\.log$/.test(name)) continue;
    const lines = stripVTControlCharacters(
      readFileSync(path.join(dir, name), 'utf8'),
    )
      .split(/\r?\n/)
      .map(line => line.trim());
    const failure = lines.find(
      line =>
        /^error\s+(?:build failed in\b|build errors?:|(?:typescript )?compilation failed\b)/i.test(
          line,
        ) ||
        /^(?:error\s+)?compile errors?\b/i.test(line) ||
        /^modern build exited with code [1-9]\d*$/.test(line),
    );
    if (failure) {
      const detail = lines.find(line => /^[×✖]\s+\S/.test(line));
      return [failure, detail].filter(Boolean).join('\n').slice(0, 600);
    }
  }
}

export function checkControlBuild(dir, { modern: { testFile }, control }) {
  const message = findBuildFailure(dir);
  if (message)
    throw gateError('CONTROL_OFF_UNBUILDABLE', { testFile, control, message });
}
