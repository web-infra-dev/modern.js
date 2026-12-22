import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync } from '@babel/core';
import { expect, it, rs } from '@rstest/core';
import { selectBehaviors } from '../core/behaviors.mjs';
import {
  guardSharedApp,
  ModernHostAdapter,
  validateBinding,
} from './adapter.mjs';
import builderPlugin from './browser-builder-plugin.mjs';
import {
  checkControlBuild,
  instrumentBuilder,
  targetsBuilder,
} from './builder-hook.mjs';
import { referencesApp } from './integration-scan.mjs';
import { collectBundled } from './node-coverage.mjs';
import {
  preflightBindings,
  scanIntegrationCompatibility,
} from './preflight.mjs';
import {
  appendConfig,
  configuredTempDirs,
  inspectTest,
} from './static-rules.mjs';
import { loadSuite, resolveSuiteDir } from './suite-paths.mjs';
import { createRunDirectory, prepare, repo } from './workspace.mjs';

const read = f => readFileSync(f, 'utf8');
const verifier = path.join(repo, 'scripts/behavior-verifier');
const suite = path.join(repo, 'tests/behaviors');
const { behaviors, bindings } = loadSuite({ suite });
const cli = (cwd, script, ...args) =>
  execFileSync(process.execPath, [path.join(verifier, script), ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
async function temporary(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'verifier-contract-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it.each([
  '{}',
  'defineConfig({})',
  'defineConfig()',
  'function named() { return {} }',
  'async function () { return {} }',
  '() => ({})',
  'defineConfig(async () => {return {}})',
])('merges a matrix fragment into %s', shape => {
  const result = appendConfig(
    `export default ${shape}`,
    'server: { ssr: true }',
  );
  expect(result).toContain('server: { ssr: true }');
  expect(() =>
    parseSync(result, { configFile: false, babelrc: false }),
  ).not.toThrow();
});
it.each(['// inline comma ,\n', '/* trailing comma , */'])(
  'replaces scalars in-place and preserves trailing comments: %s',
  comment => {
    const result = appendConfig(
      `export default { output: { minify: true, ${comment} }, untouched: 2 }`,
      'output: { minify: false, filenameHash: false }',
    );
    expect(result.match(/minify:/g)).toHaveLength(1);
    for (const text of [
      comment,
      'untouched: 2',
      'minify: false',
      'filenameHash: false',
    ])
      expect(result).toContain(text);
    expect(() =>
      appendConfig('export default flag ? a : b', 'x: true'),
    ).toThrow(/Cannot merge config/);
  },
);
it('applies Gate 1 to imports, reads, test modifiers and mocks, not cleanups or public imports', () => {
  const file = 'tests/integration/app/tests/index.test.ts';
  for (const [source, rule] of [
    [
      "import x from '../../../../packages/demo/src'",
      'package internal relative import',
    ],
    [
      "require('../../../../packages/toolkit/utils/compiled/example')",
      'package internal relative import',
    ],
    [
      "fs.readFileSync(path.join(app, '.modern-js','x'))",
      'temporary directory',
    ],
    ["test.skip.each([1])('test',fn)", 'skip'],
    ["describe.only('suite',fn)", 'only'],
    ["it.todo('later')", 'todo'],
    ["rs.mock('@modern-js/runtime')", 'internal mock'],
  ])
    expect(inspectTest(file, source).map(v => v.rule)).toContain(rule);
  expect(
    inspectTest(
      file,
      "import '@modern-js/utils'; rm(path.join(dir,'.modern-js')); fs.rmSync('node_modules/.modern-js')",
    ),
  ).toEqual([]);
});
it('resolves literal, joined and resolved temp directories without running config', () => {
  const app = path.join(tmpdir(), 'app');
  expect([
    ...configuredTempDirs(
      `const options = [{tempDir:'a'}, {tempDir:path.join(__dirname,'b')}, {tempDir:path.resolve(__dirname,'c')}]`,
      app,
    ),
  ]).toEqual(['a', 'b', 'c'].map(n => path.join(app, n)));
});
it('pairs every real contract with a valid binding and passes Gate 0', async () => {
  const selected = selectBehaviors(behaviors, bindings);
  expect(selected.map(entry => entry.id)).toEqual(
    expect.arrayContaining([
      'builder/clean-dist-path',
      'builder/disable-html',
      'server/routes-match-priority',
    ]),
  );
  expect(selected).toHaveLength(Object.keys(bindings).length);
  for (const binding of Object.values(bindings)) validateBinding(binding);
  expect(await preflightBindings(selected, bindings)).toEqual({
    ok: true,
    checked: selected.length,
    failures: [],
  });
});
it.each([undefined, false, true])(
  'places build copies in the repository only on opt-in (%s)',
  buildInRepo => {
    const systemTemp = tmpdir();
    const run = createRunDirectory({ buildInRepo });
    try {
      expect(path.dirname(run)).toBe(
        path.resolve(buildInRepo ? repo : systemTemp),
      );
      expect(tmpdir()).toBe(systemTemp);
    } finally {
      rmSync(run, { recursive: true, force: true });
    }
  },
);

it('preserves package-level links for deployment dependency tracing', async () => {
  const appDir = 'tests/integration/deploy';
  const modern = {
    appDir,
    buildInRepo: true,
    testFile: `${appDir}/tests/index.test.ts`,
  };
  const run = createRunDirectory(modern);
  try {
    const { app } = await prepare(run, { modern });
    const scope = 'node_modules/@modern-js';
    const dependency = path.join(scope, 'plugin-bff');
    expect(lstatSync(path.join(app, scope)).isSymbolicLink()).toBe(false);
    expect(realpathSync(path.join(app, dependency))).toBe(
      realpathSync(path.join(repo, appDir, dependency)),
    );
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

it('anchors defaults at the repository and explicit suite paths at cwd', () => {
  const cwd = tmpdir();
  expect(resolveSuiteDir({ cwd })).toBe(suite);
  expect(resolveSuiteDir({ cwd, suite: 'custom' })).toBe(
    path.join(cwd, 'custom'),
  );
  expect(resolveSuiteDir({ cwd, suite })).toBe(suite);
  for (const value of ['', '  ', null, false])
    expect(() => resolveSuiteDir({ suite: value })).toThrow('--suite');
});

const example = 'a|b and c\\|d\n`C:\\dist`';
function writeContract(dir, id, title) {
  const file = path.join(dir, `${id}.md`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `# ${title}\n\n- 适用形态：build\n\n## 必须做到的\n\n${example}\n\n## 绝不能出现的\n\nno HTML\n`,
  );
}

it('lists nested contracts, selects bound IDs and inventories unbound titles', async () =>
  temporary(dir => {
    const bound = 'z/build/html';
    const unbound = 'a/build/html';
    writeContract(dir, bound, 'first title');
    writeContract(dir, unbound, 'second title');
    const binding = Object.values(bindings)[0];
    writeFileSync(path.join(dir, `${bound}.json`), JSON.stringify(binding));
    writeFileSync(path.join(dir, 'README.md'), 'not a contract');
    const run = (...args) => cli(dir, 'preflight.mjs', '--suite=.', ...args);
    const inventory = JSON.parse(run('--list'));
    expect(inventory).toEqual({
      ok: true,
      count: 2,
      behaviors: [
        {
          id: unbound,
          title: 'second title',
          form: 'build',
          must: example,
          mustNot: 'no HTML',
          appDir: null,
          testFile: null,
        },
        {
          id: bound,
          title: 'first title',
          form: 'build',
          must: example,
          mustNot: 'no HTML',
          appDir: binding.modern.appDir,
          testFile: binding.modern.testFile,
        },
      ],
    });
    const md = run('--list', '--format=md');
    const cell = 'a\\|b and c\\\\\\|d<br>`C:\\dist`';
    expect(md.split('\n').slice(2, 4)).toEqual([
      `| ${unbound} | second title | ${cell} | no HTML | build | — |`,
      `| ${bound} | first title | ${cell} | no HTML | build | ${binding.modern.appDir} |`,
    ]);
    expect(run('--list', '--format=text', '--behavior=z/build')).toContain(
      bound,
    );
    expect(JSON.parse(run('--list', '--behavior=second')).behaviors).toEqual([
      inventory.behaviors[0],
    ]);
    expect(JSON.parse(run('--behavior=z/build'))).toEqual({
      ok: true,
      checked: 1,
      failures: [],
    });
    expect(() =>
      cli(
        dir,
        'verify.mjs',
        '--suite=.',
        '--preflight',
        '--behavior=a/build',
        '--format=text',
      ),
    ).toThrow('Missing binding: second title');
    expect(
      JSON.parse(run('--scan-integration')).boundCoverage.unboundBehaviors,
    ).toEqual(['second title']);
    expect(() => run('--list', '--scan-integration', '--format=text')).toThrow(
      'Do not combine --list with --scan-integration',
    );
  }));

it.each([
  ['--behavior=', 'Expected non-empty --behavior'],
  ['--format=invalid', 'Expected --format json|text'],
])('rejects %s with a JSON usage error', (flag, error) => {
  const result = spawnSync(
    process.execPath,
    [path.join(verifier, 'preflight.mjs'), flag],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({ ok: false, error });
});

it.each([
  ['other.json', '{}', 'Orphan binding: other'],
  ['nested/example.json', '{', 'Invalid JSON'],
  ['nested/other.txt', 'extra', 'Unexpected suite file: nested/other.txt'],
])('diagnoses unexpected suite input %s', async (file, text, error) =>
  temporary(dir => {
    writeContract(dir, 'nested/example', 'title');
    writeFileSync(path.join(dir, file), text);
    expect(() => loadSuite({ suite: dir })).toThrow(error);
  }),
);
it('isolates exact IDs during migration and still checks the whole inventory', async () =>
  temporary(dir => {
    const id = 'builder/clean-dist-path';
    const target = ['--suite=.', '--behavior', id];
    const binding = Object.values(bindings)[0];
    writeContract(dir, id, 'clean');
    writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(binding));
    writeContract(dir, `${id}-watch`, 'watch');

    const list = (...args) =>
      JSON.parse(cli(dir, 'preflight.mjs', '--list', '--suite=.', ...args));
    expect(list('--behavior', id).behaviors.map(entry => entry.id)).toEqual([
      id,
    ]);
    expect(list('--behavior', 'clean-dist').count).toBe(2);
    const verify = () =>
      JSON.parse(cli(dir, 'verify.mjs', '--preflight', ...target));
    const expected = { ok: true, checked: 1, failures: [] };
    expect(verify()).toEqual(expected);

    writeFileSync(path.join(dir, `${id}-watch.json`), '{');
    expect(verify()).toEqual(expected);
    expect(JSON.parse(cli(dir, 'preflight.mjs', ...target))).toEqual(expected);
    expect(() => list('--behavior', id, '--format=text')).toThrow(
      'Invalid JSON',
    );
    expect(() => loadSuite({ suite: dir })).toThrow('Invalid JSON');
  }));

it('rejects duplicate titles even across different domains', async () =>
  temporary(dir => {
    for (const id of ['a/example', 'b/example'])
      writeContract(dir, id, 'shared title');
    expect(() => loadSuite({ suite: dir })).toThrow(
      'Duplicate behavior: shared title',
    );
  }));

it.each([
  'appDir',
  'testFile',
  'fixtureRoot',
  'configFile',
  'testNamePattern',
  'ignoreUrls',
  'allowErrors',
  'unknown',
  'safety',
])('rejects obsolete or empty binding field %s', key => {
  expect(() =>
    validateBinding({ ...Object.values(bindings)[0], [key]: {} }),
  ).toThrow(
    key === 'safety' ? /Omit safety/ : key === 'unknown' ? /Unknown/ : /Legacy/,
  );
});
it('snapshots local bundle maps once per mode, using the last comment or a sibling map', () =>
  temporary(root => {
    const app = path.join(root, 'app');
    const testRoot = path.join(root, 'tests');
    const coverage = path.join(root, 'coverage');
    for (const dir of [app, path.join(app, 'node_modules'), testRoot, coverage])
      mkdirSync(dir);
    const map = {
      version: 3,
      names: [],
      sources: ['subject.js'],
      mappings: 'AAAA',
    };
    const json = JSON.stringify(map);
    const inline = `data:application/json;charset=utf-8;base64,${Buffer.from(json).toString('base64')}`;
    const result = [];
    function script(dir, name, text) {
      const file = path.join(dir, name);
      writeFileSync(file, text);
      result.push({ url: pathToFileURL(file).href, functions: [] });
    }
    script(
      app,
      'inline.js',
      `//# sourceMappingURL=missing\n//@ sourceMappingURL=${inline}`,
    );
    result.push(result[0]); // Another V8 chunk for the very same bundle.
    script(
      testRoot,
      'hidden.js',
      'const example = "//# sourceMappingURL=missing";',
    );
    writeFileSync(path.join(testRoot, 'hidden.js.map'), json);
    script(app, 'explicit.js', '//# sourceMappingURL=custom%20name.map');
    writeFileSync(path.join(app, 'custom name.map'), json);
    script(
      app,
      'bad.js',
      '//# sourceMappingURL=data:application/json;base64,broken',
    );
    script(
      path.join(app, 'node_modules'),
      'dep.js',
      `//# sourceMappingURL=${inline}`,
    );
    script(root, 'outside.js', `//# sourceMappingURL=${inline}`);
    script(app, 'direct.js', `//# sourceMappingURL=${inline}`);
    writeFileSync(path.join(coverage, 'v8.json'), JSON.stringify({ result }));
    const collect = () =>
      collectBundled(coverage, { app, testRoot }, file =>
        file.endsWith('/direct.js'),
      );
    const entries = collect();
    expect(entries.map(e => e.rawScriptCoverage.url)).toEqual(
      result.slice(0, 4).map(s => s.url),
    );
    for (const entry of entries) expect(entry.map).toEqual(map);
    expect(entries[0].map).toBe(entries[1].map);
    writeFileSync(path.join(app, 'inline.js'), 'rebuilt without a map');
    expect(collect()).toHaveLength(2);
    expect(entries[0].text).toContain(inline);
  }));
it.each([false, true])(
  'only hooks Node targets in Node mode (mutation: %s)',
  mutation => {
    const file = path.join(verifier, 'verify.mjs');
    rs.stubEnv(
      'LAYER3_MUTATION_SPEC',
      JSON.stringify({
        targetRuntime: 'node',
        ...(mutation && { filePath: file }),
      }),
    );
    try {
      let configure;
      builderPlugin.setup({
        modifyRspackConfig({ handler }) {
          configure = handler;
        },
      });
      const web = { target: ['web', 'es2022'], cache: true, devtool: false };
      configure(web, { target: 'web' });
      expect(web).toEqual({
        target: ['web', 'es2022'],
        cache: true,
        devtool: false,
      });
      for (const [target, utils] of [
        ['node'],
        [['es2022', 'async-node']],
        [undefined, { target: 'node' }],
      ]) {
        const config = { target, devtool: false };
        configure(config, utils);
        expect(config.cache).toBe(false);
        if (mutation) {
          expect(config.devtool).toBe(false);
          const [rule] = config.module.rules;
          expect(rule.enforce).toBe('pre');
          expect(rule.test(file)).toBe(true);
          expect(rule.test(file + '.other')).toBe(false);
        } else {
          expect(config.devtool).toBe('source-map');
          expect(
            config.output.devtoolModuleFilenameTemplate({
              absoluteResourcePath: file,
            }),
          ).toBe(file);
        }
      }
    } finally {
      rs.unstubAllEnvs();
    }
  },
);
it.each([
  'cjs/createBuilder.js',
  'esm-node/createBuilder.mjs',
  'esm/createBuilder.mjs',
])('instruments exactly one anchor in the built %s in memory', name => {
  const file = path.join(repo, 'packages/cli/builder/dist', name);
  expect(existsSync(file)).toBe(true);
  expect(targetsBuilder(file)).toBe(true);
  const source = read(file);
  const anchor = '...rsbuildConfig.plugins || []';
  expect(source.split(anchor)).toHaveLength(2);
  const instrumented = instrumentBuilder(source, file);
  expect(instrumented).not.toBe(source);
  expect(() =>
    parseSync(instrumented, {
      configFile: false,
      babelrc: false,
      sourceType: name.startsWith('cjs') ? 'script' : 'module',
    }),
  ).not.toThrow();
  expect(() => instrumentBuilder(source + anchor, file)).toThrow(
    /Cannot instrument builder/,
  );
});
it.each([
  ['build', 'modern build exited with code 1'],
  ['dev', 'error   Compile error: unresolved entry'],
])(
  'distinguishes a %s compiler failure from an executed assertion',
  async (mode, line) =>
    temporary(dir => {
      const file = path.join(dir, `modern-${mode}-123.log`);
      const binding = Object.values(bindings)[0];
      writeFileSync(file, 'ordinary test assertion failed');
      expect(() => checkControlBuild(dir, binding)).not.toThrow();
      writeFileSync(file, line + '\n× compiler diagnostic');
      expect(() => checkControlBuild(dir, binding)).toThrow(
        /CONTROL_OFF_UNBUILDABLE/,
      );
    }),
);

it('requires positive compilation evidence for style probes, even when the test has a matching assertion', () =>
  temporary(dir => {
    const binding = Object.values(bindings)[0];
    const check = () =>
      checkControlBuild(dir, binding, {
        requireReady: true,
        code: 'LOCAL_MUTATION_INVALID',
      });
    expect(check).toThrow(/LOCAL_MUTATION_INVALID/);
    const log = path.join(dir, 'modern-dev-123.log');
    writeFileSync(log, 'started dev server\n');
    expect(check).toThrow(/LOCAL_MUTATION_INVALID/);
    writeFileSync(log, 'ready   built in 0.3s\n');
    expect(check).not.toThrow();
    writeFileSync(log, 'ready   built in 0.3s\nerror   Build failed in 0.1s\n');
    expect(check).toThrow(/LOCAL_MUTATION_INVALID/);
  }));

const fixture = 'tests/integration/fixture';
const appDir = `${fixture}/fixtures/app`;
const testFile = `${fixture}/tests/index.test.ts`;
function sample(
  root,
  {
    source,
    pattern = '^outer inner works$',
    control = { type: 'none' },
    matrix,
  } = {},
) {
  function write(file, text) {
    const dest = path.join(root, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  }
  const config = 'export default { enabled: true }';
  write(`${appDir}/modern.config.ts`, config);
  write(`${fixture}/shared/helper.ts`, 'export default 1');
  write(
    testFile,
    source ??
      "import value from '../shared/helper'; describe('outer',()=>describe('inner',()=>it('works',()=>value)))",
  );
  const binding = {
    modern: {
      fixtureRoot: fixture,
      appDir,
      testFile,
      testNamePattern: pattern,
    },
    control,
    matrix,
  };
  return {
    check: listTests =>
      preflightBindings(
        [{ title: 'case' }],
        { case: binding },
        { repoRoot: root, listTests },
      ),
    write,
    binding,
  };
}
const unexpected = () => {
  throw new Error('unexpected list subprocess');
};
it('matches full nested static names without listing even if dynamic cases coexist', async () =>
  temporary(async root => {
    const { check, write } = sample(root);
    write(
      testFile,
      read(path.join(root, testFile)) + "\nit.each(data)('dynamic %s', fn)",
    );
    expect(await check(unexpected)).toEqual({
      ok: true,
      checked: 1,
      failures: [],
    });
  }));
it.each([
  "it.each(rows)('%s', fn)",
  'test(`computed ${val}`, fn)',
  "describe(suite,()=>it('works', fn))",
  "import {register} from '../shared/helper'; describe('outer',()=>register())",
  "import {register} from '../shared/helper'; describe('outer', register)",
  "const {register} = require('../shared/helper'); register()",
])('lists only if collection can add a matching test: %s', async source =>
  temporary(async root => {
    const { check } = sample(root, { source });
    const calls = [];
    expect(
      (
        await check(args => {
          calls.push(args);
          return [{ type: 'case' }];
        })
      ).ok,
    ).toBe(true);
    expect(calls).toEqual([
      {
        repoRoot: path.resolve(root),
        testFile,
        testNamePattern: '^outer inner works$',
      },
    ]);
    expect((await check(() => [])).failures[0].checks[0].code).toBe(
      'PREFLIGHT_NO_MATCHING_TEST',
    );
  }),
);
it('reports a static non-match without listing', async () =>
  temporary(async root => {
    expect(
      (await sample(root, { pattern: '^works$' }).check(unexpected)).failures[0]
        .checks,
    ).toMatchObject([{ code: 'PREFLIGHT_NO_MATCHING_TEST' }]);
  }));
it('collects control, matrix and transitive copy failures without editing configs', async () =>
  temporary(async root => {
    const control = { type: 'configReplace', from: 'enabled', to: 'disabled' };
    const { check, write, binding } = sample(root, {
      control,
      matrix: [{ name: 'bad', configAppend: 'invalid: {' }],
    });
    const config = `${appDir}/modern.config.ts`;
    const source = 'export default { enabled: "enabled" }';
    write(config, source);
    write(
      `${fixture}/shared/helper.ts`,
      "export * from '../fixtures/sibling/util'",
    );
    write(`${fixture}/fixtures/sibling/util.ts`, 'export {}');
    const codes = async () =>
      (await check(unexpected)).failures[0].checks.map(c => c.code);
    expect(await codes()).toEqual([
      'PREFLIGHT_ISOLATION',
      'PREFLIGHT_CONTROL',
      'PREFLIGHT_MATRIX',
    ]);
    expect(read(path.join(root, config))).toBe(source);
    control.from = 'missing';
    expect(await codes()).toContain('PREFLIGHT_CONTROL');
    write(testFile, "import '../../../../packages/demo/compiled/foo'");
    binding.control = { type: 'removeFile', file: 'absent' };
    expect(await codes()).toEqual(
      expect.arrayContaining([
        'PREFLIGHT_ISOLATION',
        'INTERNAL_COUPLING',
        'PREFLIGHT_PATH',
      ]),
    );
  }));
it('preflights one in-source style token, independently of the OFF control', async () =>
  temporary(async root => {
    const { check, write, binding } = sample(root, {
      control: { type: 'removeFile', file: 'modern.config.ts' },
    });
    const m = {
      file: 'src/App.jsx',
      from: 'bg-secondary',
      to: 'bg-primary',
      assertion: 'secondary color',
    };
    binding.styleMutation = m;
    const src = "const app = <i className='px-2 bg-secondary'>bg-secondary</i>";
    write(`${appDir}/${m.file}`, src);
    expect((await check(unexpected)).ok).toBe(true);
    expect(read(path.join(root, appDir, m.file))).toBe(src);
    const macroImport = "import tw from 'twin.macro'; ";
    write(
      `${appDir}/${m.file}`,
      macroImport + 'const app = tw.div`bg-secondary`',
    );
    expect((await check(unexpected)).ok).toBe(true);
    write(`${appDir}/${m.file}`, 'const app = sql`bg-secondary`');
    expect((await check(unexpected)).ok).toBe(false);
    write(
      `${appDir}/${m.file}`,
      macroImport + 'const app = tw.div`bg-secondary bg-secondary`',
    );
    expect((await check(unexpected)).failures[0].checks[0].code).toBe(
      'PREFLIGHT_STYLE_MUTATION',
    );
    write(`${appDir}/${m.file}`, 'const app = tw.div`bg-secondary ${theme}`');
    expect((await check(unexpected)).ok).toBe(false);
    write(`${appDir}/${m.file}`, src);
    binding.control = {
      type: 'configReplace',
      file: m.file,
      from: 'px-2 bg-secondary',
      to: 'px-2 bg-primary',
    };
    expect((await check(unexpected)).failures[0].checks).toMatchObject([
      { code: 'PREFLIGHT_STYLE_MUTATION' },
    ]);
    for (const invalid of [
      { file: 'src/../tests/check.ts' },
      { file: 'src/node_modules/tool.js' },
      { to: '' },
      { from: m.to },
      { assertion: '' },
    ]) {
      expect(() =>
        validateBinding({ ...binding, styleMutation: { ...m, ...invalid } }),
      ).toThrow();
    }
    expect(() =>
      validateBinding({ ...binding, control: { type: 'none' } }),
    ).toThrow(/independent OFF/);
  }));

it('limits both style probe targets to regular application files, even without preflight', async () =>
  temporary(async root => {
    const { binding, write, check } = sample(root, {
      control: { type: 'removeFile', file: 'postcss.config.js' },
    });
    binding.styleMutation = {
      file: 'src/App.jsx',
      from: 'bg-secondary',
      to: 'bg-primary',
      assertion: 'secondary',
    };
    write(
      `${appDir}/src/App.jsx`,
      "const app = <i className='bg-secondary' />",
    );
    const app = path.join(root, appDir);
    const config = path.join(app, 'postcss.config.js');
    // The candidate is an allowed config name, but is not itself a regular app file.
    symlinkSync(path.join(app, 'src/App.jsx'), config, 'file');
    expect((await check(unexpected)).ok).toBe(false);
    const host = new ModernHostAdapter();
    const control = host.createControl({ app }, binding);
    expect(() => control.setMode('off')).toThrow(/regular file/);
    expect(lstatSync(config).isSymbolicLink()).toBe(true);
    binding.control.file = 'node_modules/unused/package.json';
    expect((await check(unexpected)).ok).toBe(false);
    expect(() => host.createControl({ app }, binding).setMode('off')).toThrow(
      /app source or configuration/,
    );
  }));

it('partitions every real integration directory, reports evidence and counts each binding', () => {
  const r = scanIntegrationCompatibility(repo);
  const active = [...r.ready, ...r.supportedEdge, ...r.redlineE2eFix];
  const dirs = readdirSync(path.join(repo, 'tests/integration'), {
    withFileTypes: true,
  })
    .filter(e => e.isDirectory())
    .map(e => e.name);
  expect([...r.emptyShellDirs, ...active.map(d => d.directory)].sort()).toEqual(
    dirs.sort(),
  );
  expect(r.ready.map(d => d.directory)).toContain('basic-app');
  expect(
    r.supportedEdge.find(d => d.directory === 'temp-dir').supportedEdge,
  ).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'tempDir' })]),
  );
  for (const name of ['bff-corss-project', 'i18n'])
    expect(
      r.redlineE2eFix.find(d => d.directory === name).redlineE2eFix,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'MULTI_APP' })]),
    );
  expect(active.flatMap(d => d.redlineE2eFix).map(f => f.code)).not.toContain(
    'SCAN_FAILED',
  );
  expect(
    Object.values(r.boundCoverage.bound)
      .flat()
      .map(b => b.behavior)
      .sort(),
  ).toEqual(Object.keys(bindings).sort());
});
it('does not mistake page close for browser teardown, or count generated tests as source', async () =>
  temporary(root => {
    const { write } = sample(root);
    write('tests/integration/legacy/dist/tests/copied.test.ts', 'INVALID');
    const launch =
      "import p from 'puppeteer'; const b = await p.launch(); page?.close();";
    write(testFile, launch);
    write('tests/behaviors/README.md', 'Empty suite');
    const scan = () => scanIntegrationCompatibility(root);
    expect(scan().emptyShellDirs).toEqual(['legacy']);
    expect(scan().redlineE2eFix[0].redlineE2eFix.map(f => f.code)).toEqual([
      'BROWSER_NOT_CLOSED',
    ]);
    write(testFile, launch + 'b?.close(); sleep(100)');
    expect(scan().redlineE2eFix).toEqual([]);
  }));

