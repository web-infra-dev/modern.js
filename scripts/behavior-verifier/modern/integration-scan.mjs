import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { traverse } from '@babel/core';
import {
  effectiveProperty,
  inspectTest,
  member,
  parse,
} from './static-rules.mjs';
import { loadSuite } from './suite-paths.mjs';

const output = name =>
  name.startsWith('dist') ||
  ['node_modules', '.output', '.vercel'].includes(name);
const entries = dir =>
  readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
const configFile = /^modern.*\.config\.(?:\w+\.)?[cm]?[jt]sx?$/;
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
function inventory(dir, files, apps) {
  for (const e of entries(dir)) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (output(e.name) || e.name.startsWith('.isolated-')) continue;
      if (path.basename(dir) === 'fixtures') apps.add(file);
      inventory(file, files, apps);
    } else if (
      e.isFile() &&
      (configFile.test(e.name) || testFile.test(e.name))
    ) {
      files.push(file);
      if (configFile.test(e.name)) apps.add(dir);
    }
  }
}

function configEdges(ast, add) {
  traverse(ast, {
    ExportDefaultDeclaration({ node }) {
      let body = node.declaration;
      while (body.type === 'CallExpression') {
        if (!body.arguments.length) {
          add('ZERO_ARG_CONFIG', body);
          return;
        }
        body = body.arguments[0];
      }
      if (
        [
          'FunctionDeclaration',
          'FunctionExpression',
          'ArrowFunctionExpression',
        ].includes(body.type)
      )
        add('FUNCTION_CONFIG', body);
    },
    'ObjectProperty|ObjectMethod'(p) {
      const key = p.node.key.name ?? p.node.key.value;
      if (['distPath', 'tempDir'].includes(key)) add(key, p.node);
      if (
        ['rspack', 'bundlerChain'].includes(key) &&
        p.parentPath.parentPath.node.key?.name === 'tools'
      )
        add(`tools.${key}`, p.node);
    },
  });
}

// Resolve the simple literal paths actually passed to the lifecycle helpers.
// Multiple configs in the same directory, or many unrelated tests sharing one
// fixtureRoot, do not by themselves constitute a cross-project test.
function appArgument(p, dir, depth = 0) {
  if (!p?.node || depth > 5) return;
  if (p.isIdentifier()) {
    if (p.node.name === '__dirname') return dir;
    const binding = p.scope.getBinding(p.node.name);
    if (binding?.constant && binding.path.isVariableDeclarator())
      return appArgument(binding.path.get('init'), dir, depth + 1);
    return;
  }
  if (!p.isCallExpression()) return;
  const method = member(p.node.callee);
  if (!['join', 'resolve'].includes(method)) return;
  const [base, ...rest] = p.get('arguments');
  const root = appArgument(base, dir, depth + 1);
  if (!root || !rest.every(arg => arg.isStringLiteral())) return;
  return path[method](root, ...rest.map(arg => arg.node.value));
}

const incidentalCalls = new Set([
  'path',
  'console',
  'logger',
  'expect',
  'assert',
  'JSON',
  'describe',
  'test',
  'it',
]);

export function referencesApp(file, app) {
  let found = false;
  const dir = path.dirname(file);
  traverse(parse(readFileSync(file, 'utf8')), {
    'CallExpression|OptionalCallExpression'(p) {
      let callee = p.node.callee;
      while (callee.object || callee.callee)
        callee = callee.object ?? callee.callee;
      if (incidentalCalls.has(callee.name)) return;
      if (
        p.get('arguments').some(arg => {
          if (appArgument(arg, dir) === app) return true;
          return (
            arg.resolve().isObjectExpression() &&
            effectiveProperty(arg, 'cwd', value => appArgument(value, dir)) ===
              app
          );
        })
      ) {
        found = true;
        p.stop();
      }
    },
  });
  return found;
}

function appOrigins(arg, dir, copyHelper, depth = 0) {
  if (!arg?.node || depth > 5) return [];
  const direct = appArgument(arg, dir);
  if (direct) return [direct];
  if (arg.isIdentifier()) {
    const binding = arg.scope.getBinding(arg.node.name);
    if (binding?.constant && binding.path.isVariableDeclarator())
      return appOrigins(binding.path.get('init'), dir, copyHelper, depth + 1);
  }
  if (arg.isConditionalExpression()) {
    const branches = ['consequent', 'alternate'].map(branch =>
      appOrigins(arg.get(branch), dir, copyHelper, depth + 1),
    );
    return branches.every(branch => branch.length) ? branches.flat() : [];
  }
  if (!arg.isMemberExpression() || member(arg.node) !== 'appDir') return [];

  // Follow the known fixture copy helper, not arbitrary appDir properties or
  // runtime path selection. Use the source fixture as the app's identity.
  let copy = arg.get('object').resolve();
  if (copy.isAwaitExpression()) copy = copy.get('argument');
  if (!copy.isCallExpression()) return [];
  const callee = copy.get('callee');
  if (!callee.isIdentifier()) return [];
  const specifier = callee.scope.getBinding(callee.node.name)?.path;
  if (
    !specifier?.isImportSpecifier() ||
    specifier.node.imported.name !== 'createIsolatedTestApp' ||
    path.resolve(dir, specifier.parent.source.value).replace(/\.js$/, '') !==
      copyHelper
  )
    return [];
  return appOrigins(copy.get('arguments')[0], dir, copyHelper, depth + 1);
}

