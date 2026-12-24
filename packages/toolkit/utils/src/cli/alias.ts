import fs from 'fs';
import path from 'path';
import { applyOptionsChain } from './applyOptionsChain';
import { readTsConfigWithExtends } from './get';

export type Alias = Record<string, string | string[]>;

export type AliasOption = Alias | ((aliases: Alias) => Alias | void);

interface NormalizedConfig {
  source: {
    alias?: AliasOption | Array<AliasOption>;
  };
}

interface IAliasConfig {
  absoluteBaseUrl: string;
  paths?: Record<string, string | string[]>;
  isTsPath?: boolean;
  isTsProject?: boolean;
}

export const mergeAlias = (alias: NormalizedConfig['source']['alias']): Alias =>
  applyOptionsChain({}, alias);

// `paths` inherited from a tsconfig outside the app (such as a monorepo base
// config mapping `@scope/*` to `packages/*/src`) serve the editor and the
// type check; their targets outside the app are left to Node's own
// resolution, as before `paths` were read through `extends`, and the server
// code loads the built packages from node_modules. `paths` declared by any
// tsconfig inside the app are kept as they are.
const pathsInsideApp = (
  paths: Record<string, string[]> | undefined,
  baseUrl: string,
  appDirectory: string,
) => {
  const result: Record<string, string[]> = {};
  for (const [key, targets] of Object.entries(paths ?? {})) {
    if (!Array.isArray(targets)) {
      continue;
    }
    const inside = targets.filter(
      target =>
        !path
          .relative(appDirectory, path.resolve(baseUrl, target.split('*')[0]))
          .startsWith('..'),
    );
    if (inside.length) {
      result[key] = inside;
    }
  }
  return result;
};

// Relative `source.alias` values are resolved against the app directory
// (joined with the tsconfig's own `baseUrl`), as before `baseUrl` was read
// through `extends`: a `baseUrl` inherited from a monorepo root config must
// not move them.
const aliasBaseDir = (raw: Record<string, any>, appDirectory: string) => {
  const ownBaseUrl = raw.compilerOptions?.baseUrl;
  return typeof ownBaseUrl === 'string'
    ? path.join(appDirectory, ownBaseUrl)
    : appDirectory;
};

const rebaseRelativeAlias = (alias: Alias, from: string, to: string) => {
  if (path.resolve(from) === path.resolve(to)) {
    return alias;
  }
  const rebase = (value: unknown) =>
    typeof value === 'string' && /^\.\.?(\/|\\|$)/.test(value)
      ? `./${path.relative(to, path.resolve(from, value)).split(path.sep).join('/')}`
      : value;
  return Object.fromEntries(
    Object.entries(alias).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(rebase) : rebase(value),
    ]),
  ) as Alias;
};

export const getAliasConfig = (
  aliasOption: NormalizedConfig['source']['alias'],
  option: { appDirectory: string; tsconfigPath: string },
): IAliasConfig => {
  const isTsProject = fs.existsSync(option.tsconfigPath);
  const alias = mergeAlias(aliasOption);

  if (!isTsProject) {
    return {
      absoluteBaseUrl: option.appDirectory,
      paths: alias,
      isTsPath: false,
      isTsProject,
    };
  }

  // `paths` / `baseUrl` may live in a parent config (for example a
  // `tsconfig.server.json` that only extends `tsconfig.json`), so the whole
  // `extends` chain has to be read, not just the given file.
  const tsconfig = readTsConfigWithExtends(option.tsconfigPath);
  const absoluteBaseUrl =
    tsconfig.baseUrl ?? tsconfig.pathsBaseDir ?? option.appDirectory;

  return {
    absoluteBaseUrl,
    paths: {
      ...rebaseRelativeAlias(
        alias,
        aliasBaseDir(tsconfig.raw, option.appDirectory),
        absoluteBaseUrl,
      ),
      ...(tsconfig.pathsDir === undefined ||
      !path.relative(option.appDirectory, tsconfig.pathsDir).startsWith('..')
        ? tsconfig.compilerOptions.paths
        : pathsInsideApp(
            tsconfig.compilerOptions.paths,
            absoluteBaseUrl,
            option.appDirectory,
          )),
    },
    isTsPath: true,
    isTsProject,
  };
};

// filter invalid ts paths that are not array
export const getUserAlias = (alias: Record<string, string | string[]> = {}) =>
  Object.keys(alias).reduce(
    (o, k) => {
      if (Array.isArray(alias[k])) {
        o[k] = alias[k];
      }
      return o;
    },
    {} as Record<string, string | string[]>,
  );
