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
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, rs } from '@rstest/core';
import {
  discoverMutants,
  readScriptCoverage,
} from '../core/coverage-mutants.mjs';
import { readHitCount, realPath } from '../core/mutation-runtime.mjs';
import { compareExample } from '../core/counterexample.mjs';
import { applyExample } from './patch.mjs';
import { ModernHostAdapter } from './adapter.mjs';
import {
  incompleteNodeBundleCoverage,
  prepareNodeBundleCoverage,
} from './node-coverage.mjs';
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
it('records object spreads in a registered Node loader during discovery', async () =>
  temporary(async dir => {
    writeFileSync(
      path.join(dir, 'hook.mjs'),
      `
        export function resolve(specifier, context, nextResolve) {
          if (specifier !== 'virtual:answer') return nextResolve(specifier, context);
          const options = { shortCircuit: true };
          return { ...options, url: 'data:text/javascript,export default 42' };
        }
      `,
    );
    writeFileSync(
      path.join(dir, 'main.mjs'),
      `
        import { register } from 'node:module';
        register('./hook.mjs', import.meta.url);
        console.log('answer:', (await import('virtual:answer')).default);
      `,
    );
    const res = await probe(dir, 'mutator-preload.mjs', ['main.mjs'], {
      LAYER3_MUTATION_SPEC: JSON.stringify({
        targetRuntime: 'node',
        packages: realPath(dir) + path.sep,
        spreadDir: dir,
      }),
    });
    expect(res.code, res.output).toBe(0);
    expect(res.output).toContain('answer: 42');
    const logs = readdirSync(dir).filter(name => name.endsWith('.spreads'));
    expect(logs).toHaveLength(1);
    const [[file], keys] = JSON.parse(read(path.join(dir, logs[0])));
    expect(file).toBe(path.join(realPath(dir), 'hook.mjs'));
    expect(keys).toEqual(['shortCircuit']);
  }));
