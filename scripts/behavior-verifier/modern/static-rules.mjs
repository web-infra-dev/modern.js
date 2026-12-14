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

  function checkCall(p) {
    const { callee } = p.node;
    let root = callee;
    while (root.object || root.callee || root.tag) {
      root = root.object ?? root.callee ?? root.tag;
    }
    const imported = p.scope.getBinding(root.name)?.path.node.imported;
    const name = imported?.name ?? root.name;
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
