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
    line => cells(line).join('|') === '要验证的行为|正确的表现|适用形态',
  );
  assert.ok(header >= 0, 'Missing three-column behavior table in behaviors.md');
  const separator = cells(lines[header + 1] ?? '');
  assert.ok(
    separator.length === 3 && separator.every(cell => /^:?-{3,}:?$/.test(cell)),
    'Invalid behavior table separator',
  );
  const behaviors = new Map();
  for (const line of lines.slice(header + 2)) {
    if (!line.trim().startsWith('|')) break;
    const columns = cells(line);
    assert.ok(
      columns.length === 3 && columns.every(Boolean),
      `Invalid behavior row: ${line}`,
    );
    const [title, expected] = columns;
    assert.ok(!behaviors.has(title), `Duplicate behavior: ${title}`);
    behaviors.set(title, expected);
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
  if (result.status === 0) {
    assert.match(output, /Tests\s+[1-9]\d* passed/, output);
    return true;
  }
  assert.equal(result.status, 1, output);
  assert.match(output, /Tests\s+[1-9]\d* failed/, output);
  if (!env.LAYER3_MUTATION_SPEC)
    throw new Error(`Baseline failed: ${testFile}\n${output}`);
  return false;
}

async function verify(temp, title, expected, binding) {
  const started = performance.now();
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
      if (name.startsWith('.') && name !== '.bin') continue;
      symlinkSync(
        path.join(source, 'node_modules', name),
        path.join(modules, name),
        'dir',
      );
    }
  }
  const options = browser && (await browserOptions());
  const utils = path.join(testRoot, 'utils');
  if (browser && options.pipe) {
    mkdirSync(utils);
    cpSync(
      path.join(tests, 'utils/modernTestUtils.js'),
      path.join(utils, 'modernTestUtils.js'),
    );
    writeFileSync(
      path.join(utils, 'launchOptions.js'),
      `const {launchOptions} = require(${JSON.stringify(path.join(tests, 'utils/launchOptions.js'))});
module.exports.launchOptions = {...launchOptions, headless:'shell', pipe:true, args:[...launchOptions.args,'--single-process']};
`,
    );
  } else symlinkSync(path.join(tests, 'utils'), utils, 'dir');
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

  const config = path.join(app, binding.controlFile ?? 'modern.config.ts');
  const entries = {};
  const original = read(config);
  const { from, to } = binding.controlConfigReplace;
  assert.ok(
    from &&
      typeof to === 'string' &&
      from !== to &&
      original.split(from).length === 2,
    `Expected one control switch in ${binding.appDir}`,
  );
  for (const [mode, source] of [
    ['on', original],
    ['off', original.replace(from, () => to)],
  ]) {
    clean(app);
    writeFileSync(config, source);
    if (browser) {
      entries[mode] = await capture(
        app,
        binding.visits[mode],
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
  writeFileSync(config, original);
  const mutants = browser
    ? discoverBrowserMutants(repo, entries.on, entries.off)
    : discoverMutants(repo, path.join(temp, 'on'), path.join(temp, 'off'));
  const target = path.relative(tests, testFile);
  console.log(`Discovered ${mutants.length} candidates for ${title}`);
  clean(app);
  runTest(testRoot, target);
  const killed = new Set();
  const survived = [];
  const markerFile = path.join(temp, 'marker.json');
  for (const mutant of mutants) {
    clean(app);
    remove(markerFile);
    const passed = runTest(
      testRoot,
      target,
      mutationEnv({ ...mutant, targetRuntime: binding.runtime, markerFile }),
    );
    assert.ok(existsSync(markerFile), `Mutation did not load: ${mutant.id}`);
    const marker = JSON.parse(read(markerFile));
    assert.equal(marker.filePath, mutant.filePath);
    assert.ok(marker.hitCount > 0, `Missing mutation hit: ${mutant.id}`);
    console.log(
      `${mutant.id} — hitCount=${marker.hitCount}, ${passed ? 'survived' : 'killed'}`,
    );
    if (!passed) {
      killed.add(mutant.id);
      continue;
    }
    survived.push(mutant);
    const { id: mutantId, operator, filePath, line, before, after } = mutant;
    console.log(
      JSON.stringify({
        ok: false,
        gate: 'gate3-auto-mutation',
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
  console.log(
    `Verification Receipt — ${title}\n${expected}\n${binding.testFile} — baseline passed, ${mutants.length} mutants, ${((performance.now() - started) / 1000).toFixed(1)}s`,
  );
  console.log(
    `Killed (${killed.size}): ${[...killed].join(', ') || 'none'}\nSurvived (${survived.length}): ${survived.map(m => m.id).join(', ') || 'none'}`,
  );
  assert.ok(killed.size > 0, `No mutant killed by ${binding.testFile}`);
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
