import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  watch,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  discoverMutants,
  discoverBrowserMutants,
} from '../core/coverage-mutants.mjs';
import { readHitCount, realPath } from '../core/mutation-runtime.mjs';
import { gateError } from '../core/pipeline.mjs';
import { createOmitPropertyMutant } from '../core/property-mutant.mjs';
import { attributeFailure, findAssertion } from './assertion-evidence.mjs';
import { capture } from './browser-coverage.mjs';
import { checkControlBuild, findBuildFailure } from './builder-hook.mjs';
import { referencesApp } from './integration-scan.mjs';
import { collectBundled } from './node-coverage.mjs';
import { runTest } from './runner.mjs';
import { inspectTest, appendConfig } from './static-rules.mjs';
import {
  repo,
  prepare,
  resetApp,
  isSafeRelativePath,
  switchControl,
} from './workspace.mjs';

const preload = new URL('./mutator-preload.mjs', import.meta.url).href;
const coveragePreload = new URL('./coverage-preload.mjs', import.meta.url).href;
const read = file => readFileSync(file, 'utf8');
const mutationTimeouts = {
  BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS: '5000',
  BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS: '15000',
  BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS: '3000',
};
function mutationEnv(spec) {
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`]
      .filter(Boolean)
      .join(' '),
    LAYER3_MUTATION_SPEC: JSON.stringify(spec),
  };
}

const modernKeys = [
  'appDir',
  'testFile',
  'fixtureRoot',
  'buildInRepo',
  'configFile',
  'testNamePattern',
];
const safetyKeys = ['ignoreUrls', 'allowErrors'];
function plainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}
function validateKeys(value, label, allowed) {
  assert.ok(plainObject(value), `Expected ${label} to be a plain object`);
  for (const key of Object.keys(value))
    assert.ok(allowed.includes(key), `Unknown ${label} key: ${key}`);
}
export function validateBinding(binding) {
  assert.ok(plainObject(binding), 'Expected binding to be a plain object');
  for (const key of Object.keys(binding)) {
    const namespace = modernKeys.includes(key)
      ? 'modern'
      : safetyKeys.includes(key)
        ? 'safety'
        : null;
    if (namespace)
      throw new Error(`Legacy top-level key: ${key}. Use ${namespace}.${key}`);
  }
  validateKeys(binding, 'top-level binding', [
    'runtime',
    'modern',
    'control',
    'safety',
    'matrix',
    'mutation',
  ]);
  const {
    modern,
    safety,
    control,
    matrix = [],
    mutation,
    runtime = 'node',
  } = binding;
  validateKeys(modern, 'modern', modernKeys);
  for (const key of ['appDir', 'testFile'])
    assert.ok(
      isSafeRelativePath(modern[key]),
      `Expected modern.${key} to be a relative path`,
    );
  if (modern.buildInRepo !== undefined)
    assert.equal(
      typeof modern.buildInRepo,
      'boolean',
      'Expected modern.buildInRepo to be a boolean',
    );
  if (modern.fixtureRoot !== undefined)
    assert.ok(
      isSafeRelativePath(modern.fixtureRoot),
      'Invalid modern.fixtureRoot',
    );
  if (modern.configFile !== undefined)
    assert.ok(
      isSafeRelativePath(modern.configFile),
      'Invalid modern.configFile',
    );
  if (modern.testNamePattern !== undefined) {
    assert.ok(
      typeof modern.testNamePattern === 'string' &&
        modern.testNamePattern.length > 0,
      'Invalid modern.testNamePattern',
    );
    new RegExp(modern.testNamePattern);
  }
  assert.ok(['node', 'browser'].includes(runtime), 'Unknown runtime');
  assert.ok(
    ['configReplace', 'removeFile', 'routeDiff', 'none'].includes(
      control?.type,
    ),
    'Unknown control type',
  );
  if (control.type === 'configReplace') {
    assert.ok(
      isSafeRelativePath(
        control.file ?? modern.configFile ?? 'modern.config.ts',
      ),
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
  if (control.type === 'removeFile')
    assert.ok(isSafeRelativePath(control.file), 'Invalid removeFile path');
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
  if (safety !== undefined) {
    validateKeys(safety, 'safety', safetyKeys);
    assert.ok(
      Object.keys(safety).length,
      'Omit safety when no exceptions are configured',
    );
    for (const [key, patterns] of Object.entries(safety)) {
      assert.ok(
        Array.isArray(patterns) &&
          patterns.length > 0 &&
          patterns.every(p => typeof p === 'string' && p.length > 0),
        `Expected nonempty safety.${key} patterns`,
      );
    }
  }
  assert.ok(
    Array.isArray(matrix) &&
      matrix.every(
        e =>
          plainObject(e) &&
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
  if (mutation !== undefined) {
    validateKeys(mutation, 'mutation', [
      'type',
      'file',
      'spread',
      'property',
      'expectedAssertion',
    ]);
    assert.equal(mutation.type, 'omitProperty', 'Unknown mutation type');
    assert.ok(
      runtime === 'node' &&
        ['configReplace', 'removeFile'].includes(control.type),
      'omitProperty requires a Node runtime and an OFF control',
    );
    const { file, spread, property, expectedAssertion } = mutation;
    assert.ok(
      isSafeRelativePath(file) &&
        file.startsWith('packages/') &&
        !file.includes('\\') &&
        path.posix.normalize(file) === file &&
        /\.[cm]?js$/.test(file),
      'Expected mutation.file to be a relative packages/ JavaScript module',
    );
    const identifier = '[$A-Z_a-z][$\\w]*';
    assert.ok(
      typeof spread === 'string' &&
        new RegExp(`^${identifier}(\\.${identifier})*$`).test(spread),
      'Expected mutation.spread to be an identifier or dotted member chain',
    );
    assert.ok(
      typeof property === 'string' && property.trim() === property && property,
      'Expected mutation.property to be a nonempty property name',
    );
    assert.ok(
      typeof expectedAssertion === 'string' &&
        expectedAssertion.trim() === expectedAssertion &&
        /^[^\r\n]+$/.test(expectedAssertion),
      'Expected mutation.expectedAssertion to be a nonempty assertion label',
    );
  }
}

const packages = realPath(path.join(repo, 'packages')) + path.sep;
function inScope(file) {
  file = realPath(file);
  if (!/\.[cm]?jsx?$/.test(file) || !file.startsWith(packages)) return false;
  return !/(?:^|[/\\])(?:node_modules|__tests__|tests?)(?:[/\\])|\.(?:test|spec)\.[^.]+$/.test(
    path.relative(packages, file),
  );
}

export function readSafetyEvidence(file) {
  const events = read(file)
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const handled = new Set(
    events.filter(e => e.kind === 'rejectionHandled').map(e => e.rejectionId),
  );
  const evidence = { pageErrors: [], failedRequests: [], hydrationErrors: [] };
  for (const { kind, message, rejectionId, reason, url } of events) {
    if (kind === 'rejectionHandled') continue;
    // A revocation annotates the original violation. It never removes it.
    evidence[kind].push(
      rejectionId
        ? `unhandledrejection: ${reason}（${handled.has(rejectionId) ? '随后已处理' : '截至观察结束仍未处理'}） @ ${url}`
        : message,
    );
  }
  return evidence;
}

function testFiles(root, { excludeFixtures = false } = {}) {
  const files = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const { name } = entry;
      const file = path.join(dir, name);
      if (entry.isDirectory()) {
        if (
          ['node_modules', '.output', '.vercel'].includes(name) ||
          name.startsWith('dist') ||
          name.startsWith('.isolated') ||
          (excludeFixtures && name === 'fixtures')
        )
          continue;
        visit(file);
      } else if (entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name))
        files.push(file);
    }
  }
  visit(root);
  return files;
}

function sharedApp({ appDir, fixtureRoot = appDir, testFile }) {
  const app = path.resolve(repo, appDir);
  const fixture = path.resolve(repo, fixtureRoot);
  const bound = path.resolve(repo, testFile);
  const consumesApp = file => file !== bound && referencesApp(file, app);
  return (
    testFiles(app).some(consumesApp) ||
    (fixture !== app &&
      testFiles(fixture, { excludeFixtures: true }).some(consumesApp))
  );
}

function fingerprint(file) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function snapshot(app) {
  const files = new Map();
  function visit(relative) {
    const dir = path.join(app, relative);
    const stamp = fingerprint(dir);
    if (!stamp) return;
    files.set(relative, stamp);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(relative, entry.name);
      if (entry.name === 'node_modules') {
        for (const cache of ['.modern-js', '.cache'])
          visit(path.join(file, cache));
      } else if (entry.isDirectory()) visit(file);
      else files.set(file, fingerprint(path.join(app, file)));
    }
  }
  visit('');
  return files;
}

export async function guardSharedApp(app, modern, run, watchApp = watch) {
  if (!sharedApp(modern)) return run();
  const before = snapshot(app);
  const changes = new Set();
  let watcher;
  try {
    watcher = watchApp(app, { recursive: true }, (_, file) => {
      const relative = path.relative(app, path.resolve(app, file ?? ''));
      if (
        relative === '..' ||
        relative.startsWith('..' + path.sep) ||
        path.isAbsolute(relative)
      )
        return;
      const target = path.join(app, relative);
      // FSEvents can report the root by basename and replay pre-watch writes.
      if (relative === path.basename(app) && !existsSync(target)) return;
      const parts = relative.split(path.sep);
      const modules = parts.indexOf('node_modules');
      if (
        modules !== -1 &&
        !['.modern-js', '.cache'].includes(parts[modules + 1])
      )
        return;
      if (before.has(relative)) {
        if (before.get(relative) === fingerprint(target)) return;
      } else if (!existsSync(target)) {
        // A transient write changes its parent. A replayed deletion does not.
        let parent = path.dirname(relative);
        while (parent !== '.' && !existsSync(path.join(app, parent)))
          parent = path.dirname(parent);
        if (parent === '.') parent = '';
        // Unrelated dependency changes cannot corroborate a missing cache entry.
        if (path.basename(parent) === 'node_modules') return;
        if (before.get(parent) === fingerprint(path.join(app, parent))) return;
      }
      changes.add(relative);
    });
    // Some platforms report unavailable watches asynchronously.
    watcher.on('error', () => watcher.close());
  } catch {
    // Fall back to snapshots when recursive watching is unavailable.
  }
  let result;
  let failure;
  try {
    result = await run();
  } catch (error) {
    failure = error;
  } finally {
    watcher?.close();
  }
  const after = snapshot(app);
  for (const file of [...before.keys(), ...after.keys()])
    if (before.get(file) !== after.get(file)) changes.add(file);
  if (changes.size)
    throw gateError('SHARED_APP_MUTATION', {
      testFile: modern.testFile,
      appDir: modern.appDir,
      mutatedPaths: [...changes].slice(0, 20),
      ...(failure && {
        baselineFailure: {
          message: failure.message,
          evidence: failure.evidence,
        },
      }),
    });
  if (failure) throw failure;
  return result;
}

export class ModernHostAdapter {
  inspectionPassDetail =
    '0 internal coupling, 0 .skip, 0 mocks, 0 race anti-patterns';
  safetyNote = '（+ 全局零异常/零4xx5xx/零Hydration守卫）';
  validateBinding = validateBinding;
  prepare = prepare;
  resetWorkspace = resetApp;

  getTargetLabel(binding) {
    return binding?.modern?.testFile;
  }
  formatTargetFile(file) {
    return path.relative(repo, file);
  }
  inspectTest(binding) {
    const file = this.getTargetLabel(binding);
    return inspectTest(file, read(path.resolve(repo, file)));
  }

  async runGuarded(ctx, binding, variant) {
    if (variant !== undefined) return this.runWithSafety(ctx, {}, variant);
    const marker = path.join(ctx.temp, 'browser-used');
    writeFileSync(marker, '');
    const result = await guardSharedApp(ctx.app, binding.modern, () =>
      this.runWithSafety(ctx, { BEHAVIOR_BROWSER_USED_FILE: marker }),
    );
    return { ...result, usedBrowser: read(marker) === '1' };
  }

  async runTimingPerturbation(ctx, binding, baseline) {
    if (!baseline?.usedBrowser)
      return { skipped: true, detail: 'no browser used' };
    await this.resetWorkspace(ctx);
    try {
      return await this.runWithSafety(ctx, {
        BEHAVIOR_PERTURB_LATENCY_MS: '1200',
        BEHAVIOR_PERTURB_STAGGER_MS: '350',
        BEHAVIOR_PERTURB_CPU_RATE: '4',
      });
    } catch (error) {
      throw gateError('TIMING_PERTURBATION_FAILED', {
        testFile: binding.modern.testFile,
        ...(error.evidence ?? { message: error.message }),
      });
    }
  }

  async runWithSafety(ctx, env, variant) {
    const safetyFile = path.join(ctx.temp, 'safety.json');
    writeFileSync(safetyFile, '');
    const { failed, passed, output } = await runTest(
      ctx.testRoot,
      ctx.target,
      { ...env, BEHAVIOR_SAFETY_FILE: safetyFile },
      ctx.testNamePattern,
    );
    const evidence = readSafetyEvidence(safetyFile);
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
    return {
      detail: `${passed} passed, 0 page errors, 0 failed requests, 0 hydration errors`,
    };
  }

  createControl(ctx, { control, modern }) {
    const { type } = control;
    return {
      type,
      supportsOffGate: type === 'configReplace' || type === 'removeFile',
      supportsMutation: type !== 'none',
      setMode: switchControl(ctx.app, control, modern.configFile),
      runOff: ctx => runTest(ctx.testRoot, ctx.target, {}, ctx.testNamePattern),
    };
  }

  async discoverMutants(ctx, binding, control) {
    const { temp, app, options, testRoot, target, testNamePattern } = ctx;
    let required;
    if (binding.mutation) {
      const { file, expectedAssertion } = binding.mutation;
      const filePath = realPath(path.resolve(repo, file));
      assert.ok(
        inScope(filePath),
        `Mutation target outside packages scope: ${file}`,
      );
      assert.ok(
        lstatSync(filePath, { throwIfNoEntry: false })?.isFile(),
        `Missing compiled mutation target: ${file}. Build the target package first.`,
      );
      required = {
        ...createOmitPropertyMutant(read(filePath), filePath, binding.mutation),
        assertionSite: findAssertion(
          read(path.join(testRoot, target)),
          expectedAssertion,
        ),
      };
    }
    const browser = binding.runtime === 'browser';
    const entries = {};
    for (const mode of ['on', 'off']) {
      resetApp(ctx);
      control.setMode(mode);
      const dir = path.join(temp, mode);
      mkdirSync(dir);
      const env = browser
        ? {
            ...mutationEnv({ targetRuntime: 'browser' }),
            BEHAVIOR_BROWSER_COVERAGE_DIR: dir,
          }
        : {
            ...mutationEnv({ targetRuntime: 'node' }),
            NODE_V8_COVERAGE: dir,
          };
      if (!browser || mode === 'off')
        env.NODE_OPTIONS += ` --import=${coveragePreload}`;
      if (mode === 'off') env.BEHAVIOR_BUILD_LOG_DIR = dir;
      try {
        if (control.type === 'routeDiff') {
          entries[mode] = await capture(
            app,
            binding.control[mode],
            env,
            options,
          );
          continue;
        }
        const { failed, output } = await runTest(
          testRoot,
          target,
          env,
          testNamePattern,
        );
        if (mode === 'on') assert.equal(failed, 0, output);
      } finally {
        if (mode === 'off') checkControlBuild(dir, binding);
      }
      if (browser) {
        entries[mode] = readdirSync(dir)
          .filter(name => name.endsWith('.json'))
          .flatMap(name => JSON.parse(read(path.join(dir, name))));
        if (!entries[mode].length)
          throw gateError('MUTATION_RUN_FAILED', {
            testFile: binding.modern.testFile,
            mode,
            message: `No browser coverage was flushed in ${mode.toUpperCase()} mode. Ensure the test closes Puppeteer pages/browser in finally or afterAll.`,
          });
      } else {
        // The next reset/build may replace the bundle at exactly the same path.
        entries[mode] = collectBundled(dir, ctx, inScope);
      }
    }
    const scope = { rootDir: repo, inScope };
    const automatic = browser
      ? discoverBrowserMutants(entries.on, entries.off, scope)
      : discoverMutants(path.join(temp, 'on'), path.join(temp, 'off'), {
          ...scope,
          bundledOn: entries.on,
          bundledOff: entries.off,
        });
    return required ? [required, ...automatic] : automatic;
  }

  async runMutant(slot, binding, mutant, index, baseline) {
    const markerFile = path.join(slot.temp, `mutant-${index}.hits`);
    const loadedFile = path.join(slot.temp, `mutant-${index}.loaded`);
    const env = {
      ...mutationEnv({
        ...mutant,
        targetRuntime: mutant.targetRuntime ?? binding.runtime ?? 'node',
        loadedFile,
        markerFile,
      }),
      ...mutationTimeouts,
    };
    const safetyFile = path.join(slot.temp, `mutant-${index}.safety`);
    const browserMarker = path.join(slot.temp, `mutant-${index}.browser`);
    const buildLogs = path.join(slot.temp, `mutant-${index}-build`);
    if (mutant.required) {
      writeFileSync(safetyFile, '');
      writeFileSync(browserMarker, '');
      mkdirSync(buildLogs);
      Object.assign(env, {
        NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${coveragePreload}`,
        BEHAVIOR_BUILD_LOG_DIR: buildLogs,
        BEHAVIOR_BROWSER_USED_FILE: browserMarker,
        BEHAVIOR_SAFETY_FILE: safetyFile,
        BEHAVIOR_RSTEST_FAILURE_DETAILS: '1',
        // The legacy shim treats a forced close as success. Let the runner's
        // watchdog reject a stuck close instead of accepting the assertion.
        BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS: undefined,
      });
    }
    const { failed, failureDetails } = await runTest(
      slot.testRoot,
      slot.target,
      env,
      slot.testNamePattern,
      !mutant.required,
    );
    const execution = {
      failed,
      loaded: existsSync(loadedFile),
      hitCount: readHitCount(markerFile, mutant.id),
    };
    if (mutant.required) {
      const buildFailure = findBuildFailure(buildLogs);
      const safety = readSafetyEvidence(safetyFile);
      if (buildFailure) {
        execution.evidence = {
          reason: 'Mutation broke compilation',
          message: buildFailure,
        };
      } else if (Object.values(safety).some(list => list.length)) {
        execution.evidence = {
          reason: 'Mutation caused browser errors',
          safety,
        };
      } else if (baseline.usedBrowser && read(browserMarker) !== '1') {
        execution.evidence = { reason: 'Mutation did not reach the browser' };
      } else if (failed) {
        execution.evidence = attributeFailure(
          failureDetails,
          path.join(slot.testRoot, slot.target),
          mutant.expectedAssertion,
          mutant.assertionSite,
        );
      }
    }
    return execution;
  }

  applyMatrixVariant(ctx, { modern }, entry) {
    const config = path.join(ctx.app, modern.configFile ?? 'modern.config.ts');
    writeFileSync(config, appendConfig(read(config), entry.configAppend));
  }
}
