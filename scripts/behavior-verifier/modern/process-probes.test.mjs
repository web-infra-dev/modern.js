import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from '@rstest/core';
import { discoverMutants } from '../core/coverage-mutants.mjs';
import { readHitCount, realPath } from '../core/mutation-runtime.mjs';
import { attributeFailure, findAssertion } from './assertion-evidence.mjs';
import { collectBundled } from './node-coverage.mjs';
import { preflightBindings } from './preflight.mjs';
import { runTest } from './runner.mjs';
import { repo, resetApp, snapshotApp } from './workspace.mjs';

const modern = path.join(repo, 'scripts/behavior-verifier/modern');
const read = file => readFileSync(file, 'utf8');
async function temporary(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'verifier-process-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// The child signals readiness *after* the interesting work. No timing sleeps,
// and even a broken preload cannot leave a long-running probe behind.
async function probe(cwd, preload, args, env, terminate = false) {
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(path.join(modern, preload)).href, ...args],
    {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let output = '';
  let ready = false;
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', buf => {
      output += buf;
    });
  child.once('message', message => {
    if (message === 'ready' && terminate) {
      ready = true;
      child.kill('SIGTERM');
    }
  });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (terminate) expect(ready, output).toBe(true);
    expect(result.signal, output).not.toBe('SIGKILL');
    return { ...result, output };
  } finally {
    clearTimeout(watchdog);
  }
}
const wait = "process.send('ready'); setInterval(()=>{},1000);";
it('flushes executed V8 ranges for a long-lived process on SIGTERM', async () =>
  temporary(async dir => {
    const cov = path.join(dir, 'cov');
    mkdirSync(cov);
    writeFileSync(
      path.join(dir, 'worker.cjs'),
      `function covered() { return 1 } covered(); ${wait}`,
    );
    const res = await probe(
      dir,
      'coverage-preload.mjs',
      ['worker.cjs'],
      { NODE_V8_COVERAGE: cov },
      true,
    );
    expect(res.code, res.output).toBe(0);
    const scripts = readdirSync(cov).flatMap(
      f => JSON.parse(read(path.join(cov, f))).result,
    );
    expect(
      scripts
        .find(s => s.url.endsWith('/worker.cjs'))
        .functions.find(f => f.functionName === 'covered').ranges[0].count,
    ).toBe(1);
  }));