it('counts executions inside a registered Node loader, including loaded-only and interrupted runs', async () =>
  temporary(async dir => {
    const filePath = path.join(dir, 'hook.mjs');
    const source = `
      export function evaluate() { return 123; }
      export function resolve(specifier, context, nextResolve) {
        if (!specifier.startsWith('verifier-hit:')) return nextResolve(specifier, context);
        const count = Number(specifier.slice('verifier-hit:'.length));
        const values = Array.from({ length: count }, () => evaluate());
        return {
          url: 'data:text/javascript,export default ' + encodeURIComponent(JSON.stringify(values)),
          shortCircuit: true,
        };
      }
    `;
    writeFileSync(filePath, source);
    const start = source.indexOf('123');
    for (const [loaderCalls, mainCalls, terminate] of [
      [0, 0, false],
      [1, 0, false],
      [1301, 0, false],
      [21, 0, true],
      [1301, 1301, false],
    ]) {
      const loadedFile = path.join(dir, `loaded-${loaderCalls}-${mainCalls}`);
      const markerFile = path.join(dir, `hits-${loaderCalls}-${mainCalls}`);
      const spec = {
        filePath,
        loadedFile,
        markerFile,
        before: '123',
        after: '42',
        start,
        end: start + 3,
        targetRuntime: 'node',
      };
      writeFileSync(
        path.join(dir, 'main.mjs'),
        `
          import { register } from 'node:module';
          register('./hook.mjs', import.meta.url);
          const loader = ${loaderCalls} ? import('verifier-hit:${loaderCalls}') : null;
          async function runInMain() {
            if (!${mainCalls}) return;
            const { evaluate } = await import('./hook.mjs');
            for (let i = 0; i < ${mainCalls}; i++) {
              if (i % 128 === 0) await new Promise(resolve => setImmediate(resolve));
              if (evaluate() !== 42) throw new Error('main module not transformed');
            }
          }
          const [loaded] = await Promise.all([loader, runInMain()]);
          const values = loaded?.default ?? [];
          if (values.length !== ${loaderCalls} || values.some(value => value !== 42)) {
            throw new Error('loader module not transformed');
          }
          console.log('verified values: ' + values.length);
          ${terminate ? wait : ''}
        `,
      );
      const res = await probe(
        dir,
        'mutator-preload.mjs',
        ['main.mjs'],
        { LAYER3_MUTATION_SPEC: JSON.stringify(spec) },
        terminate,
      );
      if (terminate) expect(res.signal, res.output).toBe('SIGTERM');
      else expect(res.code, res.output).toBe(0);
      expect(res.output).toContain(`verified values: ${loaderCalls}`);
      expect(existsSync(loadedFile)).toBe(true);
      expect(readHitCount(markerFile, 'loader-process-probe')).toBe(
        loaderCalls + mainCalls,
      );
    }
  }));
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
    for (const mode of ['on', 'off']) {
      await build('cjs/createBuilder.js', spec);
      const coverage = path.join(dir, mode);
      const bundlePath = path.join(realPath(dir), bundle);
      expect(existsSync(`${bundlePath}.map`)).toBe(true);
      mkdirSync(coverage);
      const capture = prepareNodeBundleCoverage(coverage, {
        app: dir,
        testRoot: dir,
      });
      const output = await run([bundle, mode], spec, {
        ...capture.env,
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(modern, 'coverage-preload.mjs')).href}`,
      });
      expect(output.includes('enabled')).toBe(mode === 'on');
      const scripts = readdirSync(coverage)
        .filter(f => f.endsWith('.json'))
        .flatMap(f => JSON.parse(read(path.join(coverage, f))).result);
      const executed = scripts.find(
        s => s.url === pathToFileURL(bundlePath).href,
      );
      expect(executed?.functions[0].ranges[0].count).toBeGreaterThan(0);
      rmSync(path.join(dir, 'dist'), { recursive: true });
      expect(existsSync(bundlePath)).toBe(false);
      expect(existsSync(`${bundlePath}.map`)).toBe(false);
      const captured = capture.collect(inScope);
      expect(captured.gaps).toEqual([]);
      entries[mode] = captured.entries;
    }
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
it('keeps query, reload, worker, and child source maps tied to the V8 script that ran', async () =>
  temporary(async dir => {
    const app = path.join(realPath(dir), 'app');
    const coverage = path.join(dir, 'coverage');
    mkdirSync(app);
    mkdirSync(coverage);
    const esm =
      'function run() { return "A😀"; }\nexport default run();\n//# sourceMappingURL=bundle.mjs.map';
    const cjs =
      '#!/usr/bin/env node\nfunction run() { return "A😀"; }\nmodule.exports = run();\n//# sourceMappingURL=bundle.cjs.map';
    const map = version =>
      JSON.stringify({
        version: 3,
        sources: [`${version}.js`],
        names: [],
        mappings: 'AAAA',
      });
    writeFileSync(path.join(app, 'bundle.mjs'), esm);
    writeFileSync(path.join(app, 'bundle.cjs'), cjs);
    writeFileSync(path.join(app, 'bundle.mjs.map'), map('esm-first'));
    writeFileSync(path.join(app, 'bundle.cjs.map'), map('cjs-first'));
    writeFileSync(
      path.join(dir, 'worker.mjs'),
      `
      import assert from 'node:assert/strict';
      assert.equal((await import('./app/bundle.mjs?t=1')).default, 'A😀');
    `,
    );
    writeFileSync(
      path.join(dir, 'main.mjs'),
      `
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { createRequire } from 'node:module';
      import { Worker } from 'node:worker_threads';
      const require = createRequire(import.meta.url);
      assert.equal(require('./app/bundle.cjs'), 'A😀');
      delete require.cache[require.resolve('./app/bundle.cjs')];
      writeFileSync('app/bundle.cjs', ${JSON.stringify(cjs.replace('A😀', 'B😀'))});
      writeFileSync('app/bundle.cjs.map', ${JSON.stringify(map('cjs-reloaded'))});
      assert.equal((await import('./app/bundle.cjs?reload')).default, 'B😀');
      assert.equal((await import('./app/bundle.mjs?t=1')).default, 'A😀');
      writeFileSync('app/bundle.mjs.map', ${JSON.stringify(map('esm-second'))});
      assert.equal((await import('./app/bundle.mjs?t=2')).default, 'A😀');
      const worker = () => new Promise((resolve, reject) => {
        const child = new Worker(new URL('./worker.mjs', import.meta.url));
        child.on('error', reject);
        child.on('exit', code => { assert.equal(code, 0); resolve(); });
      });
      await worker();
      writeFileSync('app/bundle.mjs.map', ${JSON.stringify(map('worker-two'))});
      await worker();
      writeFileSync('app/bundle.mjs.map', ${JSON.stringify(map('child'))});
      const child = spawnSync(process.execPath, [...process.execArgv, 'worker.mjs'], { stdio: 'inherit' });
      assert.equal(child.status, 0);
      ${wait}
    `,
    );
    const capture = prepareNodeBundleCoverage(coverage, { app, testRoot: app });
    const res = await probe(
      dir,
      'coverage-preload.mjs',
      ['main.mjs'],
      {
        ...capture.env,
        LAYER3_MUTATION_SPEC: JSON.stringify({ targetRuntime: 'node' }),
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(modern, 'mutator-preload.mjs')).href}`,
      },
      true,
    );
    expect(res.code, res.output).toBe(0);
    rmSync(app, { recursive: true });
    const { entries, gaps } = capture.collect(() => false);
    expect(gaps).toEqual([]);
    expect(
      entries
        .map(({ text, map, rawScriptCoverage: { url, functions } }) => {
          const range = functions.find(f => f.functionName === 'run')
            ?.ranges[0];
          expect(range?.count).toBe(1);
          return [
            url.slice(url.lastIndexOf('/') + 1),
            map.sources[0],
            text.slice(range.startOffset, range.endOffset),
          ];
        })
        .sort(),
    ).toEqual([
      ['bundle.cjs', 'cjs-first.js', 'function run() { return "A😀"; }'],
      ['bundle.cjs', 'cjs-reloaded.js', 'function run() { return "B😀"; }'],
      ['bundle.mjs?t=1', 'child.js', 'function run() { return "A😀"; }'],
      ['bundle.mjs?t=1', 'esm-first.js', 'function run() { return "A😀"; }'],
      ['bundle.mjs?t=1', 'esm-second.js', 'function run() { return "A😀"; }'],
      ['bundle.mjs?t=1', 'worker-two.js', 'function run() { return "A😀"; }'],
      ['bundle.mjs?t=2', 'esm-second.js', 'function run() { return "A😀"; }'],
    ]);
    // The two explicitly versioned URLs can have distinct maps for identical
    // code. Compare only the parent versions here, not the worker rebuilds.
    const versions = entries.filter(
      entry =>
        entry.map.sources[0] === 'esm-first.js' ||
        entry.rawScriptCoverage.url.endsWith('?t=2'),
    );
    expect(versions).toHaveLength(2);
    const observed = { entries: versions, gaps: [], unmapped: [] };
    expect(
      incompleteNodeBundleCoverage({ on: observed, off: observed }),
    ).toEqual({ on: [], off: [] });
  }));

