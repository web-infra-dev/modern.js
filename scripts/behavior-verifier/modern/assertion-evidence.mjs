import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { traverse } from '@babel/core';
import { realPath } from '../core/mutation-runtime.mjs';
import { parse } from './static-rules.mjs';

export function findAssertion(source, label) {
  const sites = [];
  traverse(parse(source), {
    CallExpression(call) {
      if (
        !call.get('callee').isIdentifier({ name: 'expect' }) ||
        !call.get('arguments')[1]?.isStringLiteral({ value: label })
      )
        return;
      const registration = call.getFunctionParent()?.parentPath;
      if (
        !registration?.isCallExpression() ||
        !['test', 'it'].some(name =>
          registration.get('callee').isIdentifier({ name }),
        )
      )
        return;
      let chain = call;
      while (chain.parentPath.isMemberExpression({ object: chain.node }))
        chain = chain.parentPath;
      const matcher = chain.parentPath;
      if (
        chain !== call &&
        !chain.node.computed &&
        matcher.isCallExpression({ callee: chain.node })
      ) {
        // Only the matcher access is the failure site. The expect or matcher
        // arguments may themselves contain a different assertion.
        sites.push({
          start: chain.node.object.loc.end,
          end: chain.node.loc.end,
        });
      }
    },
  });
  assert.equal(
    sites.length,
    1,
    `Expected one labeled expect assertion (${label}) in the bound test, found ${sites.length}`,
  );
  const { start, end } = sites[0];
  return { start, end };
}

function atAssertion(stack, testFile, { start, end }) {
  const frame = stack
    ?.split('\n')
    .find(line => line.trimStart().startsWith('at '));
  const position = frame?.match(/:(\d+):(\d+)\)?$/);
  if (!position) return false;
  const location = frame.slice(0, position.index).trimStart();
  const file = realPath(testFile);
  if (
    ![testFile, file, pathToFileURL(file).href].some(
      name => location === `at ${name}` || location.endsWith(` (${name}`),
    )
  )
    return false;
  const line = Number(position[1]);
  const column = Number(position[2]) - 1;
  return (
    (line > start.line || (line === start.line && column >= start.column)) &&
    (line < end.line || (line === end.line && column < end.column))
  );
}

export function attributeFailure(details, testFile, label, site) {
  if (!details) return { reason: 'Missing structured Rstest failure evidence' };
  const { failedCases, otherErrors } = details;
  if (otherErrors.length)
    return { reason: 'Rstest reported file or unhandled errors', otherErrors };
  const [test] = failedCases;
  if (
    failedCases.length !== 1 ||
    realPath(test.path) !== realPath(testFile) ||
    test.errors.length !== 1 ||
    test.retried
  )
    return { reason: 'Expected one assertion failure in the bound test' };
  const [{ name, message, stack }] = test.errors;
  if (
    name !== 'AssertionError' ||
    !message.startsWith(`${label}: `) ||
    !atAssertion(stack, testFile, site)
  )
    return {
      reason: 'Failure did not come from the expected assertion',
      message,
    };
  return { assertion: label, test: test.name, message };
}
