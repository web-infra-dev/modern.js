import path from 'path';
import { fs } from '../compiled';
import { SERVER_TSCONFIG_FILENAME, TS_CONFIG_FILENAME } from './constants';
import {
  readTsConfigByFile,
  readTsConfigWithExtends,
  resolveTsConfigExtends,
} from './get';
import { logger } from './logger';

export type ServerTsconfigSource = 'explicit' | 'convention' | 'fallback';

export type ServerCompilerOverrides = {
  module: 'CommonJS';
};

export interface ServerTsconfigInfo {
  /** Absolute path of the tsconfig used for server-side TypeScript. */
  path: string;
  /**
   * Where the path came from:
   * - `explicit`: `server.tsconfigPath` was configured
   * - `convention`: `<appDir>/tsconfig.server.json` exists
   * - `fallback`: `<appDir>/tsconfig.json`
   */
  source: ServerTsconfigSource;
  /**
   * Compiler options the framework has to force on top of the file. Only set
   * when the effective `module` is an ESM value that comes from the
   * framework's tsconfig preset while the project is CommonJS
   * (`package.json#type` is not `module`). The server compile picks the
   * `moduleResolution` that goes with it for the project's TypeScript
   * version.
   */
  compilerOverrides?: ServerCompilerOverrides;
}

export interface ResolveServerTsconfigOptions {
  /** `package.json#type` of the project; read from disk when omitted. */
  moduleType?: 'module' | 'commonjs';
  /**
   * Meta name of the framework (`modern-js` by default): its tsconfig preset
   * `@<metaName>/tsconfig` is recognized next to `@modern-js/tsconfig`.
   */
  metaName?: string;
}

const ESM_MODULE_KINDS = new Set([
  'es2015',
  'es6',
  'es2020',
  'es2022',
  'esnext',
  'preserve',
]);

const COMMONJS_OVERRIDES: ServerCompilerOverrides = {
  module: 'CommonJS',
};

/**
 * Whether a tsconfig `module` value emits ES modules. `commonjs`, `node16`,
 * `nodenext` and friends decide the format per file (or emit CommonJS) and
 * are left alone.
 */
export const isEsmModuleKind = (value: unknown): boolean =>
  typeof value === 'string' && ESM_MODULE_KINDS.has(value.toLowerCase());

/** Whether a tsconfig file belongs to the framework's tsconfig preset. */
const isFrameworkPreset = (file: string, metaName = 'modern-js') => {
  const presets = ['@modern-js/tsconfig', `@${metaName}/tsconfig`];
  let dir = path.dirname(file);
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        return presets.includes(fs.readJSONSync(pkgPath).name);
      } catch {
        return false;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
};

const readModuleType = (appDirectory: string): 'module' | 'commonjs' => {
  try {
    const pkg = fs.readJSONSync(path.resolve(appDirectory, 'package.json'));
    return pkg?.type === 'module' ? 'module' : 'commonjs';
  } catch {
    return 'commonjs';
  }
};

const NODE_MODULE_KINDS = new Set(['node16', 'nodenext']);

/**
 * A `tsconfig.server.json` found by convention is only used when it has the
 * documented shape: it extends the project's `tsconfig.json` and resolves to
 * `module: NodeNext` / `Node16`. Projects can keep a file with that name for
 * other tools without the framework picking it up.
 */
const isConventionServerTsconfig = (
  appDirectory: string,
  conventionPath: string,
): boolean => {
  try {
    const mainConfig = fs.realpathSync(
      path.resolve(appDirectory, TS_CONFIG_FILENAME),
    );
    const seen = new Set<string>();
    let extendsMain = false;
    const visit = (file: string) => {
      const real = fs.realpathSync(file);
      if (seen.has(real) || extendsMain) {
        return;
      }
      seen.add(real);
      if (real === mainConfig) {
        extendsMain = true;
        return;
      }
      for (const spec of [readTsConfigByFile(real)?.extends ?? []].flat()) {
        const parent =
          typeof spec === 'string' &&
          resolveTsConfigExtends(spec, path.dirname(real));
        if (parent) {
          visit(parent);
        }
      }
    };
    visit(conventionPath);
    const { module } = readTsConfigWithExtends(conventionPath).compilerOptions;
    return (
      extendsMain &&
      typeof module === 'string' &&
      NODE_MODULE_KINDS.has(module.toLowerCase())
    );
  } catch {
    return false;
  }
};

