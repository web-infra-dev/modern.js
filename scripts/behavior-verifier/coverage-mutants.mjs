import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { parseSync, types } = createRequire(
  new URL('../../package.json', import.meta.url),
)('@babel/core');

function bump(events, offset, delta) {
  events.set(offset, (events.get(offset) ?? 0) + delta);
}

// Within one V8 script the innermost range wins. Across workers/processes
// execution is a union. Track ON and OFF separately at each endpoint.
function collect(dir, packages) {
  const files = new Map();
  for (const name of readdirSync(dir).filter(name => name.endsWith('.json'))) {
    const { result } = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
    for (const { url, functions } of result) {
      if (!url.startsWith('file:')) continue;
      const file = fileURLToPath(url);
      if (!file.startsWith(packages + path.sep)) continue;
      const relative = path.relative(packages, file);
      if (
        !/\.[cm]?jsx?$/.test(file) ||
        /(?:^|[/\\])(?:node_modules|__tests__|tests?)(?:[/\\])|\.(?:test|spec)\.[^.]+$/.test(
          relative,
        )
      )
        continue;
      const events = files.get(file) ?? new Map();
      files.set(file, events);
      const stack = [];
      const ranges = functions
        .flatMap(fn => fn.ranges)
        .sort(
          (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset,
        );
      for (const range of ranges) {
        while (stack.length && stack.at(-1).endOffset <= range.startOffset)
          stack.pop();
        const delta = Number(range.count > 0) - Number(stack.at(-1)?.count > 0);
        if (delta) {
          bump(events, range.startOffset, delta);
          bump(events, range.endOffset, -delta);
        }
        stack.push(range);
      }
    }
  }
  return files;
}

function difference(on, off = new Map()) {
  const ranges = [];
  let onDepth = 0;
  let offDepth = 0;
  let previous = 0;
  for (const offset of [...new Set([...on.keys(), ...off.keys()])].sort(
    (a, b) => a - b,
  )) {
    if (onDepth > 0 && offDepth === 0) ranges.push([previous, offset]);
    onDepth += on.get(offset) ?? 0;
    offDepth += off.get(offset) ?? 0;
    previous = offset;
  }
  return ranges;
}

function contains(ranges, node) {
  return Boolean(
    node && ranges.some(([lo, hi]) => lo <= node.start && node.start < hi),
  );
}

export function discoverMutants(repoRoot, onDir, offDir) {
  const packages = path.join(repoRoot, 'packages');
  const on = collect(onDir, packages);
  const off = collect(offDir, packages);
  return discover(repoRoot, [...on.keys()], file => {
    const onOnlyRanges = difference(on.get(file), off.get(file));
    const offOnlyRanges = difference(off.get(file), on.get(file));
    if (!onOnlyRanges.length && !offOnlyRanges.length) return;
    const onRanRanges = difference(on.get(file));
    return {
      onOnly: node => contains(onOnlyRanges, node),
      offOnly: node => contains(offOnlyRanges, node),
      ranOn: node => contains(onRanRanges, node),
    };
  });
}

const { TraceMap, decodedMappings } = createRequire(
  createRequire(new URL('../../package.json', import.meta.url)).resolve(
    '@babel/core',
  ),
)('@jridgewell/trace-mapping');

function lineStarts(source) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1))
    starts.push(i + 1);
  return starts;
}