it.each([
  [
    'fixed timing wait',
    `import * as t from 'node:timers';
    import wait from 'node:timers/promises';
    import {setTimeout as delay} from 'timers/promises';
    import clock from 'timers';
    global.setTimeout(fn); t.setTimeout(fn); wait.setTimeout(5); delay(5); clock?.setTimeout(fn)`,
    5,
  ],
  [
    'fixed timing wait',
    'sleep(5); setTimeout(fn); window.setTimeout?.(fn); globalThis?.setTimeout(fn); timers.setTimeout(fn)',
    5,
  ],
  [
    'hardcoded port',
    "const port='3000';launchApp(dir,port);modernServe(dir,'3000');server.listen({port:3000});server.listen({port:'3000',host})",
    4,
  ],
  [
    'hardcoded port',
    'const port=3000; launchApp(dir,port); modernServe(dir,port+1); server?.listen(8080)',
    3,
  ],
  [
    'stateful beforeAll server',
    "describe('d',()=>{it('changes',()=>fs.writeFileSync(file,data));beforeAll(()=>runModernCommandDev(dir))})",
    1,
  ],
  ...['copyFile', 'copyFileSync', 'cp', 'cpSync'].map(method => [
    'stateful beforeAll server',
    `describe('d',()=>{beforeAll(()=>server.listen(0));test('writes',()=>fs.${method}(src,dest))})`,
    1,
  ]),
])('flags %s', (rule, source, count) => {
  const errors = inspectTest(testFile, source);
  expect(errors).toHaveLength(count);
  for (const error of errors)
    expect(error).toMatchObject({ code: 'RACE_ANTI_PATTERN', rule });
});

