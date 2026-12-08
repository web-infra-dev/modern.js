import * as path from 'path';
import type { SourceNormalizedConfig } from '@modern-js/server-core';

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
  /** @internal Stage TypeScript output until the bundler succeeds. */
  parallelBuild?: {
    stagingDirectory: string;
    bundleSucceeded: Promise<boolean>;
  };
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
    const { parallelBuild } = compileOptions;
    if (parallelBuild && !(await parallelBuild.bundleSucceeded)) {
      return;
    }
    const { compileBySwc } = await import('../compilers/swc');
    await compileBySwc(appDirectory, modernConfig, compileOptions);
  }
};
