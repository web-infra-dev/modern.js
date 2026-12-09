import assert from 'node:assert/strict';
import path from 'node:path';
import { parseSync, traverse } from '@babel/core';

function parse(source) {
  return parseSync(source, {
    configFile: false,
    babelrc: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
  });
}

const member = node =>
  node?.computed ? node.property.value : node?.property?.name;

export function inspectTest(testFile, source) {
  const violations = [];
  function report(node, code, rule) {
    violations.push({ line: node.loc.start.line, code, rule });
  }
  function checkImport(source) {
    if (!source?.node) return;
    const value = source.evaluate().value;
    if (typeof value !== 'string') return;
    const resolved = path.resolve(path.dirname(testFile), value);
    if (
      /(?:^|\/)packages\/.+\/src(?:\/|$)/.test(resolved) ||
      /^(?![./])(?:@[^/]+\/)?[^/]+\/src(?:\/|$)/.test(value)
    ) {
      report(source.node, 'INTERNAL_COUPLING', 'package source import');
    }
  }

  function checkCall(p) {
    const { callee } = p.node;
    let root = callee;
    let modifier;
    while (root.object || root.callee || root.tag) {
      const name = member(root);
      if (['skip', 'only', 'todo'].includes(name)) modifier = name;
      root = root.object ?? root.callee ?? root.tag;
    }
    const imported = p.scope.getBinding(root.name)?.path.node.imported;
    const name = imported?.name ?? root.name;
    if (modifier && ['test', 'it', 'describe'].includes(name)) {
      report(p.node, 'FORBIDDEN_TEST_PATTERN', modifier);
    }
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

  traverse(parse(source), {
    'CallExpression|OptionalCallExpression': checkCall,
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

export function appendConfig(source, fragment) {
  const declaration = parse(source).program.body.find(
    n => n.type === 'ExportDefaultDeclaration',
  )?.declaration;
  const object =
    declaration?.type === 'CallExpression'
      ? declaration.arguments[0]
      : declaration;
  assert.equal(
    object?.type,
    'ObjectExpression',
    'Expected an exported config object',
  );
  const last = object.properties.at(-1);
  const comma = last && object.extra?.trailingComma === undefined ? ',' : '';
  const offset = object.end - 1;
  const result =
    source.slice(0, offset) +
    comma +
    '\n' +
    fragment +
    '\n' +
    source.slice(offset);
  parse(result);
  return result;
}
