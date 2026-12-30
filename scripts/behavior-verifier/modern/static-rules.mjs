import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, traverse } from '@babel/core';

export function parse(source) {
  return parseSync(source, {
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
  });
}

const repo = fileURLToPath(new URL('../../../', import.meta.url));
export const member = node =>
  node?.computed ? node.property.value : node?.property?.name;

// A spread without the key preserves the previous value. An unknown spread
// can override it, so only a later explicit property can restore certainty.
export function effectiveProperty(arg, key, readValue, previous, depth = 0) {
  if (!arg?.node || depth > 10) return;
  const resolved = arg.resolve();
  const { confident, value } = resolved.evaluate();
  if (confident) {
    return value && typeof value === 'object' && Object.hasOwn(value, key)
      ? value[key]
      : previous;
  }
  if (!resolved.isObjectExpression()) return;
  let result = previous;
  for (const prop of resolved.get('properties')) {
    if (prop.isSpreadElement()) {
      result = effectiveProperty(
        prop.get('argument'),
        key,
        readValue,
        result,
        depth + 1,
      );
    } else if (prop.node.computed) {
      result = undefined;
    } else if (propKey(prop.node) === key) {
      result = prop.isObjectProperty()
        ? readValue(prop.get('value'))
        : undefined;
    }
  }
  return result;
}

function listenPort(arg) {
  const value = arg?.evaluate().value;
  if (typeof value === 'number' || typeof value === 'string') return value;
  let port = effectiveProperty(arg, 'port', p => p.evaluate().value);
  if (!arg?.isIdentifier() || !arg.resolve().isObjectExpression()) return port;

  // A constant binding can still have mutable properties. Only follow direct
  // assignments in the same statement list, stopping at this listen call.
  const binding = arg.scope.getBinding(arg.node.name);
  if (
    !binding.path.isVariableDeclarator() ||
    !binding.path.get('init').isObjectExpression()
  )
    return;
  const call = arg.getStatementParent();
  for (const ref of binding.referencePaths) {
    if (ref === arg) continue;
    if (ref.getFunctionParent() !== arg.getFunctionParent()) return;
    if (ref.node.start > arg.node.start) continue;
    const property = ref.parentPath;
    if (!property.isMemberExpression({ object: ref.node })) return;
    const key = member(property.node);
    if (key !== undefined && key !== 'port') continue;
    const assignment = property.parentPath;
    if (
      key !== 'port' ||
      !assignment.isAssignmentExpression({
        left: property.node,
        operator: '=',
      }) ||
      !assignment.parentPath.isExpressionStatement() ||
      assignment.parentPath.parentPath !== call.parentPath ||
      assignment.parentPath.key >= call.key
    )
      return;
    port = assignment.get('right').evaluate().value;
  }
  return port;
}