const warnedConventionPaths = new Set<string>();

const warnIgnoredConvention = (conventionPath: string) => {
  if (warnedConventionPaths.has(conventionPath)) {
    return;
  }
  warnedConventionPaths.add(conventionPath);
  logger.warn(
    `${SERVER_TSCONFIG_FILENAME} is ignored because it does not extend ./${TS_CONFIG_FILENAME} with module NodeNext; server-side code uses ${TS_CONFIG_FILENAME}. Set server.tsconfigPath to use it anyway.`,
  );
};

const resolveServerTsconfigPath = (
  appDirectory: string,
  configuredPath?: string,
): { path: string; source: ServerTsconfigSource } => {
  if (configuredPath) {
    return {
      path: path.isAbsolute(configuredPath)
        ? configuredPath
        : path.resolve(appDirectory, configuredPath),
      source: 'explicit',
    };
  }

  const conventionPath = path.resolve(appDirectory, SERVER_TSCONFIG_FILENAME);
  if (fs.existsSync(conventionPath)) {
    if (isConventionServerTsconfig(appDirectory, conventionPath)) {
      return { path: conventionPath, source: 'convention' };
    }
    warnIgnoredConvention(conventionPath);
  }

  return {
    path: path.resolve(appDirectory, TS_CONFIG_FILENAME),
    source: 'fallback',
  };
};

const loggedConventionPaths = new Set<string>();

// The convention file is picked up without any config, so say once which file
// the server compile actually uses.
const logConventionTsconfig = (tsconfigPath: string) => {
  if (loggedConventionPaths.has(tsconfigPath)) {
    return;
  }
  loggedConventionPaths.add(tsconfigPath);
  logger.info(
    `Server-side code (api/, server/, shared/) uses ${path.basename(tsconfigPath)}`,
  );
};

/**
 * Resolve the tsconfig used for all server-side TypeScript stages (BFF /
 * custom server compile, the dev-time require hooks).
 *
 * Precedence: explicit `server.tsconfigPath` → `<appDir>/tsconfig.server.json`
 * (only when it extends `tsconfig.json` with `module: NodeNext` / `Node16`)
 * → `<appDir>/tsconfig.json`.
 *
 * The framework's tsconfig preset used to set `module: commonjs` and now
 * sets the bundler-mode `ESNext`. When the effective `module` of a CommonJS
 * project comes from that preset, whichever file is used, the server code is
 * compiled with `module: CommonJS` as before: `import()` becomes `require()`
 * and extensionless specifiers keep working. A `module` the project sets
 * itself is used as is, and `type: module` projects are never rewritten.
 */
export const resolveServerTsconfigInfo = (
  appDirectory: string,
  configuredPath?: string,
  options: ResolveServerTsconfigOptions = {},
): ServerTsconfigInfo => {
  const resolved = resolveServerTsconfigPath(appDirectory, configuredPath);
  if (resolved.source === 'convention') {
    logConventionTsconfig(resolved.path);
  }
  if (!fs.existsSync(resolved.path)) {
    return resolved;
  }

  const moduleType = options.moduleType ?? readModuleType(appDirectory);
  if (moduleType === 'module') {
    return resolved;
  }

  let module: unknown;
  let declaringFile: string | undefined;
  try {
    const { files, compilerOptions } = readTsConfigWithExtends(resolved.path);
    module = compilerOptions.module;
    // `files` lists parents first, so the last one setting `module` wins.
    declaringFile = [...files]
      .reverse()
      .find(file => readTsConfigByFile(file)?.compilerOptions?.module);
  } catch {
    return resolved;
  }

  if (
    !isEsmModuleKind(module) ||
    !declaringFile ||
    !isFrameworkPreset(declaringFile, options.metaName)
  ) {
    return resolved;
  }

  return { ...resolved, compilerOverrides: { ...COMMONJS_OVERRIDES } };
};

/**
 * Path-only variant of {@link resolveServerTsconfigInfo}.
 */
export const resolveServerTsconfig = (
  appDirectory: string,
  configuredPath?: string,
): string => resolveServerTsconfigPath(appDirectory, configuredPath).path;