it('checks writes in descendants of a suite with a shared server', () => {
  const source = `
    describe('outer',()=>{
      describe('inner',()=>{
        beforeAll(()=>puppeteer.launch());
        test('writes',()=>fs.outputFile(file,data));
      });
      beforeAll(()=>modernServe(dir,port));
    });
  `;
  expect(inspectTest(testFile, source).map(v => v.rule)).toEqual([
    'stateful beforeAll server',
  ]);
});

it('keeps independent suites, dynamic ports and browser setup clean', () => {
  expect(
    inspectTest(
      testFile,
      `
    import clock from 'unrelated';
    clock.setTimeout(fn); server.listen({port:0}); server.listen({port}); modernServe(dir,'0'); launchApp(dir,'3000x');
    server.listen(0); server.listen(port); launchApp(dir,await getPort()); socket.setTimeout(500);
    describe('outer',()=>{
      beforeAll(()=>modernServe(dir,port));
    });
    describe('sibling',()=>{
      beforeAll(()=>puppeteer.launch());
      test('writes',()=>fs.outputFile(file,data));
    });
  `,
    ),
  ).toEqual([]);
});

it('rejects timing waits during preflight', () =>
  temporary(async root => {
    const { check } = sample(root, {
      source:
        "describe('outer',()=>describe('inner',()=>it('works',()=>sleep(10))))",
    });
    expect((await check(unexpected)).failures[0].checks[0].code).toBe(
      'RACE_ANTI_PATTERN',
    );
  }));