it('does not use a later external map for a script loaded before the observer', async () =>
  temporary(async dir => {
    const app = path.join(dir, 'app');
    const coverage = path.join(dir, 'coverage');
    mkdirSync(app);
    mkdirSync(coverage);
    const map = version =>
      JSON.stringify({
        version: 3,
        names: [],
        sources: [`${version}.js`],
        mappings: 'AAAA',
      });
    writeFileSync(
      path.join(app, 'bundle.cjs'),
      'module.exports = () => 123;\n//# sourceMappingURL=bundle.cjs.map',
    );
    writeFileSync(path.join(app, 'bundle.cjs.map'), map('first'));
    writeFileSync(
      path.join(dir, 'first.cjs'),
      `
      if (require('./app/bundle.cjs')() !== 123) throw new Error('did not run');
      require('node:fs').writeFileSync('app/bundle.cjs.map', ${JSON.stringify(map('replacement'))});
    `,
    );
    writeFileSync(path.join(dir, 'main.cjs'), '');
    const capture = prepareNodeBundleCoverage(coverage, { app, testRoot: app });
    const res = await probe(
      dir,
      'coverage-preload.mjs',
      ['--require', './first.cjs', 'main.cjs'],
      capture.env,
    );
    expect(res.code, res.output).toBe(0);
    expect(
      [...readScriptCoverage(coverage)].some(
        s =>
          s.url.endsWith('/bundle.cjs') && s.functions[0].ranges[0].count > 0,
      ),
    ).toBe(true);
    const { entries, gaps } = capture.collect(() => false);
    expect(entries).toEqual([]);
    expect(gaps).toEqual([
      expect.stringMatching(/bundle\.cjs.*compiled before capture/),
    ]);
  }));