export function inspectTest(testFile, source, root = repo) {
  const packages = path.join(root, 'packages') + path.sep;
  const violations = [];
  function report(node, code, rule) {
    violations.push({ line: node.loc.start.line, code, rule });
  }
  function checkImport(source) {
    if (!source?.node) return;
    const value = source.evaluate().value;
    if (typeof value !== 'string') return;
    const resolved = path.resolve(root, path.dirname(testFile), value);
    if (/^\.\.?\//.test(value) && resolved.startsWith(packages)) {
      report(
        source.node,
        'INTERNAL_COUPLING',
        'package internal relative import',
      );
    } else if (
      /(?:^|\/)packages\/.+\/src(?:\/|$)/.test(resolved) ||
      /^(?![./])(?:@[^/]+\/)?[^/]+\/src(?:\/|$)/.test(value)
    ) {
      report(source.node, 'INTERNAL_COUPLING', 'package source import');
    }
  }

  const suites = new Map();
  const roles = new WeakMap();
  function checkRace(p, name, importSource) {
    const { callee } = p.node;
    const method = member(callee);
    const fn = method ?? name;
    const race = rule => report(p.node, 'RACE_ANTI_PATTERN', rule);
    if (
      ['sleep', 'setTimeout'].includes(fn) &&
      (callee.name ||
        ['globalThis', 'window', 'global', 'timers'].includes(
          callee.object?.name,
        ) ||
        /^(?:node:)?timers(?:\/promises)?$/.test(importSource))
    )
      race('fixed timing wait');

    const launch = ['launchApp', 'modernServe'].includes(fn);
    if (launch || method === 'listen') {
      const arg = p.get('arguments')[launch ? 1 : 0];
      const port = launch ? arg?.evaluate().value : listenPort(arg);
      if (
        (Number.isInteger(port) && port > 0) ||
        (typeof port === 'string' && /^[1-9]\d*$/.test(port))
      )
        race('hardcoded port');
    }

    if (['describe', 'beforeAll', 'test', 'it'].includes(name))
      roles.set(p.node, name);
    const server =
      launch || method === 'listen' || fn === 'runModernCommandDev';
    if (
      !server &&
      ![
        'copyFile',
        'copyFileSync',
        'cp',
        'cpSync',
        'writeFile',
        'writeFileSync',
        'outputFile',
        'outputJSON',
        'appendFile',
        'appendFileSync',
        'rename',
        'renameSync',
      ].includes(fn)
    )
      return;
    const owner = p.findParent(q => roles.has(q.node));
    const role = roles.get(owner?.node);
    if (server ? role !== 'beforeAll' : !['test', 'it'].includes(role)) return;
    for (const ancestor of owner.getAncestry()) {
      const suite = ancestor.node;
      if (roles.get(suite) !== 'describe' && !ancestor.isProgram()) continue;
      if (!suites.has(suite)) suites.set(suite, {});
      const state = suites.get(suite);
      if (server) {
        state.launch ??= p.node;
        break;
      }
      // Tests inherit beforeAll hooks from every enclosing suite.
      state.writes = true;
    }
  }

  function checkCall(p) {
    const { callee } = p.node;
    let root = callee;
    while (root.object || root.callee || root.tag) {
      root = root.object ?? root.callee ?? root.tag;
    }
    const binding = p.scope.getBinding(root.name)?.path;
    const name = binding?.node.imported?.name ?? root.name;
    checkRace(p, name, binding?.parent.source?.value);
    const source = p.get('arguments')[0];
    if (
      member(callee) === 'mock' &&
      ['rs', 'rstest', 'jest', 'vi'].includes(name)
    ) {
      const spec = source?.evaluate().value;
      if (typeof spec === 'string' && /^(?:@modern-js\/|\.\.?\/)/.test(spec)) {
        report(p.node, 'INTERNAL_COUPLING', 'internal mock');
      }
    }
    if (callee.name === 'require' || callee.type === 'Import')
      checkImport(source);
  }

  traverse(typeof source === 'string' ? parse(source) : source, {
    'CallExpression|OptionalCallExpression': checkCall,
    'MemberExpression|OptionalMemberExpression'(p) {
      const modifier = member(p.node);
      if (!['skip', 'only', 'todo'].includes(modifier)) return;
      let root = p.node.object;
      while (root.object || root.callee || root.tag)
        root = root.object ?? root.callee ?? root.tag;
      const imported = p.scope.getBinding(root.name)?.path.node.imported;
      if (['test', 'it', 'describe'].includes(imported?.name ?? root.name))
        report(p.node, 'FORBIDDEN_TEST_PATTERN', modifier);
    },
    'ImportDeclaration|ExportAllDeclaration|ExportNamedDeclaration'(p) {
      checkImport(p.get('source'));
    },
    TSExternalModuleReference(p) {
      checkImport(p.get('expression'));
    },
    TSImportType(p) {
      checkImport(p.get('argument'));
    },
    'StringLiteral|TemplateElement'(p) {
      const value = p.node.value?.cooked ?? p.node.value;
      if (
        typeof value !== 'string' ||
        !/(?:^|[/\\])\.modern-js(?:[/\\]|$)/.test(value)
      )
        return;
      // Allow removal, including paths constructed with path.join/resolve.
      const operation = p.findParent(
        ({ node }) =>
          node.type === 'CallExpression' &&
          !['join', 'resolve'].includes(
            node.callee.name ?? member(node.callee),
          ),
      );
      const fn = operation?.node.callee;
      if (!['rm', 'rmSync'].includes(fn?.name ?? member(fn))) {
        report(p.node, 'INTERNAL_COUPLING', 'temporary directory');
      }
    },
  });
  for (const { launch, writes } of suites.values())
    if (launch && writes)
      report(launch, 'RACE_ANTI_PATTERN', 'stateful beforeAll server');
  return violations;
}

