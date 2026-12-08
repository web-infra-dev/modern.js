import os from 'os';
import path from 'path';
import { explainUpgradeTypeErrors, fs } from '../src';

const BASE = {
  compilerOptions: { module: 'ESNext', moduleResolution: 'bundler' },
};

let root: string;
const write = (file: string, content: unknown = '') =>
  fs.outputFileSync(
    path.join(root, file),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
const pkg = (name: string, json: object, files: string[] = []) => {
  write(`node_modules/${name}/package.json`, { name, ...json });
  for (const file of files) {
    write(`node_modules/${name}/${file}`);
  }
};
const tsconfig = (json: object) => write('tsconfig.json', json);
const explain = (
  issues: { code: string; message: string }[],
  options: { presets?: string[]; message?: (count: number) => string } = {},
) =>
  explainUpgradeTypeErrors({
    ...options,
    tsconfigPath: path.join(root, 'tsconfig.json'),
    issues: issues.map(issue => ({
      ...issue,
      file: path.join(root, 'src/index.ts'),
    })),
  });
const noTypes = (specifier: string) => ({
  code: 'TS7016',
  message: `Could not find a declaration file for module '${specifier}'. '/x.js' implicitly has an 'any' type.`,
});
const notFound = (specifier: string) => ({
  code: 'TS2307',
  message: `Cannot find module '${specifier}' or its corresponding type declarations.`,
});
const importAssignment = {
  code: 'TS1202',
  message:
    'Import assignment cannot be used when targeting ECMAScript modules.',
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-upgrade-hint-'));
  pkg('@modern-js/tsconfig', {}, ['legacy.json']);
  write('node_modules/@modern-js/tsconfig/base.json', BASE);
  write('node_modules/@modern-js/tsconfig/react.json', {
    extends: './base.json',
  });
  tsconfig({ extends: '@modern-js/tsconfig/base', compilerOptions: {} });

  // `exports` without types; node10 finds them through `types` / `main`.
  pkg(
    'hidden-types',
    { exports: './dist/index.js', types: './types/index.d.ts' },
    ['dist/index.js', 'types/index.d.ts'],
  );
  pkg('@scope/hidden-main', { exports: { '.': './lib/main.js' } }, [
    'lib/main.js',
  ]);
  write('node_modules/@scope/hidden-main/index.d.ts');
  pkg('typed-exports', {
    exports: { '.': { types: './index.d.ts', default: './index.js' } },
    types: './index.d.ts',
  });
  pkg('sibling-types', { exports: './dist/index.mjs', types: './i.d.ts' }, [
    'dist/index.mjs',
    'dist/index.d.mts',
    'i.d.ts',
  ]);
  pkg('no-exports', { types: './index.d.ts' }, ['index.d.ts']);
  // Only the `require` branch has a sibling .d.ts; `bundler` reads `import`.
  pkg(
    'split-conditions',
    {
      exports: { '.': { import: './esm/index.js', require: './index.js' } },
      types: './index.d.ts',
    },
    ['esm/index.js', 'index.js', 'index.d.ts'],
  );
  pkg(
    'split-typed',
    {
      exports: { '.': { import: './esm/index.js', require: './index.js' } },
      types: './index.d.ts',
    },
    ['esm/index.js', 'esm/index.d.ts', 'index.js', 'index.d.ts'],
  );
  pkg('untyped', { exports: './index.js' }, ['index.js']);
  // Deep imports.
  pkg('deep', { exports: { '.': './index.js' } }, [
    'index.js',
    'lib/util.js',
    'lib/util.d.ts',
    'dir/index.d.ts',
    'src/file.ts',
  ]);
  pkg('deep-star', { exports: { './*': './lib/*.js' } }, ['lib/util.d.ts']);
  pkg('deep-untyped', { exports: { '.': './index.js' } }, ['lib/util.js']);
});

afterEach(() => {
  fs.removeSync(root);
});

const MESSAGE =
  '1 type error(s) are caused by the @modern-js/tsconfig base change in 3.14, see https://modernjs.dev/en/guides/basic-features/typescript#upgrade';

