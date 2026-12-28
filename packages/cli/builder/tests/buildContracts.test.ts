import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@rstest/core';
import { type BuilderConfig, createBuilder } from '../src';

const roots: string[] = [];
let originalNodeEnv: string | undefined;

beforeEach(() => {
  originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
});

afterEach(async () => {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
  await Promise.all(
    roots.splice(0).map(root => rm(root, { recursive: true, force: true })),
  );
});

async function buildArtifacts(
  config: BuilderConfig = {},
  source = 'console.log("builder-contract");',
) {
  const root = await mkdtemp(join(tmpdir(), 'modern-builder-contract-'));
  roots.push(root);
  const entry = join(root, 'index.js');
  await writeFile(entry, source);
  const builder = await createBuilder({
    bundlerType: 'rspack',
    cwd: root,
    config: {
      ...config,
      source: { entry: { main: entry }, ...config.source },
      output: {
        distPath: { root: 'dist', html: '' },
        filenameHash: false,
        minify: false,
        polyfill: 'off',
        disableTsChecker: true,
        sourceMap: false,
        overrideBrowserslist: ['chrome 80'],
        ...config.output,
      },
      performance: { buildCache: false, printFileSize: false },
    },
  });
  await builder.build();
  const dist = join(root, 'dist');
  const paths = await readdir(dist, { recursive: true, withFileTypes: true });
  return Object.fromEntries(
    await Promise.all(
      paths
        .filter(path => path.isFile())
        .map(async path => {
          const file = join(path.parentPath, path.name);
          const name = file.slice(dist.length + 1).replace(/\\/g, '/');
          return [name, await readFile(file, 'utf8')];
        }),
    ),
  ) as Record<string, string>;
}

const scripts = (files: Record<string, string>) =>
  Object.entries(files).filter(([name]) => name.endsWith('.js'));

const inlineScripts = (html: string) =>
  [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(match => match[1])
    .join('\n');

describe('public builder build artifacts', () => {
  test('checkSyntax accepts ES2020 and rejects ES5 for the same optional chaining output', async () => {
    const source = 'console.log(globalThis.contract?.value);';
    // Keep optional chaining in the input while emitting an ES5 bundler wrapper,
    // so the incompatible diagnostic is about the input, not runtime syntax.
    const config: BuilderConfig = {
      source: { exclude: [/index\.js$/] },
      splitChunks: false,
      tools: { rspack: { target: ['web', 'es5'] } },
    };
    const files = await buildArtifacts(
      { ...config, security: { checkSyntax: { ecmaVersion: 2020 } } },
      source,
    );
    // Prove the compiler did not lower away the syntax being checked.
    expect(
      scripts(files)
        .map(([, code]) => code)
        .join('\n'),
    ).toContain('?.');
    await expect(
      buildArtifacts(
        { ...config, security: { checkSyntax: { ecmaVersion: 5 } } },
        source,
      ),
    ).rejects.toThrow(/incompatible syntax/);
  });

  test('enableAssetManifest lists emitted files but excludes maps from entrypoints', async () => {
    const files = await buildArtifacts({
      output: {
        enableAssetManifest: true,
        sourceMap: { js: 'source-map' },
      },
      splitChunks: false,
    });
    const manifest = JSON.parse(files['asset-manifest.json']);
    expect(files['main/index.html']).toBeDefined();
    expect(files['static/js/main.js']).toBeDefined();
    expect(files['static/js/main.js.map']).toBeDefined();
    expect(manifest.files).toEqual({
      'main.js': '/static/js/main.js',
      'main.js.map': '/static/js/main.js.map',
      'main/index.html': '/main/index.html',
    });
    expect(manifest.entrypoints).toEqual(['static/js/main.js']);
    expect(
      manifest.entrypoints.some((file: string) => file.endsWith('.map')),
    ).toBe(false);
  });

  test.each([
    { label: 'inline by default', options: {}, inline: true },
    {
      label: 'external when requested',
      options: { inlineScript: false },
      inline: false,
    },
  ])('assetsRetry is $label', async ({ options, inline }) => {
    const files = await buildArtifacts({ output: { assetsRetry: options } });
    const html = files['main/index.html'];
    const retry = scripts(files).filter(([name]) =>
      name.includes('assets-retry'),
    );
    if (inline) {
      expect(inlineScripts(html)).toContain('onRetry');
      expect(retry).toHaveLength(0);
    } else {
      expect(retry).toHaveLength(1);
      const [name, code] = retry[0];
      expect(code).toContain('onRetry');
      expect(html).toContain(`src="/${name}"`);
      expect(inlineScripts(html)).not.toContain('onRetry');
    }
  });

  test.each([
    { label: 'inline by default', output: {}, inline: true },
    {
      label: 'external when disabled',
      output: { disableInlineRuntimeChunk: true },
      inline: false,
    },
  ])('builder runtime is $label', async ({ output, inline }) => {
    const files = await buildArtifacts({ output });
    const html = files['main/index.html'];
    const runtime = scripts(files).filter(([name]) =>
      name.includes('builder-runtime'),
    );
    if (inline) {
      expect(runtime).toHaveLength(0);
      expect(inlineScripts(html)).toContain('__webpack_require__');
      expect(html).not.toMatch(/src="[^"]*builder-runtime/);
    } else {
      expect(runtime).toHaveLength(1);
      const [name, code] = runtime[0];
      expect(code).toContain('__webpack_require__');
      expect(html).toContain(`src="/${name}"`);
      expect(inlineScripts(html)).not.toContain('__webpack_require__');
    }
  });

  test('globalVars replaces configured values in emitted JavaScript', async () => {
    const files = await buildArtifacts(
      {
        source: {
          globalVars: { CONTRACT_TEXT: 'replaced-value', CONTRACT_COUNT: 42 },
        },
      },
      'console.log(CONTRACT_TEXT, CONTRACT_COUNT);',
    );
    const code = scripts(files)
      .map(([, source]) => source)
      .join('\n');
    expect(code).toMatch(/console\.log\("replaced-value",\s*42\)/);
    expect(code).not.toContain('CONTRACT_TEXT');
    expect(code).not.toContain('CONTRACT_COUNT');
  });
});

