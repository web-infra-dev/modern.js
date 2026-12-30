import { dirname, join, relative, sep } from 'path';
import glob from 'fast-glob';
import { copyFileSync, copySync } from 'fs-extra';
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
      { name: 'address' },
      'filesize',
      'minimist',
      {
        name: 'commander',
        emitFiles: [
          {
            path: 'index.mjs',
            content:
              "import commander from './index.js';\n" +
              'export const { Command, program } = commander;\n',
          },
        ],
      },
      'import-lazy',
      'dotenv',
      'dotenv-expand',
      'url-join',
      'slash',
      { name: 'nanoid' },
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
      'glob',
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
      { name: 'browserslist' },
      { name: 'chokidar' },
      {
        name: 'fast-glob',
        afterBundle(task) {
          // dts-packer assumes nested dependencies have a root index.d.ts.
          for (const file of glob.sync('**/*.d.ts', { cwd: task.distPath })) {
            const root = relative(dirname(file), '.').split(sep).join('/');
            replaceFileContent(join(task.distPath, file), content =>
              content.replace(
                /(?:\.\.\/)+(@nodelib\/[\w.]+)'/g,
                `${root}/$1/out'`,
              ),
            );
          }
        },
      },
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
        emitDts: false,
        afterBundle(task) {
          // Preserve side-effect imports and the public RxJS Observable type.
          const typesRoot = dirname(
            require.resolve('@types/inquirer/package.json'),
          );
          copySync(join(typesRoot, 'lib'), join(task.distPath, 'lib'));
          const entry = join(task.distPath, 'index.d.ts');
          copyFileSync(join(typesRoot, 'index.d.ts'), entry);
          replaceFileContent(entry, content =>
            content.replace('from "through"', 'from "./through"'),
          );
          copySync(
            require.resolve('@types/through/index.d.ts', {
              paths: [typesRoot],
            }),
            join(task.distPath, 'through/index.d.ts'),
          );
        },
        externals: {
          rxjs: 'rxjs',
          '/^rxjs(/.*)/': 'rxjs$1',
          ora: '../ora',
          chalk: '../chalk',
          'strip-ansi': '../strip-ansi',
        },
      },
      {
        name: 'tsconfig-paths',
        emitFiles: [
          {
            path: 'index.mjs',
            content:
              "import tsConfigPaths from './index.js';\n" +
              'export const { register, createMatchPath, matchFromAbsolutePaths, createMatchPathAsync, matchFromAbsolutePathsAsync } = tsConfigPaths;\n',
          },
        ],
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
