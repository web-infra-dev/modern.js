import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { omitPropertyExpression } from './mutation-runtime.mjs';

const { parseSync, types } = createRequire(
  new URL('../../../package.json', import.meta.url),
)('@babel/core');

function memberChain(node) {
  if (types.isIdentifier(node)) return node.name;
  if (!types.isMemberExpression(node, { computed: false })) return;
  const prefix = memberChain(node.object);
  if (prefix && types.isIdentifier(node.property))
    return `${prefix}.${node.property.name}`;
}

export function createOmitPropertyMutant(source, filePath, mutation) {
  const { file, spread, property, expectedAssertion } = mutation;
  const ast = parseSync(source, { babelrc: false, configFile: false });
  const matches = [];
  types.traverseFast(ast, node => {
    if (!types.isObjectExpression(node)) return;
    for (const item of node.properties) {
      if (types.isSpreadElement(item) && memberChain(item.argument) === spread)
        matches.push(item.argument);
    }
  });
  assert.equal(
    matches.length,
    1,
    `Expected one object spread of ${spread} in ${file}, found ${matches.length}`,
  );
  const { start, end, loc } = matches[0];
  const before = source.slice(start, end);
  return {
    id: `${file}:${start}-${end}:omitProperty=${property}`,
    operator: 'omitProperty',
    targetRuntime: 'node',
    required: true,
    filePath,
    start,
    end,
    line: loc.start.line,
    before,
    after: omitPropertyExpression(before, property),
    property,
    expectedAssertion,
  };
}