describe('type check', () => {
  test('points errors caused by the tsconfig base change at the upgrade guide', async () => {
    const { cp, mkdir, symlink } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    const { logger } = await import('../src');
    const root = await mkdtemp(join(tmpdir(), 'modern-builder-hint-'));
    roots.push(root);
    await mkdir(join(root, 'node_modules/@modern-js'), { recursive: true });
    await cp(
      join(__dirname, '../../../tsconfig'),
      join(root, 'node_modules/@modern-js/tsconfig'),
      { recursive: true, filter: file => !file.includes('node_modules') },
    );
    await symlink(
      dirname(require.resolve('typescript/package.json')),
      join(root, 'node_modules/typescript'),
      'dir',
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        extends: '@modern-js/tsconfig/base',
        compilerOptions: { types: [] },
      }),
    );
    await writeFile(join(root, 'lib.ts'), 'export = 1;\n');
    await writeFile(
      join(root, 'index.ts'),
      "import lib = require('./lib');\nconsole.log(lib);\n",
    );
    const warnings: string[] = [];
    const { warn } = logger;
    logger.warn = (message: unknown) => {
      warnings.push(String(message));
    };
    try {
      const builder = await createBuilder({
        bundlerType: 'rspack',
        cwd: root,
        tsconfigUpgradeHint: { message: count => `hint: ${count}` },
        config: {
          source: { entry: { main: join(root, 'index.ts') } },
          output: { distPath: { root: 'dist', html: '' } },
          performance: { buildCache: false, printFileSize: false },
        },
      });
      await builder.build().catch(() => {});
    } finally {
      logger.warn = warn;
    }
    // TS1202 in index.ts and TS1203 in lib.ts.
    expect(warnings).toContain('hint: 2');
  });

  test('waits for CSS Modules declarations before running type checking', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'modern-builder-css-dts-'));
    roots.push(root);
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(
      dirname(require.resolve('typescript/package.json')),
      join(root, 'node_modules/typescript'),
      'dir',
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          types: [],
        },
        include: ['.'],
      }),
    );
    await writeFile(
      join(root, 'card.module.css'),
      '.card { color: teal; }\n.title { font-weight: bold; }\n',
    );
    // Pre-seed a stale declaration missing `.title` to ensure the type checker
    // observes the freshly emitted declaration rather than racing with it.
    await writeFile(
      join(root, 'card.module.css.d.ts'),
      [
        '// This file is automatically generated.',
        '// Please do not change this file!',
        'interface CssExports {',
        '  card: string;',
        '}',
        'declare const cssExports: CssExports;',
        'export default cssExports;',
        '',
      ].join('\n'),
    );
    await writeFile(
      join(root, 'index.ts'),
      "import styles from './card.module.css';\nconsole.log(styles.card, styles.title);\n",
    );

    const runBuild = async () => {
      const builder = await createBuilder({
        bundlerType: 'rspack',
        cwd: root,
        config: {
          source: { entry: { main: join(root, 'index.ts') } },
          output: {
            distPath: { root: 'dist', html: '' },
            enableCssModuleTSDeclaration: true,
            disableTsChecker: false,
            polyfill: 'off',
            minify: false,
          },
          tools: {
            // Delay CSS compilation so an unordered type checker would read the
            // stale or missing `.d.ts` before the declaration loader finishes.
            postcss: {
              postcssOptions: {
                plugins: [
                  {
                    postcssPlugin: 'test-delay-css',
                    Once: () =>
                      new Promise<void>(resolve => {
                        setTimeout(resolve, 250);
                      }),
                  },
                ],
              },
            },
          },
          performance: { buildCache: false, printFileSize: false },
        },
      });
      await builder.build();
    };

    // Stale declaration updated before type check -> passes.
    await runBuild();
    const updatedDts = await readFile(
      join(root, 'card.module.css.d.ts'),
      'utf8',
    );
    expect(updatedDts).toContain('title: string;');

    // Cold build (no pre-existing `.d.ts` and no ambient wildcard) -> passes.
    await rm(join(root, 'card.module.css.d.ts'));
    await runBuild();
    const coldDts = await readFile(join(root, 'card.module.css.d.ts'), 'utf8');
    expect(coldDts).toContain('card: string;');
    expect(coldDts).toContain('title: string;');

    // Invalid class access is still caught by the type checker.
    await writeFile(
      join(root, 'index.ts'),
      "import styles from './card.module.css';\nconsole.log(styles.missingClass);\n",
    );
    await expect(runBuild()).rejects.toThrow();
  });
});
