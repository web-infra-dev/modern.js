import { createRequire } from 'node:module';
import { recordHitKey } from '../core/mutation-runtime.mjs';

const {
  parseSync,
  traverse,
  types: t,
} = createRequire(import.meta.url)('@babel/core');
const replacements = new Map([
  ['===', '!=='],
  ['!==', '==='],
  ['==', '!='],
  ['!=', '=='],
  ['>', '>='],
  ['>=', '>'],
  ['<', '<='],
  ['<=', '<'],
  ['+', '-'],
  ['-', '+'],
  ['&&', '||'],
  ['||', '&&'],
]);

function regexMutations({ pattern, flags }, emit) {
  function drop(index, operator) {
    const next = pattern.slice(0, index) + pattern.slice(index + 1);
    if (!next) return;
    try {
      new RegExp(next, flags);
    } catch {
      return;
    }
    emit(operator, '/' + next + '/' + flags);
  }
  if (pattern.startsWith('^')) drop(0, 'RemoveRegexStartAnchor');
  // Avoid treating escapes or character class contents as operators.
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (!inClass && c === '$' && i === pattern.length - 1)
      drop(i, 'RemoveRegexEndAnchor');
    else if (!inClass && c === '+' && pattern[i + 1] !== '?')
      drop(i, 'RemoveRegexPlus');
  }
}

// Function entry selects the entire body. The marker around each replacement
// separately tells us whether that particular branch ran in the mutant run.
export function analyze(source, filePath) {
  const ast = parseSync(source, {
    filename: filePath,
    configFile: false,
    babelrc: false,
    sourceType: 'unambiguous',
    parserOpts: {
      plugins: [
        'decorators-legacy',
        'typescript',
        ...(/\.([jt]sx|[cm]?js)$/.test(filePath) ? ['jsx'] : []),
      ],
    },
  });
  const edits = [];
  const candidates = [];
  const text = node => source.slice(node.start, node.end);
  traverse(ast, {
    Function({ node }) {
      const { body, start } = node;
      const probe = `globalThis[Symbol.for("${recordHitKey}")](${start})`;
      if (t.isBlockStatement(body)) {
        edits.push([
          body.directives.at(-1)?.end ?? body.start + 1,
          ';' + probe + ';',
        ]);
      } else {
        edits.push([body.start, '(' + probe + ', '], [body.end, ')']);
      }
    },
    enter(path) {
      const { node, parent } = path;
      const owner = path.getFunctionParent()?.node;
      if (!owner || node.start < owner.body.start || node.end > owner.body.end)
        return;
      if (path.isTSType()) {
        path.skip();
        return;
      }
      // Leave loop termination and update expressions alone, but still visit
      // callbacks and the iterable in a for-of statement.
      const context = path.find(p => p.isFunction() || p.parentPath.isLoop());
      if (
        context?.parentPath.isLoop() &&
        ['test', 'update'].includes(context.key)
      )
        return;
      const emit = (operator, after, target = node) => {
        const { start, end, loc } = target;
        const before = text(target);
        if (before === after) return;
        const statement = path.getStatementParent();
        candidates.push({
          owner: owner.start,
          filePath,
          operator,
          start,
          end,
          before,
          after,
          line: loc.start.line,
          column: loc.start.column + 1,
          statementBoundary:
            statement?.isExpressionStatement() &&
            statement.inList &&
            statement.node.start === start,
        });
      };
      if (path.isRegExpLiteral()) regexMutations(node, emit);
      else if (path.isIfStatement() || path.isConditionalExpression()) {
        emit('NegateCondition', '!(' + text(node.test) + ')', node.test);
      } else if (path.isBinaryExpression() || path.isLogicalExpression()) {
        const op = replacements.get(node.operator);
        if (op)
          emit(
            'ReplaceOperator',
            '(' + text(node.left) + ') ' + op + ' (' + text(node.right) + ')',
          );
        if (node.operator === '??') emit('FallbackOnly', text(node.right));
      } else if (path.isAwaitExpression())
        emit('RemoveAwait', text(node.argument));
      else if (path.isBooleanLiteral() && path.isReferenced())
        emit('FlipBoolean', String(!node.value));
      else if (
        path.isExpressionStatement() &&
        t.isCallExpression(node.expression) &&
        !t.isSuper(node.expression.callee)
      )
        emit('SkipCall', 'void 0', node.expression);
      else if (
        path.isExpression() &&
        ((path.key === 'argument' && t.isReturnStatement(parent)) ||
          (path.key === 'body' && t.isArrowFunctionExpression(parent)) ||
          (t.isConditionalExpression(parent) && path.key !== 'test'))
      ) {
        emit('RemoveValue', 'void 0');
      }
    },
  });
  let instrumented = source;
  for (const [offset, code] of edits.sort(([a], [b]) => b - a))
    instrumented =
      instrumented.slice(0, offset) + code + instrumented.slice(offset);
  return { instrumented, candidates };
}
