import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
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
import { capture } from './browser-coverage.mjs';
import { checkControlBuild } from './builder-hook.mjs';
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
  ]);
  const { modern, safety, control, matrix = [], runtime = 'node' } = binding;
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

export class ModernHostAdapter {
  inspectionPassDetail = '0 internal coupling, 0 .skip, 0 mocks';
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
    const safetyFile = path.join(ctx.temp, 'safety.json');
    writeFileSync(safetyFile, '');
    const { failed, passed, output } = await runTest(
      ctx.testRoot,
      ctx.target,
      { BEHAVIOR_SAFETY_FILE: safetyFile },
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
    return browser
      ? discoverBrowserMutants(entries.on, entries.off, scope)
      : discoverMutants(path.join(temp, 'on'), path.join(temp, 'off'), {
          ...scope,
          bundledOn: entries.on,
          bundledOff: entries.off,
        });
  }

  async runMutant(slot, binding, mutant, index) {
    const markerFile = path.join(slot.temp, `mutant-${index}.hits`);
    const loadedFile = path.join(slot.temp, `mutant-${index}.loaded`);
    const { failed } = await runTest(
      slot.testRoot,
      slot.target,
      {
        ...mutationEnv({
          ...mutant,
          targetRuntime: mutant.targetRuntime ?? binding.runtime ?? 'node',
          loadedFile,
          markerFile,
        }),
        ...mutationTimeouts,
      },
      slot.testNamePattern,
      true,
    );
    return {
      failed,
      loaded: existsSync(loadedFile),
      hitCount: readHitCount(markerFile, mutant.id),
    };
  }

  applyMatrixVariant(ctx, { modern }, entry) {
    const config = path.join(ctx.app, modern.configFile ?? 'modern.config.ts');
    writeFileSync(config, appendConfig(read(config), entry.configAppend));
  }
}
