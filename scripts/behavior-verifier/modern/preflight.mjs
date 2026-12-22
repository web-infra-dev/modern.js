import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { traverse } from '@babel/core';
import { validateBinding } from './adapter.mjs';
import {
  checkStyleControlTarget,
  planStyleMutation,
} from './style-mutation.mjs';
import { runnerExcludes } from './integration-scan.mjs';
import { appendConfig, inspectTest, member, parse } from './static-rules.mjs';
import { isOutputDir, repo } from './workspace.mjs';
export {
  scanIntegrationCompatibility,
  formatIntegrationScan,
} from './integration-scan.mjs';

const read = file => readFileSync(file, 'utf8');
const stat = file => statSync(file, { throwIfNoEntry: false });
const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);

// Only claim a full title when every enclosing suite has a literal title.
// Collection helpers and parameterized titles are resolved by the runner.
function registration(p) {
  let fn = p.node.callee;
  let each = false;
  while (fn.object || fn.callee || fn.tag) {
    each ||= member(fn) === 'each';
    fn = fn.object ?? fn.callee ?? fn.tag;
  }
  const binding = p.scope.getBinding(fn.name);
  const name = binding?.path.node.imported?.name ?? fn.name;
  if (!['test', 'it', 'describe'].includes(name)) return;
  const arg = p.node.arguments[0];
  let title;
  if (!each && arg?.type === 'StringLiteral') title = arg.value;
  if (!each && arg?.type === 'TemplateLiteral' && !arg.expressions.length)
    title = arg.quasis[0].value.cooked;
  return { name, title };
}

function testInfo(ast) {
  const titles = [];
  const imports = [];
  let dynamic = false;
  function addImport(p) {
    const spec = p?.node && p.evaluate().value;
    if (typeof spec === 'string' && /^\.\.?\//.test(spec)) imports.push(spec);
  }
  traverse(ast, {
    'ImportDeclaration|ExportAllDeclaration|ExportNamedDeclaration'(p) {
      addImport(p.get('source'));
      if (p.isImportDeclaration() && !p.node.specifiers.length) dynamic = true;
    },
    TSExternalModuleReference(p) {
      addImport(p.get('expression'));
    },
    'CallExpression|OptionalCallExpression'(p) {
      const fn = p.node.callee;
      if (fn.name === 'require' || fn.type === 'Import')
        addImport(p.get('arguments')[0]);
      const test = registration(p);
      if (!test) {
        // An imported function invoked at collection time may register cases.
        const owner = p.getFunctionParent();
        const binding = p.scope.getBinding(fn.name ?? fn.object?.name);
        const init = binding?.path.node.init;
        const from =
          binding?.path.parent.source?.value ??
          (init?.callee?.name === 'require' && init.arguments[0]?.value);
        if (
          (!owner ||
            (owner.parentPath.isCallExpression() &&
              registration(owner.parentPath)?.name === 'describe')) &&
          typeof from === 'string' &&
          !/^(?:node:|path$|fs$|@rstest\/core$)/.test(from)
        )
          dynamic = true;
        return;
      }
      if (test.title === undefined) {
        dynamic = true;
        return;
      }
      if (test.name === 'describe') {
        // describe('suite', importedRegistrar) has no lexical test calls.
        if (
          !['ArrowFunctionExpression', 'FunctionExpression'].includes(
            p.node.arguments[1]?.type,
          )
        )
          dynamic = true;
        return;
      }
      const parts = [test.title];
      for (let fn = p.getFunctionParent(); fn; fn = fn.getFunctionParent()) {
        const suite =
          fn.parentPath.isCallExpression() && registration(fn.parentPath);
        if (suite?.name !== 'describe' || suite.title === undefined) {
          dynamic = true;
          return;
        }
        parts.unshift(suite.title);
      }
      titles.push(parts);
    },
  });
  return { titles, dynamic, imports };
}

const extensions = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
];
function resolveImport(base) {
  const stems = [base, path.join(base, 'index')];
  if (/\.[cm]?jsx?$/.test(base)) stems.push(base.replace(/\.[cm]?jsx?$/, ''));
  return stems
    .flatMap(s => [s, ...extensions.map(ext => s + ext)])
    .find(f => stat(f)?.isFile());
}

