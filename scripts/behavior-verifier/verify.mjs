import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { inspectTest, appendConfig } from './static-gate.mjs';
import { browserOptions, capture } from './browser-coverage.mjs';
import {
  discoverBrowserMutants,
  discoverMutants,
} from './coverage-mutants.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const tests = path.join(repo, 'tests');
const require = createRequire(path.join(tests, 'package.json'));
const { createIsolatedTestApp } = require('./utils/modernTestUtils');
const preload = new URL('./mutator-preload.mjs', import.meta.url).href;
const coveragePreload = new URL('./coverage-preload.mjs', import.meta.url).href;
const read = file => readFileSync(file, 'utf8');
const remove = file => rmSync(file, { recursive: true, force: true });
const mutationTimeouts = {
  BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS: '5000',
  BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS: '15000',
  BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS: '3000',
};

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

function resetApp(app, snapshot) {
  remove(path.join(app, 'node_modules/.modern-js'));
  remove(path.join(app, 'node_modules/.cache'));
  for (const entry of readdirSync(app)) {
    if (entry === 'node_modules') continue;
    remove(path.join(app, entry));
  }
  for (const entry of readdirSync(snapshot)) {
    cpSync(path.join(snapshot, entry), path.join(app, entry), {
      recursive: true,
    });
  }
}

