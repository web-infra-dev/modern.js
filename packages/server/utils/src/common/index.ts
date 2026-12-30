import * as path from 'path';
import type { SourceNormalizedConfig } from '@modern-js/server-core';
import type { TsconfigUpgradeHint } from '@modern-js/utils';

export interface Pattern {
  from: string;
  to: string;
  tsconfigPath?: string;
}

export interface IConfig {
  alias?: SourceNormalizedConfig['alias'];
  server?: {
    compiler?: 'typescript';
  };
}

export type CompilerOverrides = {
  /** tsconfig `module` value, e.g. `NodeNext`. */
  module?: string;
  /** tsconfig `moduleResolution` value, e.g. `NodeNext`. */
  moduleResolution?: string;
  /** Force `allowJs`, e.g. when a required entry is a `.js` file. */
  allowJs?: boolean;
};

export interface CompileOptions {
  sourceDirs: string[];
  distDir: string;
  tsconfigPath?: string;
  moduleType?: 'module' | 'commonjs';
  /**
   * Compiler options forced on top of `tsconfigPath`. Set by the framework
   * when it falls back to a bundler-mode `tsconfig.json` in a CommonJS
   * project (see `resolveServerTsconfigInfo` in `@modern-js/utils`).
   */
  compilerOverrides?: CompilerOverrides;
  throwErrorInsteadOfExit?: boolean;
  /** Rewords the tsconfig base change hint (set by upper frameworks). */
  tsconfigUpgradeHint?: TsconfigUpgradeHint;
  /**
   * Absolute paths of files that must be emitted, such as
   * `server/<meta>.server.ts` and `server/cache.ts`. They are added to the
   * compile program even when the tsconfig `include`/`files` leaves them out,
   * and the compile fails if their JavaScript output is missing.
   */
  entries?: string[];
}

export type CompileFunc = (
  appDirectory: string,
  modernConfig: IConfig,
  compileOptions: CompileOptions,
) => Promise<void>;

export const FILE_EXTENSIONS = ['.js', '.ts', '.mjs', '.ejs'];

const validateAbsolutePath = (filename: string, message: string) => {
  if (!path.isAbsolute(filename)) {
    throw new Error(message);
  }
};

const validateAbsolutePaths = (
  filenames: string[],
  messageFunc: (filename: string) => string,
) => {
  filenames.forEach(filename =>
    validateAbsolutePath(filename, messageFunc(filename)),
  );
};

export const compile: CompileFunc = async (
  appDirectory,
  modernConfig,
  compileOptions,
) => {
  const { sourceDirs, distDir } = compileOptions;
  validateAbsolutePaths(
    sourceDirs,
    dir => `source dir ${dir} is not an absolute path.`,
  );
  validateAbsolutePath(distDir, `dist dir ${distDir} is not an absolute path.`);

  // The project's tsc compiles the server code; swc only stands in, without
  // a type check, when the project has no typescript installed.
  const { findProjectTypeScript } = await import('../compilers/swc/typecheck');
  if (findProjectTypeScript(appDirectory, compileOptions.tsconfigPath)) {
    const { compileByTsc } = await import('../compilers/tsc');
    await compileByTsc(appDirectory, modernConfig, compileOptions);
  } else {
    const { compileBySwc } = await import('../compilers/swc');
    await compileBySwc(appDirectory, modernConfig, compileOptions);
  }
};