it('guards writes only for tests sharing the same app', () =>
  temporary(async root => {
    const { write } = sample(root);
    const app = path.join(root, appDir);
    const modern = {
      appDir: app,
      fixtureRoot: path.join(root, fixture),
      testFile: path.join(root, testFile),
    };
    const run = () =>
      guardSharedApp(app, modern, () => write(appDir + '/out', 'data'));
    await run();
    const other = fixture + '/tests/nested/other.spec.mts';
    write(fixture + '/fixtures/unrelated/tests/index.test.ts', 'INVALID !');
    write(appDir + '/dist-build/nested.test.ts', '');
    write(
      other,
      `
      path.resolve(__dirname,'../../fixtures/app');
      const unused = path.join(__dirname,'../../fixtures/app');
      devHomepage(path.resolve(__dirname,'../../fixtures/app-other'));
    `,
    );
    await run();
    write(
      other,
      `
      const fixtures = path.resolve(__dirname,'../../fixtures');
      const appDir = path.join(fixtures,'app');
      const alias = appDir;
      devHomepage(alias);
    `,
    );
    await expect(run()).rejects.toMatchObject({
      gateCode: 'SHARED_APP_MUTATION',
      evidence: { mutatedPaths: expect.arrayContaining(['out']) },
    });
    const { createIsolatedTestApp } = createRequire(import.meta.url)(
      '../../../tests/utils/modernTestUtils.js',
    );
    await guardSharedApp(app, modern, async () => {
      const isolated = await createIsolatedTestApp(app);
      try {
        writeFileSync(path.join(isolated.appDir, 'out'), 'changed');
      } finally {
        await isolated.cleanup();
      }
    });
    write(other, '');
    const local = appDir + '/test/nested/local.test.ts';
    write(local, "test('unrelated',()=>expect(1).toBe(1))");
    await run();
    write(
      local,
      `
      const app = path.resolve(__dirname, '../..');
      console.log(app); logger.info(app); JSON.stringify(app);
      path.basename(app); assert.ok(app); expect(app).toBe(app);
    `,
    );
    await run();
    write(local, "launchApp(path.resolve(__dirname, '../..'), port)");
    await expect(
      guardSharedApp(app, modern, () =>
        write(appDir + '/node_modules/.cache/build', 'x'),
      ),
    ).rejects.toMatchObject({ gateCode: 'SHARED_APP_MUTATION' });
  }));

