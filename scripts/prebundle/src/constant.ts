import { dirname, join } from 'path';
import glob from 'fast-glob';
import {
  copyFileSync,
  outputFileSync,
  readFileSync,
  readJsonSync,
  writeJsonSync,
} from 'fs-extra';
import { replaceFileContent } from './helper';
import type { TaskConfig } from './types';

export const ROOT_DIR = join(__dirname, '..', '..', '..');
export const PACKAGES_DIR = join(ROOT_DIR, 'packages');
export const DIST_DIR = 'compiled';

export const DEFAULT_EXTERNALS = {
  // External caniuse-lite data, so users can update it manually.
  'caniuse-lite': 'caniuse-lite',
  '/^caniuse-lite(/.*)/': 'caniuse-lite$1',
  // External webpack, it's hard to bundle.
  webpack: 'webpack',
  '/^webpack(/.*)/': 'webpack$1',
  // External lodash because lots of packages will depend on it.
  lodash: '@modern-js/utils/lodash',
  '/^lodash(/.*)/': 'lodash$1',
  // ncc bundled wrong package.json, using external to avoid this problem
  './package.json': './package.json',
  '../package.json': './package.json',
  '../../package.json': './package.json',
  postcss: 'postcss',
  '@babel/core': '@babel/core',
  '@babel/types': '@babel/types',
  '@babel/parser': '@babel/parser',
  '@babel/runtime': '@babel/runtime',
  '/^@babel/runtime(/.*)/': '@babel/runtime$1',
};

export const TASKS: TaskConfig[] = [
  {
    packageDir: 'toolkit/utils',
    packageName: '@modern-js/utils',
    dependencies: [
      // zero dependency
      'address',
      'filesize',
      'minimist',
      'commander',
      'import-lazy',
      'dotenv',
      'dotenv-expand',
      'url-join',
      'slash',
      'nanoid',
      {
        name: 'upath',
        afterBundle(task) {
          replaceFileContent(
            join(task.distPath, 'upath.d.ts'),
            content =>
              `${content.replace(
                'declare module "upath"',
                'declare namespace upath',
              )}\nexport = upath;`,
          );
        },
      },
      // a few dependencies
      'debug',
      'semver',
      'js-yaml',
      'mime-types',
      'strip-ansi',
      'gzip-size',
      'pkg-up',
      {
        name: 'json5',
        externals: {
          minimist: '../minimist',
        },
      },
      // some dependencies
      {
        name: 'glob',
        emitDts: false,
        beforeBundle(task) {
          // Bundle the same matcher as glob/raw for legacy Glob.minimatch.
          const adapter = join(__dirname, '../wrappers/glob.cjs');
          const matcher = dirname(
            require.resolve('minimatch/package.json', {
              paths: [task.depPath],
            }),
          );
          // ncc replaces this entry with the self-contained CommonJS bundle.
          task.depEntry = join(task.distPath, 'index.js');
          outputFileSync(
            task.depEntry,
            `module.exports = require(${JSON.stringify(adapter)})(require(${JSON.stringify(matcher)}).Minimatch);`,
          );
          task.depEsmEntry = undefined;
        },
        afterBundle(task) {
          // Keep the public callback declarations and their matching minimatch types.
          const types = require.resolve('@types/glob/index.d.ts');
          const matcherTypes = require.resolve('@types/minimatch/index.d.ts', {
            paths: [dirname(types)],
          });
          outputFileSync(
            join(task.distPath, 'index.d.ts'),
            readFileSync(types, 'utf8')
              .replace('require("minimatch")', 'require("./minimatch")')
              .replace(/require\("([^"]+)"\)/g, "require('$1')"),
          );
          outputFileSync(
            join(task.distPath, 'minimatch/index.d.ts'),
            readFileSync(matcherTypes),
          );
          copyFileSync(
            join(task.depPath, 'LICENSE.md'),
            join(task.distPath, 'license'),
          );
          const manifest = join(task.distPath, 'package.json');
          writeJsonSync(manifest, {
            ...readJsonSync(manifest),
            types: 'index.d.ts',
          });
        },
      },
      'chalk',
      {
        name: 'signale',
        externals: {
          chalk: '../chalk',
        },
        packageJsonField: ['options'],
      },
      'execa',
      'fs-extra',
      'browserslist',
      'chokidar',
      'fast-glob',
      {
        name: 'globby',
        externals: {
          'fast-glob': '../fast-glob',
        },
      },
      {
        name: 'ora',
        externals: {
          chalk: '../chalk',
          'strip-ansi': '../strip-ansi',
        },
      },
      {
        name: 'inquirer',
        externals: {
          ora: '../ora',
          chalk: '../chalk',
          'strip-ansi': '../strip-ansi',
        },
      },
      {
        name: 'tsconfig-paths',
        externals: {
          json5: '../json5',
          minimist: '../minimist',
        },
        afterBundle(task) {
          const dtsFiles = glob.sync(join(task.depPath, 'lib', '*.d.ts'), {
            ignore: ['**/__tests__/**'],
          });
          dtsFiles.forEach(file => {
            copyFileSync(file, file.replace(task.depPath, task.distPath));
          });
        },
      },
    ],
  },
];
