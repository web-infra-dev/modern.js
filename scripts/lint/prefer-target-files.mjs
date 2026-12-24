function nameOf(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') {
    return node.computed ? node.property.value : node.property.name;
  }
}

function isTargetTest(node) {
  switch (node.type) {
    case 'UnaryExpression':
      return node.operator === '!'
        ? isTargetTest(node.argument)
        : node.operator === 'typeof' &&
            ['window', 'document'].includes(node.argument.name);
    case 'LogicalExpression':
      // A runtime flag mixed into the test cannot be resolved by file suffix.
      return (
        (node.operator === '&&' || node.operator === '||') &&
        isTargetTest(node.left) &&
        isTargetTest(node.right)
      );
    case 'BinaryExpression':
      return (
        ['===', '!==', '==', '!='].includes(node.operator) &&
        (isTargetTest(node.left) || isTargetTest(node.right))
      );
    case 'CallExpression':
      return (
        node.callee.type === 'Identifier' &&
        node.arguments.length === 0 &&
        ['isBrowser', 'isServer', 'isNode'].includes(node.callee.name)
      );
    case 'MemberExpression':
      // MODERN_SSR_ENV also selects edge streams for RSC on Node.
      // That distinction is independent of the bundler's target.
      return (
        nameOf(node) === 'MODERN_TARGET' &&
        nameOf(node.object) === 'env' &&
        node.object.object?.name === 'process'
      );
    default:
      return false;
  }
}

function isImplementation(node) {
  if (!node) return false;
  switch (node.type) {
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSSatisfiesExpression':
      return isImplementation(node.expression);
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
    case 'ImportExpression':
      return true;
    case 'CallExpression': {
      const name = nameOf(node.callee);
      if (name === 'then')
        return node.callee.object?.type === 'ImportExpression';
      return (
        (name === 'forwardRef' || name === 'memo') &&
        (node.callee.type === 'Identifier' ||
          node.callee.object?.name === 'React')
      );
    }
    default:
      return false;
  }
}

function returnedValue(statement) {
  if (statement?.type === 'BlockStatement') statement = statement.body.at(-1);
  return statement?.type === 'ReturnStatement' ? statement.argument : undefined;
}

export const preferTargetFiles = {
  meta: {
    type: 'suggestion',
    schema: [],
    messages: {
      split:
        'Use Foo.ts(x) for the browser and Foo.node.ts(x) for SSR. Import ./Foo so Modern.js selects the implementation at build time.',
    },
  },
  create(context) {
    function check(test, consequent, alternate) {
      if (
        isTargetTest(test) &&
        isImplementation(consequent) &&
        isImplementation(alternate)
      ) {
        context.report({ node: test, messageId: 'split' });
      }
    }

    return {
      ConditionalExpression(node) {
        check(node.test, node.consequent, node.alternate);
      },
      IfStatement(node) {
        // A return after an early return is the implicit alternate.
        let alternate = node.alternate;
        if (!alternate && node.parent.type === 'BlockStatement') {
          const { body } = node.parent;
          const next = body[body.indexOf(node) + 1];
          if (next?.type === 'ReturnStatement') alternate = next;
        }
        check(
          node.test,
          returnedValue(node.consequent),
          returnedValue(alternate),
        );
      },
    };
  },
};