it('distinguishes stale deletions from transient writes and preserves baseline failures', () =>
  temporary(async root => {
    const { write } = sample(root);
    const app = path.join(root, appDir);
    const modern = { appDir: app, testFile: path.join(root, testFile) };
    write(
      appDir + '/nested/local.test.ts',
      "modernBuild(path.resolve(__dirname,'..'))",
    );
    const transient = path.join(app, 'nested', 'temp');
    const createAndDelete = () => {
      writeFileSync(transient, 'temporary');
      rmSync(transient);
    };
    let replay;
    const watchApp = (_app, _options, callback) => {
      replay = () => callback('rename', path.relative(app, transient));
      return { on() {}, close() {} };
    };
    createAndDelete();
    await guardSharedApp(app, modern, () => replay(), watchApp);
    await expect(
      guardSharedApp(
        app,
        modern,
        () => {
          createAndDelete();
          replay();
          throw Object.assign(new Error('BASELINE_FAILED'), {
            evidence: { output: 'failed assertion' },
          });
        },
        watchApp,
      ),
    ).rejects.toMatchObject({
      gateCode: 'SHARED_APP_MUTATION',
      evidence: {
        mutatedPaths: expect.arrayContaining([path.relative(app, transient)]),
        baselineFailure: {
          message: 'BASELINE_FAILED',
          evidence: { output: 'failed assertion' },
        },
      },
    });
  }));