describe('explainUpgradeTypeErrors', () => {
  test('TS7016 for exports that hide types node10 resolution finds', () => {
    expect(explain([noTypes('hidden-types')])).toBe(MESSAGE);
    expect(explain([noTypes('@scope/hidden-main')])).toBe(MESSAGE);
    expect(explain([noTypes('split-conditions')])).toBe(MESSAGE);
  });

  test('TS7016 with other causes', () => {
    expect(explain([noTypes('split-typed')])).toBeUndefined();
    expect(explain([noTypes('typed-exports')])).toBeUndefined();
    expect(explain([noTypes('sibling-types')])).toBeUndefined();
    expect(explain([noTypes('no-exports')])).toBeUndefined();
    expect(explain([noTypes('untyped')])).toBeUndefined();
    expect(explain([noTypes('missing')])).toBeUndefined();
    // `./lib/util` is not exported at all: not a missing-types case.
    expect(explain([noTypes('deep/lib/util')])).toBeUndefined();
  });

  test('TS2307 for typed subpaths that exports does not list', () => {
    expect(explain([notFound('deep/lib/util')])).toBe(MESSAGE);
    expect(explain([notFound('deep/lib/util.js')])).toBe(MESSAGE);
    expect(explain([notFound('deep/dir')])).toBe(MESSAGE);
    expect(explain([notFound('deep/src/file')])).toBe(MESSAGE);
  });

  test('TS2307 with other causes', () => {
    expect(explain([notFound('deep-star/util')])).toBeUndefined();
    expect(explain([notFound('deep-untyped/lib/util')])).toBeUndefined();
    expect(explain([notFound('deep/lib/missing')])).toBeUndefined();
    expect(explain([notFound('deep')])).toBeUndefined();
    expect(explain([notFound('no-exports/lib/x')])).toBeUndefined();
    expect(explain([notFound('./local')])).toBeUndefined();
    expect(explain([notFound('@/alias/x')])).toBeUndefined();
  });

  test('TS1202 / TS1203 and the count', () => {
    expect(
      explain([
        importAssignment,
        { code: '1203', message: 'Export assignment cannot be used ...' },
        notFound('deep/lib/util'),
        notFound('deep/lib/missing'),
        { code: 'TS2322', message: "Type 'string' is not assignable." },
      ]),
    ).toMatch(/^3 type error\(s\)/);
    expect(explain([{ code: 'TS2322', message: 'other' }])).toBeUndefined();
  });

  test('follows local extends and other preset entries', () => {
    write('tsconfig.base.json', { extends: '@modern-js/tsconfig/react' });
    tsconfig({ extends: './tsconfig.base.json' });
    expect(explain([importAssignment])).toBe(MESSAGE);
  });

  test('no hint when the project sets module or moduleResolution', () => {
    tsconfig({
      extends: '@modern-js/tsconfig/base',
      compilerOptions: { moduleResolution: 'bundler' },
    });
    expect(explain([importAssignment])).toBeUndefined();

    write('tsconfig.base.json', {
      extends: '@modern-js/tsconfig/base',
      compilerOptions: { module: 'ESNext' },
    });
    tsconfig({ extends: './tsconfig.base.json' });
    expect(explain([notFound('deep/lib/util')])).toBeUndefined();
  });

  test('no hint without the bundler-mode base preset', () => {
    tsconfig({ compilerOptions: { strict: true } });
    expect(explain([importAssignment])).toBeUndefined();

    // The legacy preset, or a pre-3.14 base.json in commonjs mode.
    tsconfig({ extends: '@modern-js/tsconfig/legacy' });
    expect(explain([importAssignment])).toBeUndefined();
    write('node_modules/@modern-js/tsconfig/base.json', {
      compilerOptions: { module: 'commonjs', moduleResolution: 'node' },
    });
    tsconfig({ extends: '@modern-js/tsconfig/base' });
    expect(explain([importAssignment])).toBeUndefined();
  });

  test('upper frameworks set the preset and the message', () => {
    pkg('@edenx/tsconfig', {});
    write('node_modules/@edenx/tsconfig/base.json', BASE);
    tsconfig({ extends: '@edenx/tsconfig/base' });
    const options = {
      presets: ['@edenx/tsconfig'],
      message: (count: number) => `${count} 个类型错误`,
    };
    expect(explain([importAssignment], options)).toBe('1 个类型错误');
    expect(explain([importAssignment])).toBeUndefined();
  });
});