// Mirror prepare(): the app, tests/utils and shared helpers are copied, not
// sibling fixtures/* apps. The bound test itself gets an explicit fallback copy.
function wouldCopy(file, app, fixture) {
  const inApp = inside(app, file);
  const segments = path.relative(inApp ? app : fixture, file).split(path.sep);
  const [first] = segments;
  if (!inApp && first === 'fixtures') return false;
  // createIsolatedTestApp filters only the app's top level. The explicit
  // shared/test helper copies, in contrast, apply their filter recursively.
  if (inApp && !['test', 'tests'].includes(first)) {
    return first !== 'node_modules' && !isOutputDir(path.join(app, first));
  }
  let dir = inApp ? app : fixture;
  for (const part of segments.slice(0, -1)) {
    dir = path.join(dir, part);
    if (part === 'node_modules' || isOutputDir(dir)) return false;
  }
  return true;
}

function checkIsolation(root, fixture, app, test, info, inspect, fail) {
  const utils = path.join(root, 'tests/utils');
  const seen = new Set([test]);
  function visit(file, imports) {
    for (const spec of imports) {
      const base = path.resolve(path.dirname(file), spec);
      const error = message =>
        fail(
          'PREFLIGHT_ISOLATION',
          `${path.relative(root, file)}: ${spec} (${message})`,
        );
      if (!inside(fixture, base) && !inside(utils, base)) {
        error('outside fixtureRoot');
        continue;
      }
      const helper = resolveImport(base);
      if (!helper) {
        error('not found');
        continue;
      }
      // Canonicalize both ends: macOS tmpdir can itself be a symlink.
      const real = realpathSync(helper);
      const shared = inside(utils, helper);
      if (
        !inside(realpathSync(shared ? utils : fixture), real) ||
        (!shared && helper !== test && !wouldCopy(helper, app, fixture))
      ) {
        error('not copied by prepare');
        continue;
      }
      if (seen.has(helper) || shared || !/\.[cm]?[jt]sx?$/.test(helper))
        continue;
      seen.add(helper);
      visit(helper, inspect(helper).info.imports);
    }
  }
  visit(test, info.imports);
}