it.each([
  [
    'const opts = {port: 0}; opts.port = 0; opts.port = 3000; server.listen(opts)',
    true,
  ],
  [
    'const opts = {port: 3000}; reset(); server.listen(opts); function reset(){ opts.port = 0 }',
    false,
  ],
  ['const opts = {port: 3000}; opts.port = 0; server.listen(opts)', false],
  ['const opts = {port: 0}; opts.port = 3000; server.listen(opts)', true],
  ['const opts = {port: 0}; server.listen(opts); opts.port = 3000', false],
  [
    'const opts = {port: 3000}; if (flag) opts.port = 0; server.listen(opts)',
    false,
  ],
  [
    'const opts = {port: 3000}; opts.port = getPort(); server.listen(opts)',
    false,
  ],
  [
    'const opts = {port: 3000}; const alias = opts; alias.port = 0; server.listen(opts)',
    false,
  ],
  ['server.listen({ port: 3000, ...{ port: 0 } })', false],
  ['server.listen({ port: 0, ...{ port: 3000 } })', true],
  [
    'const opts = { port: 3000, host: process.env.HOST }; server.listen(opts)',
    true,
  ],
  ['const opts = { port: 3000, ...dynamic }; server.listen(opts)', false],
  [
    'const opts = { host: dynamic }; server.listen({ port: 3000, ...opts })',
    true,
  ],
  ['server.listen({ port: 3000, ...{ port: dynamic } })', false],
  ['server.listen({ ...dynamic, port: 3000 })', true],
])('checks the effective listen port in %s', (source, rejected) => {
  expect(inspectTest(testFile, source).map(v => v.rule)).toEqual(
    rejected ? ['hardcoded port'] : [],
  );
});

