import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectTest, appendConfig } from './static-gate.mjs';
import { browserOptions, capture } from './browser-coverage.mjs';
import {
  discoverBrowserMutants,
  discoverMutants,
} from './coverage-mutants.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const tests = path.join(repo, 'tests');
const require = createRequire(path.join(tests, 'package.json'));
const {
  createIsolatedTestApp,
  modernBuild,
} = require('./utils/modernTestUtils');
const preload = new URL('./mutator-preload.mjs', import.meta.url).href;
const read = file => readFileSync(file, 'utf8');
const remove = file => rmSync(file, { recursive: true, force: true });

function loadBehaviors(markdown) {
  const cells = line =>
    line
      .trim()
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map(cell => cell.trim().replaceAll('\\|', '|'));
  const lines = markdown.split(/\r?\n/);
  const header = lines.findIndex(
    line =>
      cells(line).join('|') ===
      '要验证的行为|必须做到的（该干什么）|绝不能出现的（不能干什么）|适用形态',
  );
  assert.ok(header >= 0, 'Missing four-column behavior table in behaviors.md');
  const separator = cells(lines[header + 1] ?? '');
  assert.ok(
    separator.length === 4 && separator.every(cell => /^:?-{3,}:?$/.test(cell)),
    'Invalid behavior table separator',
  );
  const behaviors = new Map();
  for (const line of lines.slice(header + 2)) {
    if (!line.trim().startsWith('|')) break;
    const columns = cells(line);
    assert.ok(
      columns.length === 4 && columns.every(Boolean),
      `Invalid behavior row: ${line}`,
    );
    const [title, must, mustNot, form] = columns;
    assert.ok(!behaviors.has(title), `Duplicate behavior: ${title}`);
    behaviors.set(title, { must, mustNot, form });
  }
  return behaviors;
}

function clean(app) {
  remove(path.join(app, 'dist'));
  remove(path.join(app, 'node_modules/.modern-js'));
}