function listMatchingTests({ repoRoot, testFile, testNamePattern }) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'behavior-list-'));
  try {
    const json = path.join(tmp, 'items.json');
    const cwd = path.join(repoRoot, 'tests');
    execFileSync(
      path.join(repo, 'node_modules/.bin/rstest'),
      [
        'list',
        path.relative(cwd, path.resolve(repoRoot, testFile)),
        '--testNamePattern',
        testNamePattern,
        '--json',
        json,
      ],
      { cwd, timeout: 30_000, stdio: 'pipe' },
    );
    const target = realpathSync(path.resolve(repoRoot, testFile));
    const items = JSON.parse(read(json));
    return items.filter(
      item =>
        item.type === 'case' &&
        realpathSync(path.resolve(cwd, item.file)) === target,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function preflightBindings(
  selectedEntries,
  bindings,
  { repoRoot = repo, listTests = listMatchingTests } = {},
) {
  const root = path.resolve(repoRoot);
  const failures = [];
  const cache = new Map();
  let excluded;
  function inspect(file) {
    if (!cache.has(file)) {
      const ast = parse(read(file));
      cache.set(file, {
        violations: inspectTest(file, ast, root),
        info: testInfo(ast),
      });
    }
    return cache.get(file);
  }
  for (const { title: behavior } of selectedEntries) {
    const binding = bindings[behavior];
    const testFile = binding?.modern?.testFile ?? null;
    const checks = [];
    const fail = (code, message, extra) =>
      checks.push({ code, message, ...extra });
    const attempt = (code, fn, extra) => {
      try {
        return fn();
      } catch (error) {
        fail(code, error.message, extra);
      }
    };
    attempt('PREFLIGHT_SCHEMA', () => validateBinding(binding));
    if (!checks.length) {
      const { modern, control, matrix = [] } = binding;
      const test = path.resolve(root, testFile);
      const app = path.resolve(root, modern.appDir);
      const fixture = path.resolve(root, modern.fixtureRoot ?? modern.appDir);
      const config = path.join(app, modern.configFile ?? 'modern.config.ts');
      const pathCheck = (file, dir = false) => {
        if (dir ? stat(file)?.isDirectory() : stat(file)?.isFile()) return true;
        fail(
          'PREFLIGHT_PATH',
          `Expected ${dir ? 'directory' : 'file'}: ${path.relative(root, file)}`,
        );
        return false;
      };
      pathCheck(app, true);
      if (fixture !== app) pathCheck(fixture, true);
      const contained =
        fixture.startsWith(path.join(root, 'tests') + path.sep) &&
        inside(fixture, app) &&
        inside(fixture, test);
      if (!contained)
        fail(
          'PREFLIGHT_ISOLATION',
          'Expected app and test inside a fixture under tests/',
        );
      attempt('PREFLIGHT_RUNNER_CONFIG', () => {
        excluded ??= runnerExcludes(root);
        const pattern = excluded(test);
        if (pattern)
          fail(
            'PREFLIGHT_RUNNER_EXCLUDED',
            `Framework runner excludes ${pattern}`,
          );
      });
      const parsed =
        pathCheck(test) && attempt('PREFLIGHT_PARSE', () => inspect(test));
      if (parsed) {
        for (const { code, rule, line } of parsed.violations)
          fail(code, rule, { line });
        if (contained)
          attempt('PREFLIGHT_ISOLATION', () =>
            checkIsolation(
              root,
              fixture,
              app,
              test,
              parsed.info,
              inspect,
              fail,
            ),
          );
      }
      if (modern.configFile || matrix.length) pathCheck(config);
      if (['configReplace', 'removeFile'].includes(control.type)) {
        const target = binding.styleMutation
          ? contained &&
            attempt('PREFLIGHT_CONTROL', () =>
              checkStyleControlTarget(app, binding),
            )
          : control.file
            ? path.join(app, control.file)
            : config;
        if (target && pathCheck(target) && control.type === 'configReplace')
          attempt('PREFLIGHT_CONTROL', () => {
            const count = read(target).split(control.from).length - 1;
            if (count !== 1)
              fail(
                'PREFLIGHT_CONTROL',
                `Expected control.from exactly once in ${path.relative(root, target)}, found ${count}`,
              );
          });
      }
      if (contained && binding.styleMutation) {
        attempt('PREFLIGHT_STYLE_MUTATION', () =>
          planStyleMutation(app, binding),
        );
      }
      for (const entry of matrix)
        attempt(
          'PREFLIGHT_MATRIX',
          () => appendConfig(read(config), entry.configAppend),
          { variant: entry.name },
        );
      const { testNamePattern } = modern;
      if (parsed && testNamePattern && !checks.length) {
        const regex = new RegExp(testNamePattern);
        const separator = testNamePattern.includes('>') ? ' > ' : ' ';
        if (
          !parsed.info.titles.some(parts => regex.test(parts.join(separator)))
        ) {
          try {
            // listTests returns filtered cases (or their count). An empty
            // array is truthy but is never evidence of a matching test.
            const matches = parsed.info.dynamic
              ? await listTests({ repoRoot: root, testFile, testNamePattern })
              : 0;
            const count = Array.isArray(matches) ? matches.length : matches;
            if (!Number.isSafeInteger(count) || count < 0)
              throw new Error('Expected a count or list of matching tests');
            if (count === 0)
              fail(
                'PREFLIGHT_NO_MATCHING_TEST',
                `No test matches ${testNamePattern}`,
              );
          } catch (error) {
            fail('PREFLIGHT_LIST_FAILED', error.message);
          }
        }
      }
    }
    if (checks.length) failures.push({ behavior, testFile, checks });
  }
  return { ok: !failures.length, checked: selectedEntries.length, failures };
}

export function formatPreflight(result) {
  return [
    `Gate 0 ${result.ok ? 'PASS' : 'FAIL'}: ${result.checked} bindings checked, ${result.failures.length} failed`,
    ...result.failures.flatMap(f => [
      `${f.behavior} (${f.testFile})`,
      ...f.checks.map(
        c =>
          `  ${c.code}: ${c.message}${c.variant ? ` [${c.variant}]` : ''}${c.line ? ` (line ${c.line})` : ''}`,
      ),
    ]),
  ].join('\n');
}