it.each(['.cache', '.modern-js'])(
  'ignores replayed deletions from a missing %s directory',
  cache =>
    temporary(async root => {
      const { write } = sample(root);
      const app = path.join(root, appDir);
      const modern = { appDir: app, testFile: path.join(root, testFile) };
      write(
        appDir + '/tests/local.test.ts',
        "launchApp(path.resolve(__dirname,'..'),port)",
      );
      const dir = path.join('node_modules', cache);
      const gone = path.join(dir, 'gone');
      write(path.join(appDir, gone), 'old');
      rmSync(path.join(app, dir), { recursive: true });
      let replay;
      const watchApp = (_app, _options, callback) => {
        replay = () => callback('rename', gone);
        return { on() {}, close() {} };
      };
      await guardSharedApp(
        app,
        modern,
        () => {
          replay();
          write(appDir + '/node_modules/unrelated/index.js', '');
          replay();
        },
        watchApp,
      );
      await expect(
        guardSharedApp(
          app,
          modern,
          () => write(path.join(appDir, gone), 'new'),
          watchApp,
        ),
      ).rejects.toMatchObject({
        gateCode: 'SHARED_APP_MUTATION',
        evidence: { mutatedPaths: expect.arrayContaining([gone]) },
      });
    }),
);

it.each([
  "runModernCommandDev(['serve'], undefined, { cwd: app })",
  'const options = {cwd:app}; spawn(cmd, [], options)',
  'fs.readdirSync(app)',
  'modernDeploy(app)',
])('recognizes app consumption in %s', call =>
  temporary(root => {
    sample(root, {
      source: `const app=path.resolve(__dirname,'../fixtures/app'); ${call}`,
    });
    expect(
      referencesApp(path.join(root, testFile), path.join(root, appDir)),
    ).toBe(true);
  }),
);

