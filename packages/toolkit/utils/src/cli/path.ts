import fs from 'fs';
import os from 'os';
import path from 'path';
import { nanoid, upath } from '../compiled';

export const isPathString = (test: string): boolean =>
  path.posix.basename(test) !== test || path.win32.basename(test) !== test;

export const isRelativePath = (test: string): boolean =>
  /^\.\.?($|[\\/])/.test(test);

export const normalizeOutputPath = (s: string) => s.replace(/\\/g, '\\\\');

export const normalizeToPosixPath = (p: string | undefined) =>
  upath
    .normalizeSafe(path.normalize(p || ''))
    .replace(/^([a-zA-Z]+):/, (_, m: string) => `/${m.toLowerCase()}`);

/**
 * Path of the generated module that combines the server loaders of one entry.
 * `@modern-js/runtime` writes this file while generating the route code, and
 * `@modern-js/app-tools` adds the same file to the server build, so both
 * packages have to resolve the same path.
 */
export const getServerCombinedModuleFile = (
  internalDirectory: string,
  entryName: string,
) => {
  return path.join(internalDirectory, entryName, 'server-loader-combined.js');
};

export const getTemplatePath = (prefix?: string) => {
  const tmpRoot = fs.realpathSync(os.tmpdir());
  const parts = [tmpRoot];
  prefix && parts.push(prefix);
  parts.push(nanoid());
  return path.resolve(...parts);
};

export function getRealTemporaryDirectory() {
  let ret: string | null = null;
  try {
    ret = os.tmpdir();
    ret = fs.realpathSync(ret);
  } catch {}
  return ret;
}

export function splitPathString(str: string) {
  return str.split(/[\\/]/);
}

export const removeLeadingSlash = (s: string): string => s.replace(/^\/+/, '');

export const removeTailSlash = (s: string): string => s.replace(/\/+$/, '');

export const removeSlash = (s: string): string =>
  removeLeadingSlash(removeTailSlash(s));

export function formatImportPath(str: string) {
  return str.replace(/\\/g, '/');
}
