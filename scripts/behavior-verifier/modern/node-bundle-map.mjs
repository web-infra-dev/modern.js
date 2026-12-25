import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function resolvedFile(file) {
  try {
    return realpathSync(file);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
}

export function bundleScope(roots, testOutput) {
  const prefixes = roots.map(root => root + path.sep);
  const inside = file =>
    typeof file === 'string' &&
    prefixes.some(root => file.startsWith(root)) &&
    !(testOutput && file.startsWith(testOutput + path.sep)) &&
    !file.split(path.sep).includes('node_modules');
  return {
    inside,
    physicalFile(file) {
      const physical = resolvedFile(file);
      if (inside(physical) && statSync(physical).isFile()) return physical;
    },
  };
}

function latestMapComment(text) {
  let ref;
  for (const match of text.matchAll(
    /^\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/gm,
  ))
    ref = match[1];
  return ref;
}

function version(file) {
  return statSync(file, { bigint: true });
}

function sameVersion(before, after) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(
    key => before[key] === after[key],
  );
}

export function readBundleMap(text, file, physicalFile, compiled) {
  const ref = compiled ? compiled.sourceMapURL : latestMapComment(text);
  try {
    let json;
    let mapFile = file;
    let mapPath = compiled ? fileURLToPath(compiled.url) : file;
    if (ref?.startsWith('data:')) {
      const inline = /^data:application\/json(?:;[^;,]+)*;base64,(.+)$/i.exec(
        ref,
      );
      if (!inline) return { unavailable: 'unsupported inline map' };
      json = Buffer.from(inline[1], 'base64').toString('utf8');
    } else {
      // Debugger.enable also reports scripts compiled before observation. In
      // that case even a stable map can be newer than the compiled program.
      if (compiled?.replayed)
        return { unavailable: 'script compiled before capture' };
      const url = ref
        ? new URL(ref, compiled?.url ?? pathToFileURL(file))
        : pathToFileURL(`${mapPath}.map`);
      if (url.protocol !== 'file:' || url.hostname)
        return { unavailable: 'non-local map' };
      mapPath = fileURLToPath(url);
      mapFile = physicalFile(mapPath);
      if (!mapFile) {
        if (!ref && !lstatSync(mapPath, { throwIfNoEntry: false }))
          return { noMap: true };
        return { unavailable: 'missing or out-of-scope map' };
      }
      // Use the physical file for scope checks and reads, but keep the URL's
      // path as the base for relative sources within a symlinked map.
      const generated = compiled && version(file);
      const external = compiled && version(mapFile);
      json = readFileSync(mapFile, 'utf8');
      if (
        compiled &&
        (readFileSync(file, 'utf8') !== text ||
          !sameVersion(generated, version(file)) ||
          !sameVersion(external, version(mapFile)))
      )
        return { unavailable: 'external map without matching generated file' };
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
      return { text, map, mapPath, mapFile };
  } catch (error) {
    if (!(
      error instanceof SyntaxError ||
      error instanceof URIError ||
      error.code?.startsWith('ERR_INVALID_') ||
      ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)
    ))
      throw error;
  }
  return { unavailable: 'missing or invalid map' };
}
