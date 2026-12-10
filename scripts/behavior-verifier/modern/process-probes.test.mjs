import { spawn } from 'node:child_process';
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
import { readHitCount } from '../core/mutation-runtime.mjs';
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
