import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readScriptCoverage } from '../core/coverage-mutants.mjs';
import { realPath } from '../core/mutation-runtime.mjs';

function readBundle(file, insideWorkspace) {
  try {
    const text = readFileSync(file, 'utf8');
    let ref;
    for (const match of text.matchAll(
      /^\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/gm,
    ))
      ref = match[1];
    let json;
    let mapPath = file;
    if (ref?.startsWith('data:')) {
      const inline = /^data:application\/json(?:;[^;,]+)*;base64,(.+)$/i.exec(
        ref,
      );
      if (!inline) return;
      json = Buffer.from(inline[1], 'base64').toString('utf8');
    } else {
      const url = ref
        ? new URL(ref, pathToFileURL(file))
        : pathToFileURL(`${file}.map`);
      if (url.protocol !== 'file:') return;
      mapPath = realPath(fileURLToPath(url));
      if (!insideWorkspace(mapPath)) return;
      json = readFileSync(mapPath, 'utf8');
    }
    const map = JSON.parse(json);
    if (
      map?.version === 3 &&
      Array.isArray(map.sources) &&
      map.sources.every(
        source => source === null || typeof source === 'string',
      ) &&
      typeof map.mappings === 'string'
    )
      return { text, map, mapPath };
  } catch (error) {
    // Generated scripts can be ephemeral or have missing/invalid map comments.
    if (
      error instanceof SyntaxError ||
      error instanceof URIError ||
      error.code?.startsWith('ERR_INVALID_') ||
      ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)
    )
      return;
    throw error;
  }
}

export function collectBundled(dir, { app, testRoot }, inScope) {
  const roots = [app, testRoot].map(root => realPath(root) + path.sep);
  const insideWorkspace = file =>
    roots.some(root => file.startsWith(root)) &&
    !file.split(path.sep).includes('node_modules');
  const bundles = new Map();
  const entries = [];
  for (const rawScriptCoverage of readScriptCoverage(dir)) {
    if (!rawScriptCoverage.url.startsWith('file:')) continue;
    const file = realPath(fileURLToPath(rawScriptCoverage.url));
    if (!insideWorkspace(file) || inScope(file)) continue;
    if (!bundles.has(file))
      bundles.set(file, readBundle(file, insideWorkspace));
    const bundle = bundles.get(file);
    if (bundle) entries.push({ ...bundle, rawScriptCoverage });
  }
  return entries;
}
