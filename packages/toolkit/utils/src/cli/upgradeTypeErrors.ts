import path from 'path';
import { fs } from '../compiled';
import { readTsConfigByFile, resolveTsConfigExtends } from './get';

/**
 * Lets an upper framework (e.g. EdenX) reword the hint for its own preset.
 * `presets` are package names whose `base.json` is the bundler-mode base
 * preset (`module: ESNext`, `moduleResolution: bundler`).
 */
export interface TsconfigUpgradeHint {
  presets?: string[];
  message?: (count: number) => string;
}

export interface TypeErrorIssue {
  /** `TS7016` or `7016`. */
  code: string | number;
  message: string;
  /** Absolute path of the file the error is reported in. */
  file?: string;
}

const defaultMessage = (count: number) =>
  `${count} type error(s) are caused by the @modern-js/tsconfig base change in 3.14, see https://modernjs.dev/en/guides/basic-features/typescript#upgrade`;

const CODES = new Set(['1202', '1203', '2307', '7016']);

const isFile = (file: string) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const readJSON = (file: string): Record<string, any> | undefined => {
  try {
    return fs.readJSONSync(file);
  } catch {
    return undefined;
  }
};

/**
 * Whether `module` / `moduleResolution` come only from a preset `base.json`
 * that uses `bundler`: the chain extends it and no other config sets them.
 */
const modulesFromPreset = (tsconfigPath: string, presets: string[]) => {
  let fromPreset = false;
  let fromOthers = false;
  const seen = new Set<string>();
  const visit = (file: string) => {
    const real = fs.realpathSync(file);
    if (seen.has(real)) {
      return;
    }
    seen.add(real);
    const raw = readTsConfigByFile(real) || {};
    const options = raw.compilerOptions || {};
    const isPreset =
      path.basename(real) === 'base.json' &&
      presets.includes(
        readJSON(path.join(path.dirname(real), 'package.json'))?.name,
      );
    if (isPreset) {
      fromPreset ||=
        String(options.moduleResolution).toLowerCase() === 'bundler';
    } else if ('module' in options || 'moduleResolution' in options) {
      fromOthers = true;
    }
    for (const spec of [raw.extends ?? []].flat()) {
      const parent =
        typeof spec === 'string' &&
        resolveTsConfigExtends(spec, path.dirname(real));
      if (parent) {
        visit(parent);
      }
    }
  };
  visit(tsconfigPath);
  return fromPreset && !fromOthers;
};

/** The `exports` entry for `./sub` (or `.`), with `*` patterns expanded. */
const findExport = (exports: any, sub: string) => {
  const key = sub ? `./${sub}` : '.';
  const isMap =
    exports && typeof exports === 'object' && !Array.isArray(exports);
  const map =
    isMap && Object.keys(exports).some(k => k.startsWith('.'))
      ? exports
      : { '.': exports };
  if (key in map) {
    return map[key] ?? undefined;
  }
  for (const [pattern, value] of Object.entries<any>(map)) {
    const [prefix, suffix = '', extra] = pattern.split('*');
    const match = key.slice(prefix.length, key.length - suffix.length);
    if (pattern.includes('*') && !extra && key === prefix + match + suffix) {
      const expanded = JSON.stringify(value).split('*').join(match);
      return JSON.parse(expanded) ?? undefined;
    }
  }
  return undefined;
};

/** Whether an `exports` entry leads TypeScript to declarations. */
const exportHasTypes = (pkgDir: string, entry: any): boolean => {
  if (typeof entry === 'string') {
    const file = path.join(pkgDir, entry);
    return (
      /\.d\.[cm]?ts$/.test(file) ||
      isFile(file.replace(/\.([cm]?)jsx?$/, '.d.$1ts'))
    );
  }
  if (Array.isArray(entry)) {
    return entry.some(item => exportHasTypes(pkgDir, item));
  }
  // Like TypeScript, take the first key that `bundler` matches; branches for
  // other conditions (e.g. `require`) are never read.
  for (const [key, value] of Object.entries<any>(entry ?? {})) {
    if (key === 'types' || key.startsWith('types@')) {
      return true;
    }
    if (key === 'import' || key === 'default') {
      return exportHasTypes(pkgDir, value);
    }
  }
  return false;
};

/** Whether `moduleResolution: node` (node10) finds declarations. */
const legacyHasTypes = (pkgDir: string, sub: string) => {
  const target = path.join(pkgDir, sub);
  const pkg = readJSON(path.join(target, 'package.json'));
  const types = pkg?.types ?? pkg?.typings;
  if (typeof types === 'string') {
    return isFile(path.join(target, types));
  }
  const candidates = [target, path.join(target, 'index')];
  if (typeof pkg?.main === 'string') {
    candidates.unshift(path.join(target, pkg.main));
  }
  return (
    candidates.some(
      file =>
        isFile(`${file.replace(/\.[cm]?jsx?$/, '')}.d.ts`) ||
        isFile(path.join(file, 'index.d.ts')),
    ) || Boolean(sub && isFile(`${target}.ts`))
  );
};

const explains = ({ message, file }: TypeErrorIssue, id: string) => {
  if (id === '1202' || id === '1203') {
    return true;
  }
  const specifier = /module '([^']+)'/.exec(message)?.[1];
  if (!specifier || !file || /^[./]/.test(specifier)) {
    return false;
  }
  const parts = specifier.split('/');
  const size = specifier.startsWith('@') ? 2 : 1;
  if (parts.length < size || parts[0] === '@') {
    return false;
  }
  const name = parts.slice(0, size).join('/');
  const sub = parts.slice(size).join('/');
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const pkgDir = path.join(dir, 'node_modules', name);
    const pkg = readJSON(path.join(pkgDir, 'package.json'));
    if (pkg) {
      if (pkg.exports === undefined || !legacyHasTypes(pkgDir, sub)) {
        return false;
      }
      const entry = findExport(pkg.exports, sub);
      return id === '2307'
        ? Boolean(sub) && entry === undefined
        : entry !== undefined && !exportHasTypes(pkgDir, entry);
    }
    if (path.dirname(dir) === dir) {
      return false;
    }
  }
};

/**
 * Explain type errors that are provably caused by the base preset switching
 * from `module: commonjs` + `moduleResolution: node` to `ESNext` + `bundler`:
 * TS7016 / TS2307 for packages whose `exports` hide declarations that the
 * old resolution found, and TS1202 / TS1203 (`import x = require()`,
 * `export =`). Returns one line to print, or undefined when no error is
 * proven to come from the change (including when the project sets `module`
 * or `moduleResolution` itself).
 */
export const explainUpgradeTypeErrors = ({
  issues,
  tsconfigPath,
  presets = ['@modern-js/tsconfig'],
  message = defaultMessage,
}: {
  issues: TypeErrorIssue[];
  tsconfigPath: string;
} & TsconfigUpgradeHint): string | undefined => {
  try {
    const candidates = issues
      .map(issue => ({ issue, id: String(issue.code).replace(/^TS/, '') }))
      .filter(({ id }) => CODES.has(id));
    if (!candidates.length || !modulesFromPreset(tsconfigPath, presets)) {
      return undefined;
    }
    const count = candidates.filter(({ issue, id }) =>
      explains(issue, id),
    ).length;
    return count ? message(count) : undefined;
  } catch {
    // A hint must never break the type check it comments on.
    return undefined;
  }
};