it.each(['build', 'dev'])(
  'captures swallowed compiler stderr and termination evidence for modern %s',
  async cmd =>
    temporary(async dir => {
      writeFileSync(
        path.join(dir, 'modern.js'),
        "console.error('Compile error: probe'); process.exitCode = 2;",
      );
      expect(
        (
          await probe(dir, 'coverage-preload.mjs', ['modern.js', cmd], {
            BEHAVIOR_BUILD_LOG_DIR: dir,
          })
        ).code,
      ).toBe(2);
      const logs = readdirSync(dir).filter(f => f.startsWith(`modern-${cmd}-`));
      expect(logs).toHaveLength(1);
      const text = read(path.join(dir, logs[0]));
      expect(text).toContain('Compile error: probe');
      if (cmd === 'build')
        expect(text).toContain('modern build exited with code 2');
    }),
);
it.each([
  ['omitProperty', false],
  ['FlipCondition', true],
])(
  'applies only the requested compiler instrumentation for %s',
  async (operator, instrumented) =>
    temporary(async dir => {
      const loader = pathToFileURL(
        path.join(modern, 'mutator-loader.mjs'),
      ).href;
      const builder = path.join(
        repo,
        'packages/cli/builder/dist/esm-node/createBuilder.mjs',
      );
      writeFileSync(
        path.join(dir, 'probe.mjs'),
        `import { transformModule } from ${JSON.stringify(loader)};
         const source = 'const plugins = [...rsbuildConfig.plugins || []];';
         process.stdout.write(String(transformModule(source, ${JSON.stringify(builder)}) !== source));`,
      );
      const result = await probe(dir, 'mutator-preload.mjs', ['probe.mjs'], {
        LAYER3_MUTATION_SPEC: JSON.stringify({
          operator,
          targetRuntime: 'node',
        }),
      });
      expect(result.code, result.output).toBe(0);
      expect(result.output).toBe(String(instrumented));
    }),
);
it.each(['cjs', 'mjs'])(
  'counts %s expression evaluations, not module loads, including hot and interrupted batches',
  async ext =>
    temporary(async dir => {
      const filePath = path.join(dir, `subject.${ext}`);
      const source =
        ext === 'cjs'
          ? 'module.exports = () => 123;'
          : 'export default () => 123;';
      writeFileSync(filePath, source);
      const loadedFile = path.join(dir, 'loaded');
      const markerFile = path.join(dir, 'hits');
      const spec = {
        filePath,
        loadedFile,
        markerFile,
        before: '123',
        after: '42',
        start: source.indexOf('123'),
        end: source.indexOf('123') + 3,
      };
      for (const [count, term] of [
        [0, false],
        [5, false],
        [1301, false],
        [21, true],
      ]) {
        rmSync(loadedFile, { force: true });
        rmSync(markerFile, { force: true });
        writeFileSync(
          path.join(dir, 'main.mjs'),
          `import run from './subject.${ext}'; for(let i=0;i<${count};i++) if(run()!==42) throw Error('not transformed'); ${term ? wait : ''}`,
        );
        const res = await probe(
          dir,
          'mutator-preload.mjs',
          ['main.mjs'],
          { LAYER3_MUTATION_SPEC: JSON.stringify(spec) },
          term,
        );
        if (term) expect(res.signal, res.output).toBe('SIGTERM');
        else expect(res.code, res.output).toBe(0);
        expect(existsSync(loadedFile)).toBe(true);
        expect(readHitCount(markerFile, 'process-probe')).toBe(count);
      }
    }),
);
it('discovers a Node-bundled branch and records execution only in the rebuilt bundle', async () =>
  temporary(async dir => {
    const file = path.join(realPath(dir), 'subject.js');
    writeFileSync(
      file,
      `if (process.argv[2] === 'on') console.log('enabled');`,
    );
    const builder = path.join(repo, 'packages/cli/builder/dist');
    // Start without source maps. Discovery and mutation must both arrive through
    // the builder hook, not a direct import of the subject or the verifier plugin.
    writeFileSync(
      path.join(dir, 'build.mjs'),
      `
      const { createRspackBuilder } = await import(process.argv[2]);
      const builder = await createRspackBuilder({ config: {
        output: { disableTsChecker: true, disableSvgr: true, sourceMap: false, minify: false, filenameHash: false },
        performance: { buildCache: false },
        environments: { server: { source: { entry: { entry: './subject.js' } }, output: { target: 'node' } } },
      } });
      await builder.build();
    `,
    );
    const run = async (args, spec, env = {}) => {
      const res = await probe(dir, 'mutator-preload.mjs', args, {
        LAYER3_MUTATION_SPEC: JSON.stringify(spec),
        ...env,
      });
      expect(res.code, res.output).toBe(0);
      return res.output;
    };
    const build = (name, spec) =>
      run(['build.mjs', pathToFileURL(path.join(builder, name)).href], spec);
    const spec = { targetRuntime: 'node' };
    const bundle = 'dist/bundles/entry.js';
    const entries = {};
    const inScope = f => f === file;
    await build('cjs/createBuilder.js', spec);
    for (const mode of ['on', 'off']) {
      const coverage = path.join(dir, mode);
      const output = await run([bundle, mode], spec, {
        NODE_V8_COVERAGE: coverage,
      });
      expect(output.includes('enabled')).toBe(mode === 'on');
      entries[mode] = collectBundled(
        coverage,
        { app: dir, testRoot: dir },
        inScope,
      );
      expect(entries[mode]).toHaveLength(1);
    }
    rmSync(path.join(dir, 'dist'), { recursive: true });
    const mutants = discoverMutants(
      path.join(dir, 'on'),
      path.join(dir, 'off'),
      {
        rootDir: dir,
        inScope,
        bundledOn: entries.on,
        bundledOff: entries.off,
      },
    );
    expect(mutants).toMatchObject([
      {
        operator: 'FlipCondition',
        targetRuntime: 'node',
        filePath: file,
        after: 'false',
      },
    ]);
    const [mutant] = mutants;
    const markerFile = path.join(dir, 'hits');
    const mutation = {
      ...mutant,
      markerFile,
      loadedFile: path.join(dir, 'loaded'),
    };
    await build('esm-node/createBuilder.mjs', mutation);
    expect(existsSync(mutation.loadedFile)).toBe(true);
    expect(readHitCount(markerFile, mutant.id)).toBe(0);
    expect(await run([bundle, 'on'], mutation)).not.toContain('enabled');
    expect(readHitCount(markerFile, mutant.id)).toBe(1);
  }));