function mutationEnv(spec) {
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`]
      .filter(Boolean)
      .join(' '),
    LAYER3_MUTATION_SPEC: JSON.stringify(spec),
  };
}

async function stopTestProcesses(child, timedOut) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (timedOut) child.kill('SIGKILL');
    return;
  }
  // Give coverage-preload time to flush V8 data before escalating.
  try {
    process.kill(-child.pid, 'SIGTERM');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      await delay(50);
      process.kill(-child.pid, 0);
    }
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}

async function runTest(
  testRoot,
  testFile,
  env = {},
  testNamePattern,
  bail = false,
) {
  const args = ['run', testFile, '--retry', '0', '--reporter', 'default'];
  if (testNamePattern) args.push('--testNamePattern', testNamePattern);
  if (bail) args.push('--bail', '1');
  const child = spawn(path.join(repo, 'node_modules/.bin/rstest'), args, {
    detached: process.platform !== 'win32',
    cwd: testRoot,
    env: {
      ...process.env,
      LAYER3_MUTATION_SPEC: undefined,
      BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS: undefined,
      BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS: undefined,
      BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS: undefined,
      ...env,
      NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
  const closed = new Promise(resolve => child.once('close', resolve));
  let timer;
  let timedOut = false;
  let status;
  try {
    status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`rstest timed out after 120000 ms: ${testFile}`));
      }, 120_000);
    });
  } finally {
    clearTimeout(timer);
    // Descendants can hold the pipes open after rstest exits. Signal them first.
    await stopTestProcesses(child, timedOut);
    // A descendant outside our process group may still hold an inherited FD.
    const drainTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, 2000);
    try {
      await closed;
    } finally {
      clearTimeout(drainTimer);
    }
  }
  const output = stdout + stderr;
  // A runner/configuration failure with no executed tests cannot kill a mutant.
  const summary = output.match(/^\s*Tests\s+(.+)$/m)?.[1] ?? '';
  const fileSummary = output.match(/^\s*Test Files\s+(.+)$/m)?.[1] ?? '';
  const passed = Number(summary.match(/\b(\d+)\s+passed\b/)?.[1] ?? 0);
  const failedTests = Number(summary.match(/\b(\d+)\s+failed\b/)?.[1] ?? 0);
  const failedFiles = Number(fileSummary.match(/\b(\d+)\s+failed\b/)?.[1] ?? 0);
  const failed =
    failedTests ||
    (failedFiles && output.includes('Summary of all failing tests:')
      ? failedFiles
      : 0);
  assert.ok(
    (status === 0 && passed > 0) || (status === 1 && failed > 0),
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
  const snapshot = path.join(temp, 'app-snapshot');
  mkdirSync(snapshot);
  for (const entry of readdirSync(app)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    cpSync(path.join(app, entry), path.join(snapshot, entry), {
      recursive: true,
    });
  }
  return {
    temp,
    app,
    snapshot,
    testRoot,
    target: path.relative(tests, testFile),
    testNamePattern: binding.testNamePattern,
    options,
  };
}

function isSafeRelativePath(file) {
  return (
    typeof file === 'string' &&
    file.length > 0 &&
    !path.isAbsolute(file) &&
    !file.split(/[/\\]/).includes('..')
  );
}

function validateBinding(binding) {
  const { control, matrix = [], runtime = 'node' } = binding;
  assert.ok(['node', 'browser'].includes(runtime), 'Unknown runtime');
  assert.equal(
    binding.visits,
    undefined,
    'visits is not supported. Use control.on/off for routeDiff only',
  );
  if (binding.configFile !== undefined) {
    assert.ok(isSafeRelativePath(binding.configFile), 'Invalid configFile');
  }
  if (binding.testNamePattern !== undefined) {
    assert.ok(
      typeof binding.testNamePattern === 'string' &&
        binding.testNamePattern.length > 0,
      'Invalid testNamePattern',
    );
    new RegExp(binding.testNamePattern);
  }
  assert.ok(
    ['configReplace', 'removeFile', 'routeDiff', 'none'].includes(
      control?.type,
    ),
    'Unknown control type',
  );
  if (control.type === 'configReplace') {
    const controlFile =
      control.file ?? binding.configFile ?? 'modern.config.ts';
    assert.ok(isSafeRelativePath(controlFile), 'Invalid control file path');
    assert.ok(
      typeof control.from === 'string' &&
        control.from &&
        typeof control.to === 'string' &&
        control.to !== control.from,
      'Invalid control replacement',
    );
  }
  if (control.type === 'removeFile') {
    assert.ok(isSafeRelativePath(control.file), 'Invalid removeFile path');
  }
  if (control.type === 'routeDiff') {
    assert.ok(
      runtime === 'browser' &&
        ['on', 'off'].every(
          mode =>
            typeof control[mode] === 'string' && control[mode].startsWith('/'),
        ),
      'Expected browser ON/OFF paths',
    );
    assert.notEqual(control.on, control.off, 'Expected different routes');
  }
  assert.equal(
    binding.mutationPackages,
    undefined,
    'mutationPackages is not supported. Gate 4 only mutates repository packages/',
  );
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

function switchControl(app, control, configFile = 'modern.config.ts') {
  if (control.type === 'removeFile') {
    const file = path.join(app, control.file);
    assert.ok(existsSync(file), `Missing control file: ${control.file}`);
    const backup = readFileSync(file);
    return mode => {
      if (mode === 'on') writeFileSync(file, backup);
      else remove(file);
    };
  }
  if (control.type !== 'configReplace') return () => {};
  const file = path.join(app, control.file ?? configFile);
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

function checkControlBuild(dir, { testFile, control }) {
  for (const name of readdirSync(dir).sort()) {
    if (!/^modern-(build|dev)-\d+\.log$/.test(name)) continue;
    const lines = stripVTControlCharacters(read(path.join(dir, name)))
      .split(/\r?\n/)
      .map(line => line.trim());
    const failure = lines.find(
      line =>
        /^error\s+(?:build failed in\b|build errors?:|(?:typescript )?compilation failed\b)/i.test(
          line,
        ) ||
        /^(?:error\s+)?compile errors?\b/i.test(line) ||
        /^modern build exited with code [1-9]\d*$/.test(line),
    );
    if (failure) {
      const detail = lines.find(line => /^[×✖]\s+\S/.test(line));
      throw gateError('CONTROL_OFF_UNBUILDABLE', {
        testFile,
        control,
        message: [failure, detail].filter(Boolean).join('\n').slice(0, 600),
      });
    }
  }
}

async function runMutant(slot, mutant, index, runtime) {
  resetApp(slot.app, slot.snapshot);
  const markerFile = path.join(slot.temp, `mutant-${index}.hits`);
  const { failed } = await runTest(
    slot.testRoot,
    slot.target,
    {
      ...mutationEnv({
        ...mutant,
        targetRuntime: mutant.targetRuntime ?? runtime,
        markerFile,
      }),
      ...mutationTimeouts,
    },
    slot.testNamePattern,
    true,
  );
  assert.ok(existsSync(markerFile), `Mutation did not load: ${mutant.id}`);
  const hitCount = statSync(markerFile).size;
  assert.ok(hitCount > 0, `Missing mutation hit: ${mutant.id}`);
  return {
    mutantId: mutant.id,
    operator: mutant.operator,
    targetFile: path.relative(repo, mutant.filePath),
    line: mutant.line,
    before: mutant.before,
    after: mutant.after,
    hitCount,
    status: failed ? 'killed' : 'survived',
  };
}

async function mutationGate(
  ctx,
  binding,
  setMode,
  mutantsReport,
  survivedReport,
  concurrency,
) {
  const { temp, app, snapshot, options, testRoot, target, testNamePattern } =
    ctx;
  const browser = binding.runtime === 'browser';
  const entries = {};
  for (const mode of ['on', 'off']) {
    resetApp(app, snapshot);
    setMode(mode);
    if (binding.control.type === 'routeDiff') {
      entries[mode] = await capture(
        app,
        binding.control[mode],
        mutationEnv({ targetRuntime: 'browser' }),
        options,
      );
      continue;
    }
    const dir = path.join(temp, mode);
    mkdirSync(dir);
    const env = browser
      ? {
          ...mutationEnv({ targetRuntime: 'browser' }),
          BEHAVIOR_BROWSER_COVERAGE_DIR: dir,
        }
      : { NODE_V8_COVERAGE: dir, NODE_OPTIONS: `--import=${coveragePreload}` };
    try {
      const { failed, output } = await runTest(
        testRoot,
        target,
        env,
        testNamePattern,
        false,
      );
      if (mode === 'on') assert.equal(failed, 0, output);
    } finally {
      if (!browser && mode === 'off') checkControlBuild(dir, binding);
    }
    if (browser) {
      entries[mode] = readdirSync(dir)
        .filter(name => name.endsWith('.json'))
        .flatMap(name => JSON.parse(read(path.join(dir, name))));
      if (!entries[mode].length) {
        throw gateError('MUTATION_RUN_FAILED', {
          testFile: binding.testFile,
          mode,
          message: `No browser coverage was flushed in ${mode.toUpperCase()} mode. Ensure the test closes Puppeteer pages/browser in finally or afterAll.`,
        });
      }
    }
  }
  resetApp(app, snapshot);
  const mutants = browser
    ? discoverBrowserMutants(repo, entries.on, entries.off)
    : discoverMutants(repo, path.join(temp, 'on'), path.join(temp, 'off'));
  const workerCount = Math.min(concurrency, mutants.length);
  const slots = workerCount ? [ctx] : [];
  for (let slot = 1; slot < workerCount; slot++) {
    const workerDir = path.join(temp, `worker-${slot}`);
    mkdirSync(workerDir);
    slots.push(await prepare(workerDir, binding));
  }

  const results = [];
  let nextIndex = 0;
  let firstError = null;
  await Promise.all(
    slots.map(async slot => {
      try {
        while (!firstError && nextIndex < mutants.length) {
          const index = nextIndex++;
          results[index] = await runMutant(
            slot,
            mutants[index],
            index,
            binding.runtime,
          );
        }
      } catch (error) {
        firstError ??= error;
      }
    }),
  );
  if (firstError) throw firstError;

  const killed = new Set();
  for (const result of results) {
    mutantsReport.push(result);
    const { status, ...evidence } = result;
    if (status === 'killed') {
      killed.add(result.mutantId);
      continue;
    }
    survivedReport.push({
      gate: 'gate4-auto-mutation',
      code: 'MUTANT_SURVIVED',
      evidence: {
        ...evidence,
        observed: `${binding.testFile} passed`,
      },
    });
  }
  assert.ok(
    killed.size > 0,
    gateError('NO_MUTANT_KILLED', {
      testFile: binding.testFile,
      total: mutants.length,
    }),
  );
  return `${killed.size}/${mutants.length} killed (survived: ${survivedReport.length})`;
}

function gateError(code, evidence) {
  return Object.assign(new Error(code), { gateCode: code, evidence });
}

async function guardedRun(ctx, variant) {
  const safetyFile = path.join(ctx.temp, 'safety.json');
  writeFileSync(safetyFile, '');
  const { failed, passed, output } = await runTest(
    ctx.testRoot,
    ctx.target,
    {
      BEHAVIOR_SAFETY_FILE: safetyFile,
    },
    ctx.testNamePattern,
  );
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

async function verify(temp, title, { must, mustNot }, binding, concurrency) {
  const started = performance.now();
  const gateResults = [];
  const mutants = [];
  const survivedMutants = [];
  let variant;
  let failure = null;
  const record = (status, detail) => {
    const [gate, label] = gates[gateResults.length];
    gateResults.push({ gate, label, status, detail });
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
    resetApp(ctx.app, ctx.snapshot);
    record('PASS', await guardedRun(ctx));
    const configFile = binding.configFile ?? 'modern.config.ts';
    const setMode = switchControl(ctx.app, control, configFile);
    if (control.type === 'configReplace' || control.type === 'removeFile') {
      resetApp(ctx.app, ctx.snapshot);
      setMode('off');
      const { failed } = await runTest(
        ctx.testRoot,
        ctx.target,
        {},
        ctx.testNamePattern,
      );
      if (!failed) throw gateError('CONTROL_OFF_PASSED', { testFile, control });
      record('PASS', `${failed} failed as expected`);
      resetApp(ctx.app, ctx.snapshot);
    } else record('SKIP', control.type);
    if (control.type === 'none') record('SKIP', control.type);
    else
      record(
        'PASS',
        await mutationGate(
          ctx,
          binding,
          setMode,
          mutants,
          survivedMutants,
          concurrency,
        ),
      );
    if (binding.matrix?.length) {
      resetApp(ctx.app, ctx.snapshot);
      const config = path.join(ctx.app, configFile);
      const original = read(config);
      for (const entry of binding.matrix) {
        variant = entry.name;
        resetApp(ctx.app, ctx.snapshot);
        writeFileSync(config, appendConfig(original, entry.configAppend));
        await guardedRun(ctx, variant);
      }
      record(
        'PASS',
        `${binding.matrix.length}/${binding.matrix.length} variants passed (${binding.matrix.map(e => e.name).join(', ')})`,
      );
    } else record('SKIP', 'none configured');
    ok = true;
  } catch (error) {
    const [gate, , fallback] = gates[gateResults.length];
    const code = error.gateCode ?? fallback;
    failure = {
      gate,
      code,
      evidence: error.evidence ?? {
        testFile: binding.testFile,
        variant,
        message: error.message,
      },
    };
    record('FAIL', code);
    process.exitCode = 1;
  }
  return {
    behavior: title,
    must,
    mustNot,
    testFile: binding.testFile,
    ok,
    durationMs: Math.round(performance.now() - started),
    gates: gateResults,
    mutants,
    survivedMutants,
    failure,
  };
}

function formatTextReport(result) {
  const lines = [];
  for (const m of result.mutants) {
    lines.push(`${m.mutantId} — hitCount=${m.hitCount}, ${m.status}`);
    if (m.status === 'survived') {
      lines.push(
        `  survived at ${m.targetFile}:${m.line} [${m.operator}]: ${m.before} => ${m.after}`,
      );
    }
  }
  if (result.failure) {
    const { gate, code, evidence } = result.failure;
    lines.push(`Failure: [${gate}] ${code}`);
    if (evidence?.violations?.length) {
      for (const v of evidence.violations) {
        lines.push(`  line ${v.line}: ${v.code} (${v.rule})`);
      }
    }
    if (evidence?.pageErrors?.length) {
      lines.push(`  pageErrors: ${evidence.pageErrors.join(' | ')}`);
    }
    if (evidence?.failedRequests?.length) {
      lines.push(`  failedRequests: ${evidence.failedRequests.join(' | ')}`);
    }
    if (evidence?.hydrationErrors?.length) {
      lines.push(`  hydrationErrors: ${evidence.hydrationErrors.join(' | ')}`);
    }
    if (evidence?.variant) {
      lines.push(`  variant: ${evidence.variant}`);
    }
    if (typeof evidence?.total === 'number') {
      lines.push(`  candidates: ${evidence.total}`);
    }
    if (evidence?.message) {
      lines.push(`  message: ${evidence.message}`);
    }
    if (evidence?.output) {
      lines.push(evidence.output.trimEnd());
    }
  }
  const rows = result.gates.map(
    (g, index) =>
      `  [${g.status}] Gate ${index + 1} ${g.label.padEnd(14)} — ${g.detail}`,
  );
  lines.push(
    `Verification Receipt — ${result.behavior}
  Must:    ${result.must}
  MustNot: ${result.mustNot}（+ 全局零异常/零4xx5xx/零Hydration守卫）
  Test:    ${result.testFile}

${rows.join('\n')}

Result: ${result.ok ? 'VERIFIED' : 'FAILED'} (${(result.durationMs / 1000).toFixed(1)}s)`,
  );
  return lines.join('\n');
}

function parseCliArgs(argv) {
  let behavior = '';
  let format = 'json';
  let concurrency = 3;
  const usage =
    'Usage: verify.mjs [--behavior substring] [--format json|text] [--concurrency N]';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--behavior') {
      behavior = argv[++i] ?? '';
      assert.ok(behavior, usage);
    } else if (arg.startsWith('--behavior=')) {
      behavior = arg.slice('--behavior='.length);
      assert.ok(behavior, usage);
    } else if (arg === '--format') {
      format = argv[++i] ?? '';
      assert.ok(['json', 'text'].includes(format), usage);
    } else if (arg.startsWith('--format=')) {
      format = arg.slice('--format='.length);
      assert.ok(['json', 'text'].includes(format), usage);
    } else if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const value =
        arg === '--concurrency'
          ? argv[++i]
          : arg.slice('--concurrency='.length);
      concurrency = Number(value);
      assert.ok(
        /^\d+$/.test(value) &&
          Number.isSafeInteger(concurrency) &&
          concurrency >= 1,
        usage,
      );
    } else {
      assert.fail(usage);
    }
  }
  return { behavior, format, concurrency };
}

let outputFormat = 'json';
try {
  const { behavior, format, concurrency } = parseCliArgs(process.argv.slice(2));
  outputFormat = format;
  const behaviors = loadBehaviors(
    read(new URL('./behaviors.md', import.meta.url)),
  );
  const bindings = JSON.parse(
    read(new URL('./bindings.json', import.meta.url)),
  );
  for (const title of Object.keys(bindings))
    assert.ok(
      behaviors.has(title),
      `Behavior missing from behaviors.md: ${title}`,
    );
  const selected = [...behaviors.keys()].filter(title =>
    title.includes(behavior),
  );
  assert.ok(selected.length, 'No matching behavior');
  for (const title of selected)
    assert.ok(Object.hasOwn(bindings, title), `Missing binding: ${title}`);
  const results = [];
  for (const title of selected) {
    const temp = mkdtempSync(path.join(tmpdir(), 'behavior-verifier-'));
    try {
      const result = await verify(
        temp,
        title,
        behaviors.get(title),
        bindings[title],
        concurrency,
      );
      results.push(result);
      if (format === 'text') console.log(formatTextReport(result));
    } finally {
      remove(temp);
    }
  }
  if (format === 'json') {
    console.log(
      JSON.stringify({
        ok: results.every(r => r.ok),
        results,
      }),
    );
  }
} catch (error) {
  process.exitCode = 1;
  if (outputFormat === 'json') {
    console.log(
      JSON.stringify({
        ok: false,
        error: error.message,
        results: [],
      }),
    );
  } else {
    console.error(error.message);
  }
}
