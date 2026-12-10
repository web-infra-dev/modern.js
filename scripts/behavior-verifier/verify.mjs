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
  const result = spawnSync(path.join(repo, 'node_modules/.bin/rstest'), args, {
    timeout: 120_000,
    detached: process.platform !== 'win32',
    cwd: testRoot,
    env: {
      ...process.env,
      LAYER3_MUTATION_SPEC: undefined,
      ...env,
      NO_COLOR: '1',
    },
    encoding: 'utf8',
  });
  // afterAll can finish once tree-kill sends the signal, before V8 finishes writing.
  if (process.platform !== 'win32' && result.pid) {
    try {
      process.kill(-result.pid, 'SIGTERM');
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        await delay(50);
        process.kill(-result.pid, 0);
      }
      process.kill(-result.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
    }
  }
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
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
  if (
    control.type === 'routeDiff' ||
    (runtime === 'browser' &&
      ['configReplace', 'removeFile'].includes(control.type))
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
  if (binding.mutationPackages !== undefined) {
    assert.ok(
      Array.isArray(binding.mutationPackages) &&
        binding.mutationPackages.every(
          pkg =>
            typeof pkg === 'string' &&
            /^(?:@[a-z0-9._-]+\/(?:[a-z0-9._-]+|\*)|[a-z0-9._-]+)$/i.test(pkg),
        ),
      'Invalid mutationPackages',
    );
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

async function mutationGate(
  { temp, app, snapshot, options, testRoot, target, testNamePattern },
  binding,
  setMode,
  mutantsReport,
  survivedReport,
) {
  const browser = binding.runtime === 'browser';
  const entries = {};
  for (const mode of ['on', 'off']) {
    resetApp(app, snapshot);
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
    const dir = path.join(temp, mode);
    mkdirSync(dir);
    try {
      const { failed, output } = await runTest(
        testRoot,
        target,
        { NODE_V8_COVERAGE: dir, NODE_OPTIONS: `--import=${coveragePreload}` },
        testNamePattern,
        false,
      );
      if (mode === 'on') assert.equal(failed, 0, output);
    } finally {
      if (mode === 'off') checkControlBuild(dir, binding);
    }
  }
  resetApp(app, snapshot);
  const mutants = browser
    ? discoverBrowserMutants(
        repo,
        entries.on,
        entries.off,
        binding.mutationPackages,
      )
    : discoverMutants(
        repo,
        path.join(temp, 'on'),
        path.join(temp, 'off'),
        binding.mutationPackages,
      );
  const killed = new Set();
  for (const [index, mutant] of mutants.entries()) {
    resetApp(app, snapshot);
    const markerFile = path.join(temp, `mutant-${index}.hits`);
    const { failed } = await runTest(
      testRoot,
      target,
      mutationEnv({ ...mutant, targetRuntime: binding.runtime, markerFile }),
      testNamePattern,
      true,
    );
    assert.ok(existsSync(markerFile), `Mutation did not load: ${mutant.id}`);
    const hitCount = statSync(markerFile).size;
    assert.ok(hitCount > 0, `Missing mutation hit: ${mutant.id}`);
    const { id: mutantId, operator, filePath, line, before, after } = mutant;
    const targetFile = path.relative(repo, filePath);
    const status = failed ? 'killed' : 'survived';
    mutantsReport.push({
      mutantId,
      operator,
      targetFile,
      line,
      before,
      after,
      hitCount,
      status,
    });
    if (failed) {
      killed.add(mutant.id);
      continue;
    }
    survivedReport.push({
      gate: 'gate4-auto-mutation',
      code: 'MUTANT_SURVIVED',
      evidence: {
        mutantId,
        operator,
        targetFile,
        line,
        before,
        after,
        hitCount,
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

async function verify(temp, title, { must, mustNot }, binding) {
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
        await mutationGate(ctx, binding, setMode, mutants, survivedMutants),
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
  const usage = 'Usage: verify.mjs [--behavior substring] [--format json|text]';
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
    } else {
      assert.fail(usage);
    }
  }
  return { behavior, format };
}

let outputFormat = 'json';
try {
  const { behavior, format } = parseCliArgs(process.argv.slice(2));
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