it('restores a clean app snapshot without copying outputs or retaining custom module caches', async () =>
  temporary(dir => {
    const app = path.join(dir, 'app');
    const snapshot = path.join(dir, 'snapshot');
    for (const name of [
      'dist',
      'dist-ssg',
      '.output',
      'node_modules/custom',
      'node_modules/dep',
    ])
      mkdirSync(path.join(app, name), { recursive: true });
    writeFileSync(
      path.join(app, 'modern.config.ts'),
      "export default {tempDir: 'node_modules/custom'}",
    );
    writeFileSync(path.join(app, 'source.txt'), 'original');
    snapshotApp(app, snapshot);
    expect(readdirSync(snapshot).sort()).toEqual([
      'modern.config.ts',
      'source.txt',
    ]);
    writeFileSync(path.join(app, 'source.txt'), 'dirty');
    writeFileSync(path.join(app, 'new.txt'), 'extra');
    resetApp({ app, snapshot });
    expect(readdirSync(app).sort()).toEqual([
      'modern.config.ts',
      'node_modules',
      'source.txt',
    ]);
    expect(read(path.join(app, 'source.txt'))).toBe('original');
    expect(readdirSync(path.join(app, 'node_modules'))).toEqual(['dep']);
  }));

function miniSuite(dir, source, testFile = 'sample.test.js') {
  mkdirSync(path.join(dir, 'node_modules'));
  symlinkSync(
    path.join(repo, 'node_modules/@rstest'),
    path.join(dir, 'node_modules/@rstest'),
    'dir',
  );
  const reporter = path.join(modern, 'rstest-result-reporter.mjs');
  writeFileSync(
    path.join(dir, 'rstest.config.mts'),
    `import Reporter from ${JSON.stringify(reporter)}; export default {globals:true,buildCache:false,reporters:['default',new Reporter()]}`,
  );
  writeFileSync(path.join(dir, testFile), source);
}
it('falls back to real filtered collection without executing dynamic test bodies', async () =>
  temporary(async root => {
    const tests = path.join(root, 'tests');
    mkdirSync(path.join(tests, 'app'), { recursive: true });
    miniSuite(
      tests,
      "test.each([1, 2])('dynamic %i',()=>{ throw Error('list must not run tests') })",
      'app/sample.test.js',
    );
    const check = testNamePattern =>
      preflightBindings(
        [{ title: 'dynamic' }],
        {
          dynamic: {
            modern: {
              appDir: 'tests/app',
              testFile: 'tests/app/sample.test.js',
              testNamePattern,
            },
            control: { type: 'none' },
          },
        },
        { repoRoot: root },
      );
    expect((await check('^dynamic 2$')).ok).toBe(true);
    expect((await check('^missing$')).failures[0].checks).toMatchObject([
      { code: 'PREFLIGHT_NO_MATCHING_TEST' },
    ]);
  }));