function mutationEnv(spec) {
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`]
      .filter(Boolean)
      .join(' '),
    LAYER3_MUTATION_SPEC: JSON.stringify(spec),
  };
}

function runTest(testRoot, testFile, env = {}) {
  const result = spawnSync(
    path.join(repo, 'node_modules/.bin/rstest'),
    ['run', testFile, '--retry', '0', '--reporter', 'default'],
    {
      timeout: 120_000,
      detached: process.platform !== 'win32',
      cwd: testRoot,
      env: { ...process.env, ...env, NO_COLOR: '1' },
      encoding: 'utf8',
    },
  );
  // A failed fixture assertion can bypass its server/browser teardown.
  if (process.platform !== 'win32' && result.pid) {
    try {
      process.kill(-result.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  // A runner/configuration failure with no executed tests cannot kill a mutant.
  const passed = Number(output.match(/Tests\s+(\d+) passed/)?.[1] ?? 0);
  const failed = Number(output.match(/Tests\s+(\d+) failed/)?.[1] ?? 0);
  assert.ok(
    (result.status === 0 && passed > 0) || (result.status === 1 && failed > 0),
    output,
  );
  return { passed, failed, output };
}

async function prepare(temp, binding) {
  const browser = binding.runtime === 'browser';
  const fixture = path.resolve(repo, binding.fixtureRoot ?? binding.appDir);
  const sourceApp = path.resolve(repo, binding.appDir);
  const testFile = path.resolve(repo, binding.testFile);
  assert.ok(
    fixture.startsWith(tests + path.sep) &&
      (sourceApp === fixture || sourceApp.startsWith(fixture + path.sep)) &&
      testFile.startsWith(fixture + path.sep),
    'Expected a test inside the bound fixture',
  );
  const app = path.join(temp, path.relative(repo, sourceApp));
  const testRoot = path.join(temp, 'tests');
  const parentDir = path.dirname(app);
  mkdirSync(parentDir, { recursive: true });
  for (const [source, dest] of [
    [repo, temp],
    [tests, testRoot],
  ]) {
    const modules = path.join(dest, 'node_modules');
    mkdirSync(modules);
    for (const name of readdirSync(path.join(source, 'node_modules'))) {
      // rstest and jiti write caches relative to their working directory.
      if (
        (name.startsWith('.') && name !== '.bin') ||
        (source === tests && name === 'puppeteer')
      )
        continue;
      symlinkSync(
        path.join(source, 'node_modules', name),
        path.join(modules, name),
        'dir',
      );
    }
  }
  const options = browser && (await browserOptions());
  const utils = path.join(testRoot, 'utils');
  cpSync(path.join(tests, 'utils'), utils, {
    recursive: true,
    dereference: true,
  });
  if (browser && options.pipe) {
    const file = path.join(utils, 'launchOptions.js');
    writeFileSync(
      file,
      read(file) +
        '\nObject.assign(module.exports.launchOptions, ' +
        JSON.stringify({
          headless: options.headless,
          pipe: true,
          args: options.args,
        }) +
        ');\n',
    );
  }
  const shim = path.join(testRoot, 'node_modules/puppeteer');
  mkdirSync(shim);
  cpSync(
    new URL('./puppeteer-shim.cjs', import.meta.url),
    path.join(shim, 'index.js'),
  );
  writeFileSync(
    path.join(shim, 'settings.json'),
    JSON.stringify({
      real: require.resolve('puppeteer'),
      ignoreUrls: binding.ignoreUrls ?? [],
      allowErrors: binding.allowErrors ?? [],
    }),
  );
  cpSync(
    path.join(tests, 'rstest.config.mts'),
    path.join(testRoot, 'rstest.config.mts'),
  );
  const isolated = await createIsolatedTestApp(sourceApp, { parentDir });
  renameSync(isolated.appDir, app);
  if (browser && !existsSync(path.join(sourceApp, 'node_modules'))) {
    for (const name of Object.keys(
      JSON.parse(read(path.join(app, 'package.json'))).dependencies,
    )) {
      const dest = path.join(app, 'node_modules', name);
      mkdirSync(path.dirname(dest), { recursive: true });
      symlinkSync(
        path.join(repo, 'node_modules/.pnpm/node_modules', name),
        dest,
        'dir',
      );
    }
  }
  // Restore the test sources omitted by the fixture helper, including sibling helpers.
  for (const name of ['test', 'tests']) {
    if (existsSync(path.join(fixture, name)))
      cpSync(
        path.join(fixture, name),
        path.join(temp, path.relative(repo, fixture), name),
        {
          recursive: true,
        },
      );
  }

  // Fixture-local dependency links take precedence over tests/node_modules.
  const localPuppeteer = path.join(app, 'node_modules/puppeteer');
  if (existsSync(localPuppeteer)) {
    remove(localPuppeteer);
    symlinkSync(shim, localPuppeteer, 'dir');
  }
  return {
    temp,
    app,
    testRoot,
    target: path.relative(tests, testFile),
    options,
  };
}

function validateBinding(binding) {
  const { control, matrix = [], runtime = 'node' } = binding;
  assert.ok(['node', 'browser'].includes(runtime), 'Unknown runtime');
  assert.ok(
    ['configReplace', 'routeDiff', 'none'].includes(control?.type),
    'Unknown control type',
  );
  if (control.type === 'configReplace') {
    const controlFile = control.file ?? 'modern.config.ts';
    assert.ok(
      typeof controlFile === 'string' &&
        controlFile.length > 0 &&
        !path.isAbsolute(controlFile) &&
        !controlFile.split(/[/\\]/).includes('..'),
      'Invalid control file path',
    );
    assert.ok(
      typeof control.from === 'string' &&
        control.from &&
        typeof control.to === 'string' &&
        control.to !== control.from,
      'Invalid control replacement',
    );
  }
  if (
    control.type === 'routeDiff' ||
    (runtime === 'browser' && control.type === 'configReplace')
  ) {
    const visits = control.type === 'routeDiff' ? control : binding.visits;
    assert.ok(
      runtime === 'browser' &&
        ['on', 'off'].every(
          mode =>
            typeof visits?.[mode] === 'string' && visits[mode].startsWith('/'),
        ),
      'Expected browser ON/OFF paths',
    );
    if (control.type === 'routeDiff')
      assert.notEqual(visits.on, visits.off, 'Expected different routes');
  }
  for (const patterns of [
    binding.ignoreUrls ?? [],
    binding.allowErrors ?? [],
  ]) {
    assert.ok(
      Array.isArray(patterns) &&
        patterns.every(p => typeof p === 'string' && p.length),
      'Expected nonempty safety patterns',
    );
  }
  assert.ok(
    Array.isArray(matrix) &&
      matrix.every(
        e =>
          typeof e.name === 'string' &&
          e.name.trim() &&
          typeof e.configAppend === 'string' &&
          e.configAppend.trim(),
      ),
    'Invalid matrix entry',
  );
  assert.equal(
    new Set(matrix.map(e => e.name)).size,
    matrix.length,
    'Duplicate matrix variant',
  );
}

function switchControl(app, control) {
  if (control.type !== 'configReplace') return () => {};
  const file = path.join(app, control.file ?? 'modern.config.ts');
  const original = read(file);
  assert.ok(
    original.split(control.from).length === 2,
    'Expected one control switch',
  );
  return mode =>
    writeFileSync(
      file,
      mode === 'on'
        ? original
        : original.replace(control.from, () => control.to),
    );
}

async function mutationGate(
  { temp, app, options, testRoot, target },
  binding,
  setMode,
) {
  const browser = binding.runtime === 'browser';
  const entries = {};
  for (const mode of ['on', 'off']) {
    clean(app);
    setMode(mode);
    if (browser) {
      entries[mode] = await capture(
        app,
        (binding.control.type === 'routeDiff'
          ? binding.control
          : binding.visits)[mode],
        mutationEnv({ targetRuntime: 'browser' }),
        options,
      );
      continue;
    }
    const result = await modernBuild(app, [], {
      env: { NODE_V8_COVERAGE: path.join(temp, mode) },
      rejectOnCompileError: false,
    });
    assert.equal(result.code, 0, result.stderr || result.stdout);
  }
  setMode('on');
  const mutants = browser
    ? discoverBrowserMutants(repo, entries.on, entries.off)
    : discoverMutants(repo, path.join(temp, 'on'), path.join(temp, 'off'));
  const killed = new Set();
  const survived = [];
  const markerFile = path.join(temp, 'marker.json');
  for (const mutant of mutants) {
    clean(app);
    remove(markerFile);
    const { failed } = runTest(
      testRoot,
      target,
      mutationEnv({ ...mutant, targetRuntime: binding.runtime, markerFile }),
    );
    assert.ok(existsSync(markerFile), `Mutation did not load: ${mutant.id}`);
    const marker = JSON.parse(read(markerFile));
    assert.equal(marker.filePath, mutant.filePath);
    assert.ok(marker.hitCount > 0, `Missing mutation hit: ${mutant.id}`);
    console.log(
      `${mutant.id} — hitCount=${marker.hitCount}, ${failed ? 'killed' : 'survived'}`,
    );
    if (failed) {
      killed.add(mutant.id);
      continue;
    }
    survived.push(mutant);
    const { id: mutantId, operator, filePath, line, before, after } = mutant;
    console.log(
      JSON.stringify({
        ok: false,
        gate: 'gate4-auto-mutation',
        code: 'MUTANT_SURVIVED',
        evidence: {
          mutantId,
          operator,
          targetFile: path.relative(repo, filePath),
          line,
          before,
          after,
          observed: `${binding.testFile} passed`,
        },
      }),
    );
  }
  assert.ok(
    killed.size > 0,
    gateError('NO_MUTANT_KILLED', {
      testFile: binding.testFile,
      total: mutants.length,
    }),
  );
  return `${killed.size}/${mutants.length} killed (survived: ${survived.length})`;
}

function gateError(code, evidence) {
  return Object.assign(new Error(code), { gateCode: code, evidence });
}

function guardedRun(ctx, variant) {
  const safetyFile = path.join(ctx.temp, 'safety.json');
  writeFileSync(safetyFile, '');
  const { failed, passed, output } = runTest(ctx.testRoot, ctx.target, {
    BEHAVIOR_SAFETY_FILE: safetyFile,
  });
  const evidence = { pageErrors: [], failedRequests: [], hydrationErrors: [] };
  for (const line of read(safetyFile).split('\n').filter(Boolean)) {
    const { kind, message } = JSON.parse(line);
    evidence[kind].push(message);
  }
  if (failed || Object.values(evidence).some(list => list.length)) {
    throw gateError(
      variant
        ? 'MATRIX_VARIANT_FAILED'
        : failed
          ? 'BASELINE_FAILED'
          : 'IMPLICIT_SAFETY_VIOLATION',
      { ...evidence, variant, ...(failed ? { output } : {}) },
    );
  }
  return `${passed} passed, 0 page errors, 0 failed requests, 0 hydration errors`;
}

const gates = [
  ['gate1-anti-cheat', 'Anti-Cheat', 'FORBIDDEN_TEST_PATTERN'],
  ['gate2-baseline-safety', 'Baseline (ON)', 'BASELINE_FAILED'],
  ['gate3-control-off', 'Control (OFF)', 'CONTROL_OFF_INVALID'],
  ['gate4-auto-mutation', 'Auto-Mutation', 'MUTATION_RUN_FAILED'],
  ['gate5-matrix', 'Matrix', 'MATRIX_VARIANT_FAILED'],
];

async function verify(temp, title, { must, mustNot }, binding) {
  const started = performance.now();
  const rows = [];
  let variant;
  const record = (status, detail) => {
    const index = rows.length;
    rows.push(
      `  [${status}] Gate ${index + 1} ${gates[index][1].padEnd(14)} — ${detail}`,
    );
  };
  let ok = false;
  try {
    validateBinding(binding);
    const { testFile, control } = binding;
    const violations = inspectTest(
      testFile,
      read(path.resolve(repo, testFile)),
    );
    if (violations.length)
      throw gateError(violations[0].code, { testFile, violations });
    record('PASS', '0 internal coupling, 0 .skip, 0 mocks');
    const ctx = await prepare(temp, binding);
    clean(ctx.app);
    record('PASS', guardedRun(ctx));
    const setMode = switchControl(ctx.app, control);
    if (control.type === 'configReplace') {
      setMode('off');
      clean(ctx.app);
      const { failed } = runTest(ctx.testRoot, ctx.target);
      if (!failed) throw gateError('CONTROL_OFF_PASSED', { testFile, control });
      record('PASS', `${failed} failed as expected`);
      setMode('on');
    } else record('SKIP', control.type);
    if (control.type === 'none') record('SKIP', control.type);
    else record('PASS', await mutationGate(ctx, binding, setMode));
    if (binding.matrix?.length) {
      const config = path.join(ctx.app, 'modern.config.ts');
      const original = read(config);
      for (const entry of binding.matrix) {
        variant = entry.name;
        writeFileSync(config, appendConfig(original, entry.configAppend));
        clean(ctx.app);
        guardedRun(ctx, variant);
      }
      record(
        'PASS',
        `${binding.matrix.length}/${binding.matrix.length} variants passed (${binding.matrix.map(e => e.name).join(', ')})`,
      );
    } else record('SKIP', 'none configured');
    ok = true;
  } catch (error) {
    const [gate, , fallback] = gates[rows.length];
    const code = error.gateCode ?? fallback;
    console.error(
      JSON.stringify({
        ok: false,
        gate,
        code,
        evidence: error.evidence ?? {
          testFile: binding.testFile,
          variant,
          message: error.message,
        },
      }),
    );
    record('FAIL', code);
    process.exitCode = 1;
  } finally {
    console.log(`Verification Receipt — ${title}
  Must:    ${must}
  MustNot: ${mustNot}（+ 全局零异常/零4xx5xx/零Hydration守卫）
  Test:    ${binding.testFile}

${rows.join('\n')}

Result: ${ok ? 'VERIFIED' : 'FAILED'} (${((performance.now() - started) / 1000).toFixed(1)}s)`);
  }
}

const behaviors = loadBehaviors(
  read(new URL('./behaviors.md', import.meta.url)),
);
const bindings = Object.entries(
  JSON.parse(read(new URL('./bindings.json', import.meta.url))),
);
assert.ok(bindings.length, 'No behavior bindings');
for (const [title] of bindings)
  assert.ok(
    behaviors.has(title),
    `Behavior missing from behaviors.md: ${title}`,
  );
for (const title of behaviors.keys())
  assert.ok(
    bindings.some(([key]) => key === title),
    `Missing binding: ${title}`,
  );
const args = process.argv.slice(2);
assert.ok(
  !args.length || (args.length === 2 && args[0] === '--behavior' && args[1]),
  'Usage: verify.mjs [--behavior substring]',
);
const selected = bindings.filter(([title]) => title.includes(args[1] ?? ''));
assert.ok(selected.length, 'No matching behavior');
for (const [title, binding] of selected) {
  const temp = mkdtempSync(path.join(tmpdir(), 'behavior-verifier-'));
  try {
    await verify(temp, title, behaviors.get(title), binding);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    remove(temp);
  }
}