it.each([
  ['{ cwd: app, ...{ cwd: other } }', false],
  ['{ ...{ cwd: app } }', true],
  ['{ cwd: app, ...dynamic }', false],
  ['{ ...dynamic, cwd: app }', true],
])('checks the effective cwd in %s', (options, expected) =>
  temporary(root => {
    sample(root, {
      source: `
        const app = path.resolve(__dirname, '../fixtures/app');
        const other = path.resolve(__dirname, '../fixtures/other');
        spawn(cmd, [], ${options});
      `,
    });
    expect(
      referencesApp(path.join(root, testFile), path.join(root, appDir)),
    ).toBe(expected);
  }),
);

it.each([
  ['launchApp(producer.appDir); launchApp(consumer.appDir);', true],
  ['launchApp(consumer.appDir); modernServe(consumer.appDir);', false],
  ['launchApp(producer.appDir); launchApp(unknown.appDir);', false],
])('traces isolated lifecycle app paths in %s', (calls, multiApp) =>
  temporary(root => {
    const { write } = sample(root);
    write('tests/behaviors/README.md', 'Empty suite');
    for (const name of ['client-a', 'client-b'])
      write(
        `${fixture}/fixtures/${name}/modern.config.ts`,
        'export default {}',
      );
    write(
      testFile,
      `import { createIsolatedTestApp as copy } from '../../../utils/modernTestUtils';
       beforeAll(async () => {
         const first = path.resolve(__dirname, '../fixtures/client-a');
         const second = path.resolve(__dirname, '../fixtures/client-b');
         const app = useFirst ? first : second;
         const producer = await copy(path.resolve(__dirname, '../fixtures/app'));
         const consumer = await copy(app);
         const unknown = await arbitraryCopy(app);
         ${calls}
       });`,
    );
    const findings = scanIntegrationCompatibility(root).redlineE2eFix.flatMap(
      item =>
        item.redlineE2eFix.filter(finding => finding.code === 'MULTI_APP'),
    );
    expect(findings.map(finding => finding.message)).toEqual(
      multiApp ? ['app, client-a, client-b'] : [],
    );
  }),
);

it('resolves stable let paths for sharing and MULTI_APP but skips reassigned paths', () =>
  temporary(root => {
    const { write } = sample(root);
    write('tests/behaviors/README.md', 'Empty suite');
    const other = fixture + '/fixtures/other';
    write(other + '/modern.config.ts', 'export default {}');
    const file = path.join(root, testFile);
    const source = `
      let first = path.resolve(__dirname,'../fixtures/app');
      let second = path.resolve(__dirname,'../fixtures/other');
    `;
    const calls = 'modernBuild(first); modernBuild(second)';
    const codes = () =>
      scanIntegrationCompatibility(root).redlineE2eFix.flatMap(item =>
        item.redlineE2eFix.map(v => v.code),
      );
    write(testFile, source + calls);
    expect(referencesApp(file, path.join(root, appDir))).toBe(true);
    expect(referencesApp(file, path.join(root, other))).toBe(true);
    expect(codes()).toContain('MULTI_APP');
    write(testFile, source + 'second = getApp();' + calls);
    expect(referencesApp(file, path.join(root, other))).toBe(false);
    expect(codes()).not.toContain('MULTI_APP');
  }));