// Sample the innermost V8 range at each mapped generated column. Both V8
// and source maps count UTF-16 code units, including for non-ASCII bundles.
function browserPoints(repoRoot, entries) {
  const files = new Map();
  for (const { text, map, rawScriptCoverage } of entries) {
    const trace = new TraceMap(map);
    const sources = trace.resolvedSources.map((name, index) => {
      const file = name.startsWith('file:')
        ? fileURLToPath(name)
        : path.resolve(repoRoot, name);
      if (
        !file.startsWith(path.resolve(repoRoot, 'packages') + path.sep) ||
        !/\.[cm]?jsx?$/.test(file) ||
        file.split(path.sep).includes('node_modules')
      )
        return;
      const content = readFileSync(file, 'utf8');
      if (
        map.sourcesContent?.[index] != null &&
        map.sourcesContent[index] !== content
      )
        return;
      if (!files.has(file)) files.set(file, new Map());
      return { starts: lineStarts(content), points: files.get(file) };
    });
    if (!sources.some(Boolean)) continue;
    const ranges = rawScriptCoverage.functions
      .flatMap(fn => fn.ranges)
      .sort(
        (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset,
      );
    const starts = lineStarts(text);
    const stack = [];
    let next = 0;
    for (const [line, segments] of decodedMappings(trace).entries()) {
      for (const [column, index, origLine, origColumn] of segments) {
        const src = sources[index];
        if (!src) continue;
        const offset = starts[line] + column;
        while (next < ranges.length && ranges[next].startOffset <= offset) {
          const range = ranges[next++];
          while (stack.length && stack.at(-1).endOffset <= range.startOffset)
            stack.pop();
          stack.push(range);
        }
        while (stack.length && stack.at(-1).endOffset <= offset) stack.pop();
        const original = src.starts[origLine] + origColumn;
        src.points.set(
          original,
          src.points.get(original) || (stack.at(-1)?.count ?? 0) > 0,
        );
      }
    }
  }
  return files;
}

export function discoverBrowserMutants(repoRoot, onEntries, offEntries) {
  const on = browserPoints(repoRoot, onEntries);
  const off = browserPoints(repoRoot, offEntries);
  return discover(repoRoot, [...on.keys()], file => {
    const a = on.get(file);
    const b = off.get(file);
    if (!b || ![...a].some(([i, ran]) => b.has(i) && ran !== b.get(i))) return;
    return {
      onOnly: n => a.get(n.start) === true && b.get(n.start) === false,
      offOnly: n => b.get(n.start) === true && a.get(n.start) === false,
      ranOn: n => a.get(n.start) === true,
    };
  });
}

function discover(repoRoot, files, coverage) {
  const candidates = new Map();
  for (const filePath of files.sort()) {
    const diff = coverage(filePath);
    if (!diff) continue;
    const source = readFileSync(filePath, 'utf8');
    const ast = parseSync(source, {
      filename: filePath,
      babelrc: false,
      configFile: false,
      sourceType: 'unambiguous',
      parserOpts: { plugins: ['jsx'] },
    });
    // Attribute each branch to its entry offset so an ON-only inner branch
    // does not implicate every enclosing conditional.
    const entered = node => node && diff.onOnly(node);
    const slice = node => source.slice(node.start, node.end);
    function expression(node) {
      const value = slice(node);
      return types.isIdentifier(node) ||
        types.isMemberExpression(node) ||
        types.isCallExpression(node)
        ? value
        : `(${value})`;
    }
    function emit(operator, target, after, offOnly = false) {
      const { start, end } = target;
      const before = slice(target);
      const variant =
        operator === 'FlipCondition' ? `${operator}=${after}` : operator;
      const id = `${path.relative(repoRoot, filePath)}:${start}-${end}:${variant}`;
      if (before !== after) {
        candidates.set(id, {
          id,
          operator,
          filePath,
          start,
          end,
          line: target.loc.start.line,
          ...(offOnly && { offOnly }),
          before,
          after,
        });
      }
    }
    types.traverseFast(ast, node => {
      if (types.isIfStatement(node) || types.isConditionalExpression(node)) {
        for (const branch of ['consequent', 'alternate']) {
          const other =
            node[branch === 'alternate' ? 'consequent' : 'alternate'];
          const skippedInOn =
            types.isIfStatement(node) &&
            branch === 'alternate' &&
            !node.alternate &&
            diff.ranOn?.(node.test) &&
            diff.offOnly?.(node.consequent);
          if (
            !entered(node[branch]) &&
            !skippedInOn &&
            !(
              node[branch] &&
              diff.ranOn?.(node[branch]) &&
              other &&
              diff.offOnly?.(other)
            )
          )
            continue;
          const forceConsequent = branch === 'alternate';
          if (types.isIfStatement(node)) {
            emit('FlipCondition', node.test, String(forceConsequent));
          } else {
            emit(
              forceConsequent
                ? 'TernaryConsequentOnly'
                : 'TernaryAlternateOnly',
              node,
              expression(forceConsequent ? node.consequent : node.alternate),
            );
          }
        }
      } else if (
        types.isLogicalExpression(node) &&
        ['||', '??'].includes(node.operator) &&
        diff.offOnly?.(node.right)
      ) {
        emit('FallbackOnly', node, expression(node.right), true);
      } else if (entered(node)) {
        if (types.isAwaitExpression(node))
          emit('RemoveAwait', node, expression(node.argument));
        if (
          types.isLogicalExpression(node) &&
          ['||', '??'].includes(node.operator)
        )
          emit('FallbackOnly', node, expression(node.right));
      }
    });
  }
  return [...candidates.values()];
}