it('retains only provably local maps for the exact generated script', async () =>
  temporary(async dir => {
    const app = path.join(dir, 'app');
    const coverage = path.join(dir, 'coverage');
    mkdirSync(app);
    mkdirSync(coverage);
    const json = JSON.stringify({
      version: 3,
      names: [],
      sources: ['real.js'],
      mappings: 'AAAA',
    });
    const inline = Buffer.from(json).toString('base64');
    const body = 'module.exports = () => 123;';
    for (const [file, suffix] of Object.entries({
      'inline.cjs': `\n//# sourceMappingURL=data:application/json;base64,${inline}`,
      'sibling.cjs': '',
      'plain.cjs': '\nconst text = `\n//# sourceMappingURL=not-a-directive\n`;',
      'external.cjs': '\n//# sourceMappingURL=local%20map.json',
      'embedded.cjs': ' //# sourceMappingURL=inside-link.map',
      'stale.cjs': '\n//# sourceMappingURL=local%20map.json',
      'symlink-map.cjs': '\n//# sourceMappingURL=linked.map',
      'remote-map.cjs': '\n//# sourceMappingURL=https://example.invalid/map',
    }))
      writeFileSync(path.join(app, file), body + suffix);
    writeFileSync(path.join(app, 'sibling.cjs.map'), json);
    writeFileSync(path.join(app, 'local map.json'), json);
    mkdirSync(path.join(app, 'maps'));
    writeFileSync(path.join(app, 'maps', 'actual.map'), json);
    symlinkSync(
      path.join(app, 'maps', 'actual.map'),
      path.join(app, 'inside-link.map'),
      'file',
    );
    symlinkSync(
      path.join(app, 'sibling.cjs'),
      path.join(dir, 'alias.cjs'),
      'file',
    );
    symlinkSync(
      path.join(app, 'sibling.cjs.map'),
      path.join(dir, 'alias.cjs.map'),
      'file',
    );
    writeFileSync(
      path.join(dir, 'outside.map'),
      json.replace('real.js', 'outside.js'),
    );
    writeFileSync(
      path.join(dir, 'outside.cjs'),
      `${body}\n//# sourceMappingURL=data:application/json;base64,${inline}`,
    );
    symlinkSync(
      path.join(dir, 'outside.map'),
      path.join(app, 'linked.map'),
      'file',
    );
    symlinkSync(
      path.join(dir, 'outside.cjs'),
      path.join(app, 'linked.cjs'),
      'file',
    );
    writeFileSync(
      path.join(dir, 'main.cjs'),
      `
      const assert = require('node:assert/strict');
      const Module = require('node:module');
      const compile = Module.prototype._compile;
      Module.prototype._compile = function (text, file, ...args) {
        return compile.call(this, file.endsWith('stale.cjs') ? text.replace('123', '456') : text, file, ...args);
      };
      for (const file of ['inline', 'sibling', 'plain', 'external', 'embedded', 'linked', 'symlink-map', 'remote-map']) {
        assert.equal(require('./app/' + file + '.cjs')(), 123);
      }
      assert.equal(require('./alias.cjs')(), 123);
      assert.equal(require('./app/stale.cjs')(), 456);
    `,
    );
    const capture = prepareNodeBundleCoverage(coverage, { app, testRoot: app });
    const res = await probe(
      dir,
      'coverage-preload.mjs',
      ['--preserve-symlinks', 'main.cjs'],
      capture.env,
    );
    expect(res.code, res.output).toBe(0);
    const { entries, gaps } = capture.collect(() => false);
    expect(entries.map(entry => path.basename(entry.mapPath)).sort()).toEqual([
      'alias.cjs.map',
      'inline.cjs',
      'inside-link.map',
      'local map.json',
      'sibling.cjs.map',
    ]);
    const embedded = entries.find(entry =>
      entry.rawScriptCoverage.url.endsWith('/embedded.cjs'),
    );
    expect(embedded?.mapPath).toBe(path.join(realPath(app), 'inside-link.map'));
    expect(gaps).toHaveLength(3);
    expect(gaps).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /stale\.cjs.*external map without matching generated file/,
        ),
        expect.stringMatching(/symlink-map\.cjs.*out-of-scope map/),
        expect.stringMatching(/remote-map\.cjs.*non-local map/),
      ]),
    );
    const snapshots = path.join(coverage, 'node-bundles');
    const records = readdirSync(snapshots)
      .map(name => read(path.join(snapshots, name)))
      .join('\n');
    expect(records).not.toContain('outside.js');
    expect(records).not.toContain('outside.cjs');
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
it.each([
  'none',
  'record',
  'worker',
  'map',
  'isolated-map',
  'mode-map',
  'fixed-on-map',
  'hashed-map',
  'hashed-complete',
  'map-conflict',
])(
  'joins captured bundles in the Node adapter and does not substitute zero for missing %s evidence',
  async missing =>
    temporary(async dir => {
      const temp = path.join(dir, 'run');
      const testRoot = path.join(dir, 'tests');
      const app = path.join(testRoot, 'app');
      const snapshot = path.join(dir, 'snapshot');
      for (const folder of [temp, testRoot, app, snapshot]) mkdirSync(folder);
      const file = path.join(
        repo,
        'packages/toolkit/utils/dist/cjs/cli/ensure.js',
      );
      const text = read(file);
      const names = missing.startsWith('hashed-')
        ? { on: 'page.6eae8c64.cjs', off: 'page.1ee6dc84.cjs' }
        : { on: 'bundle.cjs', off: 'bundle.cjs' };
      const complete = missing === 'none' || missing === 'hashed-complete';
      // Identity map on every generated column, including the one-line return.
      const require = createRequire(path.join(repo, 'package.json'));
      const { TraceMap, encodedMappings } = createRequire(
        require.resolve('@babel/core'),
      )('@jridgewell/trace-mapping');
      const map = {
        version: 3,
        names: [],
        sources: [file],
        sourcesContent: [text],
        mappings: text
          .split('\n')
          .map((line, i) =>
            Array.from({ length: line.length }, (_, col) => [col, 0, i, col]),
          ),
      };
      map.mappings = encodedMappings(new TraceMap(map));
      const other = path.join(
        repo,
        'packages/toolkit/utils/dist/cjs/universal/path.js',
      );
      const replacementMap = JSON.stringify({
        ...map,
        sources: [other],
        sourcesContent: [read(other)],
      });
      const replaceMapAtLoad = `
        const { registerHooks } = require('node:module');
        registerHooks({ load(url, context, nextLoad) {
          const result = nextLoad(url, context);
          if (url.endsWith('/bundle.cjs')) {
            const fs = require('node:fs');
            fs.writeFileSync('output/temp.map', ${JSON.stringify(replacementMap)});
            fs.renameSync('output/temp.map', 'output/bundle.cjs.map');
          }
          return result;
        } });
      `;
      miniSuite(
        testRoot,
        `
      import { spawnSync } from 'node:child_process';
      import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
      import path from 'node:path';
      test('serves the same value', () => {
        const mode = readFileSync('app/mode', 'utf8');
        const scenario = ${JSON.stringify(missing)};
        const missing = mode === 'off' && scenario;
        const isolated = scenario === 'isolated-map' || scenario === 'none';
        const names = ${JSON.stringify(names)};
        const perMode = scenario === 'mode-map';
        let root = '.';
        if (isolated) root = mkdtempSync('.isolated-demo-');
        if (perMode) root = mode;
        if (scenario === 'fixed-on-map') {
          mkdirSync('on', { recursive: true });
          root = mkdtempSync('on/isolated-dev-server-');
        }
        const output = path.join(root, 'output');
        mkdirSync(output, { recursive: true });
        const name = names[mode];
        const bundle = path.join(output, name);
        const comment = root !== '.' || names.on !== names.off ? '// ' + mode : '';
        writeFileSync(bundle, ${JSON.stringify(text)} + comment);
        if (!missing || !(missing === 'map' || missing.endsWith('-map')))
          writeFileSync(bundle + '.map', ${JSON.stringify(JSON.stringify(map))});
        const source = (missing === 'map-conflict' ? ${JSON.stringify(replaceMapAtLoad)} : '') +
          "const {ensureArray} = require('./" + name + "'); console.log(JSON.stringify(ensureArray(" +
          (missing && ${complete} ? '17' : '[17]') + ')));';
        writeFileSync(path.join(output, 'worker.cjs'), source);
        writeFileSync(path.join(output, 'main.cjs'), \`new (require('node:worker_threads').Worker)('./output/worker.cjs', {
          env: { ...process.env, BEHAVIOR_NODE_BUNDLE_CAPTURE: \${JSON.stringify(
            missing === 'worker' ? '' : process.env.BEHAVIOR_NODE_BUNDLE_CAPTURE,
          )} },
        });\`);
        const child = spawnSync(process.execPath, ['output/main.cjs'], { cwd: root, encoding: 'utf8' });
        expect(child.status, child.stderr).toBe(0);
        expect(child.stdout.trim()).toBe('[17]');
        // A different app or a sibling entry without a map must not
        // suppress a real branch difference in the complete pair.
        if (missing && ${complete}) {
          const sibling = scenario === 'hashed-complete';
          const other = sibling ? root : mkdtempSync('.isolated-other-');
          const script = sibling ? 'output/other.1234abcd.cjs' : 'output/bundle.cjs';
          if (!sibling) mkdirSync(path.join(other, 'output'));
          writeFileSync(path.join(other, script), 'console.log(17)');
          const plain = spawnSync(process.execPath, [script], { cwd: other, encoding: 'utf8' });
          expect(plain.stdout.trim()).toBe('17');
          if (!sibling) rmSync(other, { recursive: true });
        }
        if (missing === 'record') {
          const { dir } = JSON.parse(process.env.BEHAVIOR_NODE_BUNDLE_CAPTURE);
          const records = readdirSync(dir).filter(name => name.startsWith(child.pid + '-'));
          const bundle = records.find(name => JSON.parse(readFileSync(path.join(dir, name), 'utf8')).url.endsWith('/bundle.cjs'));
          expect(bundle).toBeDefined();
          rmSync(path.join(dir, bundle));
        }
        rmSync(root === '.' ? output : root, { recursive: true });
      });
    `,
      );
      const warn = rs.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const mutants = await new ModernHostAdapter().discoverMutants(
          { temp, testRoot, app, snapshot, target: 'sample.test.js' },
          { modern: { testFile: 'sample.test.js' } },
          {
            type: 'configReplace',
            setMode: mode => writeFileSync(path.join(app, 'mode'), mode),
          },
        );
        if (complete) {
          expect(
            mutants.some(
              m => m.filePath === file && m.before.startsWith('Array.isArray('),
            ),
          ).toBe(true);
          expect(warn).not.toHaveBeenCalled();
        } else {
          const observedRanges = mode =>
            [...readScriptCoverage(path.join(temp, mode))]
              .find(script => script.url.endsWith('/output/' + names[mode]))
              ?.functions.find(fn => fn.functionName === 'ensureArray')?.ranges;
          expect(observedRanges('on')?.[0].count).toBe(1);
          expect(observedRanges('off')).toEqual(observedRanges('on'));
          expect(mutants).toEqual([]);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('OFF has'));
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('/output/' + names.off),
          );
          if (missing === 'map-conflict')
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining(
                'conflicting source maps for identical compiled bytes',
              ),
            );
        }
      } finally {
        warn.mockRestore();
      }
    }),
);