function testPatterns(ast, file, apps, copyHelper, edge, redline) {
  const dir = path.dirname(file);
  const launched = [];
  const closed = new Set();
  const used = new Map();
  traverse(ast, {
    ImportDeclaration({ node }) {
      const spec = node.source.value;
      if (!spec.startsWith('.')) return;
      const target = path.resolve(path.dirname(file), spec);
      if (
        [...apps].some(
          app =>
            file.startsWith(app + path.sep) &&
            !target.startsWith(app + path.sep) &&
            !target.includes(`${path.sep}tests${path.sep}utils${path.sep}`),
        )
      )
        edge('SHARED_FIXTURE_HELPER', node);
    },
    'CallExpression|OptionalCallExpression'(p) {
      const { callee } = p.node;
      const method = member(callee);
      const binding = id =>
        id?.name && (p.scope.getBinding(id.name) ?? id.name);
      const source = p.scope.getBinding(callee.object?.name ?? callee.name)
        ?.path.parent.source?.value;
      if (
        (method === 'launch' &&
          (source === 'puppeteer' || callee.object.name === 'puppeteer')) ||
        (source === 'puppeteer' && callee.name === 'launch')
      ) {
        const assignment = p.findParent(
          parent => !parent.isAwaitExpression() && !parent.isTSAsExpression(),
        );
        launched.push([
          binding(assignment?.node.id ?? assignment?.node.left),
          p.node,
        ]);
      }
      if (method === 'close') closed.add(binding(callee.object));
      if (['launchApp', 'modernServe', 'modernBuild'].includes(callee.name)) {
        const origins = appOrigins(p.get('arguments')[0], dir, copyHelper);
        if (origins.length && origins.every(app => apps.has(app))) {
          const owner = p.getFunctionParent()?.node ?? ast.program;
          if (!used.has(owner)) used.set(owner, []);
          used.get(owner).push(new Set(origins));
        }
      }
    },
  });
  for (const [browser, node] of launched)
    if (!browser || !closed.has(browser)) redline('BROWSER_NOT_CLOSED', node);
  for (const [node, calls] of used) {
    // A call that selects one of several fixtures is still just one app.
    const projects = new Set(
      calls.flatMap((origins, i) =>
        calls.some(
          (other, j) => i !== j && [...origins].every(app => !other.has(app)),
        )
          ? [...origins]
          : [],
      ),
    );
    if (projects.size > 1)
      redline(
        'MULTI_APP',
        node,
        [...projects].map(app => path.basename(app)).join(', '),
      );
  }
}

// The framework runner intentionally excludes separate runner projects. A
// syntactically valid test there is still not a bindable E2E target.
export function runnerExcludes(repoRoot) {
  const config = path.join(repoRoot, 'tests/rstest.config.mts');
  if (!existsSync(config)) return () => undefined;
  const ast = parse(readFileSync(config, 'utf8'));
  const patterns = [];
  traverse(ast, {
    ObjectProperty({ node }) {
      if (
        (node.key.name ?? node.key.value) === 'exclude' &&
        node.value.type === 'ArrayExpression'
      ) {
        for (const entry of node.value.elements)
          if (entry?.type === 'StringLiteral') patterns.push(entry.value);
      }
    },
  });
  return file =>
    patterns.find(pattern =>
      path.matchesGlob(path.relative(path.dirname(config), file), pattern),
    );
}

