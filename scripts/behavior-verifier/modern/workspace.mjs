import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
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
import { fileURLToPath } from 'node:url';
import { appendConfig, configuredTempDirs } from './static-rules.mjs';
import { browserOptions } from './browser-coverage.mjs';

export const repo = fileURLToPath(new URL('../../../', import.meta.url));
const tests = path.join(repo, 'tests');
const require = createRequire(path.join(tests, 'package.json'));
const { createIsolatedTestApp } = require('./utils/modernTestUtils');

const read = file => readFileSync(file, 'utf8');
const remove = file => rmSync(file, { recursive: true, force: true });

export function createRunDirectory(modern) {
  return mkdtempSync(
    modern?.buildInRepo === true
      ? path.join(repo, '.behavior-verifier-')
      : path.join(tmpdir(), 'behavior-verifier-'),
  );
}

export function resetApp({ app, snapshot, configFile }) {
  const modules = path.join(app, 'node_modules');
  const dirs = [path.join(modules, '.modern-js'), path.join(modules, '.cache')];
  const configs = configFile
    ? [configFile]
    : readdirSync(app).filter(name =>
        /^modern\.config\.[cm]?[jt]s$/.test(name),
      );
  for (const name of configs) {
    const file = path.join(app, name);
    if (!existsSync(file)) continue;
    const source = read(file);
    if (source.includes('tempDir'))
      dirs.push(...configuredTempDirs(source, app));
  }
  for (const dir of dirs) {
    if (!dir.startsWith(modules + path.sep)) continue;
    // Unlinking a cache symlink is safe. Never clean or create a cache
    // through a linked ancestor (even if the cache does not yet exist).
    for (
      let parent = path.dirname(dir);
      parent !== app;
      parent = path.dirname(parent)
    ) {
      assert.ok(
        !lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink(),
        `Cannot reset tempDir through a dependency link: ${dir}`,
      );
    }
    remove(dir);
  }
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

export function isOutputDir(file) {
  const name = path.basename(file);
  return (
    (name === '.output' || name === 'dist' || name.startsWith('dist-')) &&
    statSync(file, { throwIfNoEntry: false })?.isDirectory()
  );
}

function materializeScope(scope) {
  if (!lstatSync(scope, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  const original = realpathSync(scope);
  const packages = readdirSync(original).flatMap(name => {
    const source = path.join(original, name);
    return statSync(source, { throwIfNoEntry: false })?.isDirectory()
      ? [[name, realpathSync(source)]]
      : [];
  });
  remove(scope);
  mkdirSync(scope);
  for (const [name, target] of packages)
    symlinkSync(target, path.join(scope, name), 'junction');
}

function linkFixtureDependencies(source, dest, fixture, isolatedFixture) {
  const manifest = path.join(source, 'package.json');
  if (!existsSync(manifest)) return;
  const { dependencies, devDependencies } = JSON.parse(read(manifest));
  const modules = path.join(source, 'node_modules');
  const installed = existsSync(modules)
    ? modules
    : path.join(repo, 'node_modules/.pnpm/node_modules');
  for (const name of Object.keys({ ...dependencies, ...devDependencies })) {
    if (!/^(?:@[^/\\]+\/)?[^./\\][^/\\]*$/.test(name)) continue;
    const src = path.join(installed, name);
    if (!existsSync(src)) continue;
    let target = realpathSync(src);
    const relative = path.relative(fixture, target);
    const local =
      installed === modules &&
      isSafeRelativePath(relative) &&
      !relative.split(path.sep).includes('node_modules') &&
      existsSync(path.join(isolatedFixture, relative));
    if (local) target = path.join(isolatedFixture, relative);
    const link = path.join(dest, 'node_modules', name);
    if (lstatSync(link, { throwIfNoEntry: false }) && !local) continue;
    const parent = path.dirname(link);
    // createIsolatedTestApp links entire scopes. Before redirecting a workspace
    // sibling, materialize its scope locally rather than editing that link.
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const original = realpathSync(parent);
      remove(parent);
      mkdirSync(parent);
      for (const entry of readdirSync(original))
        symlinkSync(
          path.join(original, entry),
          path.join(parent, entry),
          'dir',
        );
    }
    mkdirSync(parent, { recursive: true });
    if (local) remove(link);
    symlinkSync(target, link, 'dir');
  }
}

export async function prepare(temp, { modern, safety, mutation }) {
  const fixture = path.resolve(repo, modern.fixtureRoot ?? modern.appDir);
  const sourceApp = path.resolve(repo, modern.appDir);
  const testFile = path.resolve(repo, modern.testFile);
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
  const options = await browserOptions();
  const utils = path.join(testRoot, 'utils');
  cpSync(path.join(tests, 'utils'), utils, {
    recursive: true,
    dereference: true,
  });
  if (options.pipe) {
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
      ignoreUrls: safety?.ignoreUrls ?? [],
      allowErrors: safety?.allowErrors ?? [],
    }),
  );
  // Rstest 0.12 accepts custom reporter instances in config, not CLI paths.
  const reporter = fileURLToPath(
    new URL('./rstest-result-reporter.mjs', import.meta.url),
  );
  const reporterConfig =
    `import BehaviorResultReporter from ${JSON.stringify(reporter)};\n` +
    appendConfig(
      read(path.join(tests, 'rstest.config.mts')),
      "reporters: ['default', new BehaviorResultReporter()]",
    );
  const runnerConfig = path.join(testRoot, 'rstest.config.mts');
  if (mutation) {
    // Rstest calls onTestRunEnd before global teardown. It cannot tell us
    // about a teardown error that followed the expected assertion failure.
    writeFileSync(
      path.join(testRoot, 'rstest-host-config.mts'),
      reporterConfig,
    );
    writeFileSync(
      runnerConfig,
      `import config from './rstest-host-config.mts';
if (!config || typeof config !== 'object' || config.globalSetup !== undefined || config.projects !== undefined)
  throw new Error('Explicit mutation requires a single Rstest configuration without globalSetup');
export default config;
`,
    );
  } else {
    writeFileSync(runnerConfig, reporterConfig);
  }
  const isolated = await createIsolatedTestApp(sourceApp, {
    parentDir,
    exclude: readdirSync(sourceApp).filter(name =>
      isOutputDir(path.join(sourceApp, name)),
    ),
  });
  renameSync(isolated.appDir, app);
  const isolatedFixture = path.join(temp, path.relative(repo, fixture));
  const copyHelper = src =>
    cpSync(src, path.join(temp, path.relative(repo, src)), {
      recursive: true,
      dereference: true,
      filter: file =>
        file !== sourceApp &&
        path.basename(file) !== 'node_modules' &&
        !isOutputDir(file),
    });
  for (const name of ['test', 'tests']) {
    const src = path.join(sourceApp, name);
    if (existsSync(src)) copyHelper(src);
  }
  if (fixture !== sourceApp) {
    const siblings = [];
    for (const entry of readdirSync(fixture, { withFileTypes: true })) {
      const src = path.join(fixture, entry.name);
      if (
        src === sourceApp ||
        ['fixtures', 'node_modules'].includes(entry.name) ||
        isOutputDir(src)
      )
        continue;
      copyHelper(src);
      if (entry.isDirectory()) siblings.push(src);
    }
    for (const src of siblings)
      linkFixtureDependencies(
        src,
        path.join(isolatedFixture, path.basename(src)),
        fixture,
        isolatedFixture,
      );
  }
  if (!existsSync(path.join(temp, path.relative(repo, testFile))))
    copyHelper(testFile);
  if (
    fixture !== sourceApp ||
    !existsSync(path.join(sourceApp, 'node_modules'))
  ) {
    linkFixtureDependencies(sourceApp, app, fixture, isolatedFixture);
  }

  // Deployment tracing does not follow pnpm package links through a linked
  // scope, even though Node can resolve the packages from the build copy.
  if (modern.buildInRepo) {
    const modules = path.join(app, 'node_modules');
    for (const name of readdirSync(modules)) {
      if (name.startsWith('@')) materializeScope(path.join(modules, name));
    }
  }

  // Fixture-local dependency links take precedence over tests/node_modules.
  const localPuppeteer = path.join(app, 'node_modules/puppeteer');
  if (existsSync(localPuppeteer)) {
    remove(localPuppeteer);
    symlinkSync(shim, localPuppeteer, 'dir');
  }
  const snapshot = path.join(temp, 'app-snapshot');
  snapshotApp(app, snapshot);
  return {
    temp,
    app,
    snapshot,
    testRoot,
    configFile: modern.configFile,
    target: path.relative(tests, testFile),
    testNamePattern: modern.testNamePattern,
    options,
  };
}

export function snapshotApp(app, snapshot) {
  mkdirSync(snapshot);
  for (const entry of readdirSync(app)) {
    if (entry === 'node_modules' || isOutputDir(path.join(app, entry)))
      continue;
    cpSync(path.join(app, entry), path.join(snapshot, entry), {
      recursive: true,
    });
  }
}

export function isSafeRelativePath(file) {
  return (
    typeof file === 'string' &&
    file.length > 0 &&
    !path.isAbsolute(file) &&
    !file.split(/[/\\]/).includes('..')
  );
}

export function switchControl(app, control, configFile = 'modern.config.ts') {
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