function propKey(prop) {
  if (!['ObjectProperty', 'ObjectMethod'].includes(prop.type) || prop.computed)
    return;
  return prop.key.type === 'Identifier'
    ? prop.key.name
    : prop.key.type === 'StringLiteral'
      ? prop.key.value
      : undefined;
}

// Read literal tempDir settings without executing fixture configuration.
export function configuredTempDirs(source, app) {
  const dirs = new Set();
  traverse(parse(source), {
    ObjectProperty({ node }) {
      if (propKey(node) !== 'tempDir') return;
      const value = node.value;
      if (value.type === 'StringLiteral')
        dirs.add(path.resolve(app, value.value));
      else if (
        value.type === 'CallExpression' &&
        ['join', 'resolve'].includes(member(value.callee))
      ) {
        const args = value.arguments.map(arg =>
          arg.type === 'StringLiteral'
            ? arg.value
            : arg.type === 'Identifier' && arg.name === '__dirname'
              ? app
              : undefined,
        );
        if (args.every(arg => arg !== undefined)) {
          const dir =
            member(value.callee) === 'join'
              ? path.join(...args)
              : path.resolve(app, ...args);
          dirs.add(path.resolve(app, dir));
        }
      }
    },
  });
  return dirs;
}

function configTarget(node) {
  switch (node?.type) {
    case 'ObjectExpression':
      return node;
    case 'CallExpression':
      return node.arguments.length ? configTarget(node.arguments[0]) : node;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      if (node.body.type !== 'BlockStatement') return configTarget(node.body);
      const returns = [];
      traverse(node.body, {
        noScope: true,
        Function(p) {
          p.skip();
        },
        ReturnStatement(p) {
          returns.push(p.node);
        },
      });
      if (returns.length === 1 && node.body.body.includes(returns[0]))
        return configTarget(returns[0].argument);
      break;
    }
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return configTarget(node.expression);
  }
  throw new Error(
    `Cannot merge config: expected an exported config object, config call, or function with one top-level object return (got ${node?.type ?? 'no default export'})`,
  );
}

export function appendConfig(source, fragment) {
  const declaration = parse(source).program.body.find(
    n => n.type === 'ExportDefaultDeclaration',
  )?.declaration;
  const root = configTarget(declaration);
  const patchSource = `({${fragment}})`;
  const patch = parse(patchSource).program.body[0]?.expression;
  assert.equal(
    patch?.type,
    'ObjectExpression',
    'Expected a config property fragment',
  );
  const edits = [];
  function merge(target, addition) {
    const existing = new Map();
    for (const prop of target.properties) {
      const key = propKey(prop);
      if (key !== undefined) existing.set(key, prop);
    }
    const added = [];
    for (const prop of addition.properties) {
      const key = propKey(prop);
      const match = key !== undefined ? existing.get(key) : undefined;
      if (
        match?.value?.type === 'ObjectExpression' &&
        prop.value?.type === 'ObjectExpression'
      ) {
        merge(match.value, prop.value);
      } else if (match?.value && !match.shorthand && prop.value) {
        edits.push({
          start: match.value.start,
          end: match.value.end,
          text: patchSource.slice(
            prop.value.extra?.parenStart ?? prop.value.start,
            prop.end,
          ),
        });
      } else if (match) {
        edits.push({
          start: match.start,
          end: match.end,
          text: patchSource.slice(prop.start, prop.end),
        });
      } else {
        added.push(patchSource.slice(prop.start, prop.end));
      }
    }
    if (!added.length) return;
    const last = target.properties.at(-1);
    const end = target.end - 1;
    const suffix =
      last &&
      source.slice(last.end, end).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    const comma = last && !suffix.includes(',') ? ',' : '';
    edits.push({ start: end, end, text: `${comma}\n${added.join(',\n')}\n` });
  }
  if (root.type === 'CallExpression') {
    const end = root.end - 1;
    edits.push({ start: end, end, text: `{${fragment}\n}` });
  } else merge(root, patch);
  let result = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + text + result.slice(end);
  }
  parse(result);
  return result;
}