it.each([
  [
    "test('green',()=>{});test('red',()=>{throw Error('assertion')});test.skip('skip',()=>{})",
    1,
  ],
  ["beforeAll(()=>{throw Error('hook')}); test('collected',()=>{})", 0],
])(
  'counts real executed failures via the reporter: %s',
  async (source, passed) =>
    temporary(async dir => {
      miniSuite(dir, source);
      expect(await runTest(dir, 'sample.test.js')).toMatchObject({
        passed,
        failed: 1,
      });
    }),
);
it.each([
  [
    "import './broken.mjs'; test('unreachable',()=>{})",
    undefined,
    /collected 0/,
  ],
  ["test('collected',()=>{})", 'no-match', /passed 0, failed 0/],
])(
  'rejects real runs without execution evidence: %s',
  async (source, pattern, message) =>
    temporary(async dir => {
      miniSuite(dir, source);
      writeFileSync(
        path.join(dir, 'broken.mjs'),
        "throw Error('top-level import failed')",
      );
      await expect(runTest(dir, 'sample.test.js', {}, pattern)).rejects.toThrow(
        message,
      );
    }),
);

it.each([
  [
    'target assertion',
    '',
    "expect('old', 'configured style').toBe('new');",
    true,
  ],
  [
    'earlier assertion',
    '',
    "expect(false, 'plain style').toBe(true); expect('old', 'configured style').toBe('new');",
    false,
  ],
  [
    'same label in hook',
    "beforeEach(() => expect('old', 'configured style').toBe('new'));",
    "expect('new', 'configured style').toBe('new');",
    false,
  ],
  [
    'same label in nested assertion',
    '',
    "expect((() => { expect('old', 'configured style').toBe('new'); return 'new'; })(), 'configured style').toBe('new');",
    false,
  ],
  [
    'cleanup in test',
    '',
    "try { expect('old', 'configured style').toBe('new'); } finally { throw Error('cleanup'); }",
    false,
  ],
  [
    'afterEach',
    "afterEach(() => { throw Error('cleanup'); });",
    "expect('old', 'configured style').toBe('new');",
    false,
  ],
  [
    'afterAll',
    "afterAll(() => { throw Error('cleanup'); });",
    "expect('old', 'configured style').toBe('new');",
    false,
  ],
])(
  'attributes real Rstest evidence for %s',
  async (_name, hook, body, expected) =>
    temporary(async dir => {
      const source = `${hook}\ntest('uses the style', () => {\n${body}\n});`;
      const label = 'configured style';
      miniSuite(dir, source);
      const test = 'sample.test.js';
      const result = await runTest(dir, test, {
        BEHAVIOR_RSTEST_FAILURE_DETAILS: '1',
      });
      const evidence = attributeFailure(
        result.failureDetails,
        path.join(dir, test),
        label,
        findAssertion(source, label),
      );
      expect(result.failed).toBe(1);
      if (expected)
        expect(evidence).toMatchObject({
          assertion: label,
          test: 'uses the style',
        });
      else expect(evidence).toHaveProperty('reason');
    }),
);

it('verifies all branches of entered functions in isolated Rstest runs', async () =>
  temporary(async dir => {
    miniSuite(
      dir,
      `import { writeFileSync } from 'node:fs';
       import { strip, other } from './strip';
       test('selected', () => {
         writeFileSync('side-effect', '', { flag: 'wx' });
         expect(strip('xxa')).toBe('a');
       });
       test('unrelated', () => expect(other()).toBe(false));`,
    );
    const source = path.join(dir, 'strip.ts');
    writeFileSync(
      source,
      `
      export function strip(value: string) {
        if (!value) return 'empty';
        return value.replace(/^x+/, '');
      }
      export const other = () => true;
    `,
    );
    const report = JSON.parse(
      execFileSync(
        process.execPath,
        [
          path.join(modern, '../verify-unit.mjs'),
          '--source',
          source,
          '--test',
          path.join(dir, 'sample.test.js'),
          '--testNamePattern',
          '^selected$',
        ],
        { encoding: 'utf8' },
      ),
    );
    expect(report).toMatchObject({
      ok: true,
      functionsEntered: 1,
      summary: { total: 5, killed: 3, survived: 1, notExecuted: 1 },
      survivedMutants: [{ operator: 'RemoveRegexStartAnchor', hitCount: 1 }],
      notExecutedMutants: [{ before: "'empty'", hitCount: 0 }],
    });
    expect(existsSync(path.join(dir, 'side-effect'))).toBe(false);
  }));