it('does not inherit the Node snapshot switch in other Rstest runs', async () =>
  temporary(async dir => {
    miniSuite(
      dir,
      `test('isolated', () => expect(process.env.BEHAVIOR_NODE_BUNDLE_CAPTURE).toBeUndefined())`,
    );
    rs.stubEnv('BEHAVIOR_NODE_BUNDLE_CAPTURE', 'only-for-discovery');
    try {
      expect(await runTest(dir, 'sample.test.js')).toMatchObject({
        passed: 1,
        failed: 0,
      });
    } finally {
      rs.unstubAllEnvs();
    }
  }));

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

it('applies a counterexample only to existing application sources', async () =>
  temporary(dir => {
    const modern = { appDir: 'tests/app', testFile: 'tests/app/check.ts' };
    const patch = name =>
      `--- a/${name}\n+++ b/${name}\n@@ -1,3 +1,3 @@\n start\n-before\n+after\n end\n`;
    const original = 'start\nbefore\nend\n';
    for (const name of [
      'tests/app/check.ts',
      'tests/app/tests/helper.ts',
      'tests/app/src/file.spec.ts',
      'tests/app/.env',
      'tests/app/package.json',
      'tests/app/node_modules/dep/a.js',
      'tests/other/src/app.ts',
      'packages/a.js',
    ]) {
      const file = path.join(dir, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, original);
      expect(() => applyExample(dir, modern, patch(name))).toThrow();
      expect(read(file)).toBe(original);
    }
    symlinkSync(
      path.join(dir, 'packages'),
      path.join(dir, 'tests/app/link'),
      'junction',
    );
    expect(() =>
      applyExample(dir, modern, patch('tests/app/link/a.js')),
    ).toThrow();
    expect(read(path.join(dir, 'packages/a.js'))).toBe(original);
    const name = 'tests/app/src/file.ts';
    const file = path.join(dir, name);
    writeFileSync(file, original);
    expect(() =>
      applyExample(dir, modern, patch(name) + patch('tests/app/check.ts')),
    ).toThrow();
    expect(read(file)).toBe(original);
    expect(() =>
      applyExample(dir, modern, patch(name).replace('+after', '+before')),
    ).toThrow();
    expect(() =>
      applyExample(
        dir,
        modern,
        `diff --git a/${name} b/${name}\nold mode 100644\nnew mode 100755\n${patch(name)}`,
      ),
    ).toThrow();
    expect(applyExample(dir, modern, patch(name))).toEqual([name]);
    expect(read(file)).toBe('start\nafter\nend\n');
    expect(() => applyExample(dir, modern, patch(name))).toThrow();
    expect(readdirSync(dir).sort()).toEqual(['packages', 'tests']);
  }));