export function scanIntegrationCompatibility(repoRoot, options = {}) {
  const { behaviors, bindings } = loadSuite({ ...options, repoRoot });
  const root = path.resolve(repoRoot, 'tests/integration');
  const copyHelper = path.resolve(repoRoot, 'tests/utils/modernTestUtils');
  const relative = file => path.relative(root, file);
  const excluded = runnerExcludes(repoRoot);
  const coverage = Object.entries(bindings).map(([behavior, { modern }]) => ({
    behavior,
    app: relative(path.resolve(repoRoot, modern.appDir)),
  }));
  const unboundBehaviors = [...behaviors.keys()].filter(
    title => !Object.hasOwn(bindings, title),
  );
  const result = {
    emptyShellDirs: [],
    ready: [],
    supportedEdge: [],
    redlineE2eFix: [],
    boundCoverage: {
      bound: {},
      unbound: [],
      behaviors: coverage.length,
      unboundBehaviors,
    },
    summary: { directories: 0, active: 0, configs: 0, tests: 0 },
  };
  for (const e of entries(root).filter(e => e.isDirectory())) {
    const dir = path.join(root, e.name);
    result.summary.directories++;
    if (entries(dir).every(item => item.isDirectory() && output(item.name))) {
      result.emptyShellDirs.push(e.name);
      continue;
    }
    result.summary.active++;
    const apps = new Set();
    const files = [];
    inventory(dir, files, apps);
    const item = {
      directory: e.name,
      apps: [...apps].map(relative).sort(),
      supportedEdge: [],
      redlineE2eFix: [],
    };
    for (const app of apps) {
      if (app !== dir && !existsSync(path.join(app, 'node_modules')))
        item.supportedEdge.push({
          code: 'MISSING_SUBFIXTURE_MODULES',
          file: relative(app),
        });
      const parent = path.dirname(app);
      const hostRoot =
        path.basename(parent) === 'fixtures' ? path.dirname(parent) : parent;
      if (
        app !== dir &&
        files.some(
          f =>
            testFile.test(f) &&
            [
              hostRoot,
              path.join(hostRoot, 'test'),
              path.join(hostRoot, 'tests'),
            ].includes(path.dirname(f)),
        )
      )
        item.supportedEdge.push({
          code: 'SHARED_FIXTURE_ROOT',
          file: relative(app),
        });
    }
    for (const file of files) {
      const test = testFile.test(file);
      result.summary[test ? 'tests' : 'configs']++;
      const add = group => (code, node, message) =>
        item[group].push({
          code,
          file: relative(file),
          line: node.loc.start.line,
          ...(message && { message }),
        });
      const edge = add('supportedEdge');
      const redline = add('redlineE2eFix');
      try {
        const ast = parse(readFileSync(file, 'utf8'));
        for (const { code, rule, line } of inspectTest(file, ast, repoRoot))
          if (code === 'INTERNAL_COUPLING' || code === 'FORBIDDEN_TEST_PATTERN')
            item.redlineE2eFix.push({
              code,
              file: relative(file),
              line,
              message: rule,
            });
        if (test) {
          const pattern = excluded(file);
          if (pattern)
            redline(
              'RUNNER_EXCLUDED',
              ast.program,
              `Not a framework E2E: ${pattern}`,
            );
          testPatterns(ast, file, apps, copyHelper, edge, redline);
        } else configEdges(ast, edge);
      } catch (error) {
        item.redlineE2eFix.push({
          code: 'SCAN_FAILED',
          file: relative(file),
          message: error.message,
        });
      }
    }
    const bound = coverage.filter(c => c.app.split(path.sep)[0] === e.name);
    if (bound.length) result.boundCoverage.bound[e.name] = bound;
    else result.boundCoverage.unbound.push(e.name);
    const group = item.redlineE2eFix.length
      ? 'redlineE2eFix'
      : item.supportedEdge.length
        ? 'supportedEdge'
        : 'ready';
    result[group].push(item);
  }
  return result;
}

export function formatIntegrationScan(r) {
  const { directories, active, configs, tests } = r.summary;
  const { bound, unbound, behaviors } = r.boundCoverage;
  const groups = ['ready', 'supportedEdge', 'redlineE2eFix'];
  const lines = [
    `Integration scan: ${directories} directories, ${active} active, ${r.emptyShellDirs.length} empty shells`,
    `${configs} configs, ${tests} test files. ${Object.keys(bound).length} bound directories (${behaviors} behaviors), ${unbound.length} unbound.`,
    `Bound: ${
      Object.entries(bound)
        .map(([dir, cases]) => `${dir} (${cases.length})`)
        .join(', ') || 'none'
    }`,
    ...(r.boundCoverage.unboundBehaviors.length
      ? [`Unbound behaviors: ${r.boundCoverage.unboundBehaviors.join(', ')}`]
      : []),
    `Empty shells: ${r.emptyShellDirs.join(', ') || 'none'}`,
    '',
    '| Classification | Directories | Findings |',
    '| --- | --- | --- |',
  ];
  for (const group of groups) {
    const byReason = new Map();
    for (const item of r[group]) {
      const reasons =
        [
          ...new Set(
            (item[group] ?? []).map(f =>
              f.message && f.code === 'INTERNAL_COUPLING' ? f.message : f.code,
            ),
          ),
        ]
          .sort()
          .join(', ') || '—';
      if (!byReason.has(reasons)) byReason.set(reasons, []);
      byReason.get(reasons).push(item.directory);
    }
    for (const [reasons, dirs] of byReason)
      lines.push(
        `| ${group} (${r[group].length}) | ${dirs.join(', ')} | ${reasons} |`,
      );
  }
  return lines.join('\n');
}