it('distinguishes a surviving example from a failed assertion and a broken experiment', async () =>
  temporary(async dir => {
    miniSuite(
      dir,
      `describe('screen', () => {
      test('title', () => {
        if (process.env.EXAMPLE === 'broken') throw new Error('setup failed');
        expect(process.env.EXAMPLE).not.toBe('hidden');
      });
    });`,
    );
    const observe = async value => {
      const { passed, failed, evidence } = await runTest(
        dir,
        'sample.test.js',
        {
          BEHAVIOR_COUNTEREXAMPLE: '1',
          EXAMPLE: value,
        },
      );
      return { passed, failed, ...evidence };
    };
    const baseline = await observe('visible');
    const compare = example =>
      compareExample(async patched => (patched ? example : baseline));
    expect((await compare(baseline)).status).toBe('SURVIVED');
    expect((await compare({ ...baseline, cases: [] })).status).toBe('INVALID');
    expect(
      (
        await compare({
          ...baseline,
          cases: [{ ...baseline.cases[0], name: 'different' }],
        })
      ).status,
    ).toBe('INVALID');
    expect(
      (await compare({ ...baseline, problem: 'build error' })).status,
    ).toBe('INVALID');
    const hidden = await observe('hidden');
    expect(await compare(hidden)).toMatchObject({
      status: 'TEST_FAILED',
      counterexample: {
        cases: [
          { name: 'screen > title', errors: [{ name: 'AssertionError' }] },
        ],
      },
    });
    expect((await compare(await observe('broken'))).status).toBe('INVALID');
    const badBaseline = await compareExample(patched => {
      expect(patched).toBe(false);
      return hidden;
    });
    expect(badBaseline.status).toBe('BASELINE_FAILED');
  }));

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
