import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { instrumentSpreads, discoverOmissions } from './property-mutant.mjs';
import { realPath } from './mutation-runtime.mjs';

const { parseSync, types } = createRequire(
  new URL('../../../package.json', import.meta.url),
)('@babel/core');

function bump(events, offset, delta) {
  events.set(offset, (events.get(offset) ?? 0) + delta);
}

export function* readCoverageFiles(dir) {
  for (const name of readdirSync(dir).filter(name => name.endsWith('.json'))) {
    const { result } = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
    yield { name, result };
  }
}

export function* readScriptCoverage(dir) {
  for (const { result } of readCoverageFiles(dir)) yield* result;
}

// Within one V8 script the innermost range wins. Across workers/processes
// counts add. A positive sum also preserves the union of executed ranges.
function collect(dir, scopedPath) {
  const files = new Map();
  const probes = new Map();
  for (const { url, functions } of readScriptCoverage(dir)) {
    if (!url.startsWith('file:')) continue;
    const file = scopedPath(fileURLToPath(url));
    if (!file) continue;
    const events = files.get(file) ?? new Map();
    files.set(file, events);
    // V8 offsets refer to the instrumented module. Only undo insertions
    // when its full script length matches, leaving unhooked loads intact.
    const length = functions[0]?.ranges[0]?.endOffset;
    if (!probes.has(url) || probes.get(url).length !== length) {
      const source = readFileSync(file, 'utf8');
      const probe = length > source.length && instrumentSpreads(source, file);
      probes.set(url, {
        length,
        original:
          probe && probe.code.length === length ? probe.originalOffset : n => n,
      });
    }
    const { original } = probes.get(url);
    const stack = [];
    const ranges = functions
      .flatMap(fn => fn.ranges)
      .sort(
        (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset,
      );
    for (const range of ranges) {
      while (stack.length && stack.at(-1).endOffset <= range.startOffset)
        stack.pop();
      const delta = range.count - (stack.at(-1)?.count ?? 0);
      if (delta) {
        bump(events, original(range.startOffset), delta);
        bump(events, original(range.endOffset), -delta);
      }
      stack.push(range);
    }
  }
  return files;
}

function difference(on = new Map(), off = new Map(), compareCounts = false) {
  const ranges = [];
  let onCount = 0;
  let offCount = 0;
  let previous = 0;
  for (const offset of [...new Set([...on.keys(), ...off.keys()])].sort(
    (a, b) => a - b,
  )) {
    if (
      onCount > 0 &&
      (compareCounts ? onCount !== offCount : offCount === 0)
    ) {
      const last = ranges.at(-1);
      if (last?.[1] === previous) last[1] = offset;
      else ranges.push([previous, offset]);
    }
    onCount += on.get(offset) ?? 0;
    offCount += off.get(offset) ?? 0;
    previous = offset;
  }
  return ranges;
}

function contains(ranges, node) {
  return Boolean(
    node && ranges.some(([lo, hi]) => lo <= node.start && node.start < hi),
  );
}

function directDiff(on, off, compareCounts) {
  const positive = difference(on, off, compareCounts);
  const negative = compareCounts ? [] : difference(off, on);
  let executed;
  return {
    changed: positive.length || negative.length,
    onOnly: node => contains(positive, node),
    offOnly: node => contains(negative, node),
    ranOn: node => contains((executed ??= difference(on)), node),
  };
}

const { TraceMap, decodedMappings } = createRequire(
  createRequire(new URL('../../../package.json', import.meta.url)).resolve(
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
function mappedPoints(entries, rootDir, scopedPath) {
  const files = new Map();
  for (const { text, map, mapPath, rawScriptCoverage } of entries) {
    const entryFiles = new Map();
    const trace = new TraceMap(map, mapPath);
    const sources = trace.resolvedSources.map((name, index) => {
      const candidate = name.startsWith('file:')
        ? fileURLToPath(name)
        : path.resolve(rootDir, name);
      let file;
      let content;
      try {
        file = scopedPath(candidate);
        if (!file) return;
        content = readFileSync(file, 'utf8');
      } catch (error) {
        // Source maps can name virtual modules with generated code that
        // cannot be a filesystem path. Keep the other mappings intact.
        if (error.code === 'ENAMETOOLONG') return;
        throw error;
      }
      if (
        map.sourcesContent?.[index] != null &&
        map.sourcesContent[index] !== content
      )
        return;
      if (!entryFiles.has(file)) entryFiles.set(file, new Map());
      return { starts: lineStarts(content), points: entryFiles.get(file) };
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
          Math.max(src.points.get(original) ?? 0, stack.at(-1)?.count ?? 0),
        );
      }
    }
    // Duplicate mappings within a script describe the same execution. Separate
    // script instances (including reloads and other pages) contribute counts.
    for (const [file, points] of entryFiles) {
      const total = files.get(file) ?? new Map();
      for (const [offset, count] of points) bump(total, offset, count);
      files.set(file, total);
    }
  }
  return files;
}

// Prefer the exact start, otherwise the first mapped point (even a zero)
// in the entry expression/first statement. Never search for a later hit or
// cross from a conditional's test into one of its arms to infer entry.
function entryEnd(node) {
  let end = node.end;
  types.traverseFast(node, child => {
    if (child.start >= end) return types.traverseFast.skip;
    if (types.isBlockStatement(child) && child.body.length)
      end = Math.min(end, child.body[0].end);
    else if (types.isIfStatement(child) || types.isConditionalExpression(child))
      end = Math.min(end, child.test.end);
    else if (types.isLogicalExpression(child))
      end = Math.min(end, child.left.end);
    else if (types.isFunction(child)) end = Math.min(end, child.body.start);
  });
  return end;
}

function mappedDiff(a = new Map(), b = new Map(), compareCounts) {
  const offsets = [...new Set([...a.keys(), ...b.keys()])].sort(
    (x, y) => x - y,
  );
  function atEntry(node) {
    if (a.has(node.start) || b.has(node.start)) return node.start;
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (offsets[mid] < node.start) lo = mid + 1;
      else hi = mid;
    }
    const offset = offsets[lo];
    if (offset < node.end && offset < entryEnd(node)) return offset;
  }
  const on = i => a.get(i) ?? 0;
  const off = i => b.get(i) ?? 0;
  const positive = i =>
    on(i) > 0 && (compareCounts ? on(i) !== off(i) : off(i) === 0);
  const negative = i => !compareCounts && off(i) > 0 && on(i) === 0;
  return {
    changed: offsets.some(i => positive(i) || negative(i)),
    onOnly: node => positive(atEntry(node)),
    offOnly: node => negative(atEntry(node)),
    ranOn: node => on(atEntry(node)) > 0,
  };
}

function mappedCoverage(on, off, rootDir, scopedPath) {
  return {
    on: mappedPoints(on, rootDir, scopedPath),
    off: mappedPoints(off, rootDir, scopedPath),
    diff: mappedDiff,
  };
}

export function discoverMutants(
  onDir,
  offDir,
  { rootDir, inScope, bundledOn = [], bundledOff = [] },
) {
  // Keep direct-only paths/IDs unchanged. When joining sources, key both
  // channels by physical path so a linked module is parsed and emitted once.
  const normalize =
    bundledOn.length || bundledOff.length ? realPath : file => file;
  const paths = new Map();
  function scopedPath(file) {
    if (!paths.has(file)) {
      const resolved = normalize(file);
      paths.set(file, inScope(resolved) && resolved);
    }
    return paths.get(file);
  }
  const candidates = discoverCoverage(normalize(rootDir), 'node', [
    {
      on: collect(onDir, scopedPath),
      off: collect(offDir, scopedPath),
      diff: directDiff,
    },
    mappedCoverage(bundledOn, bundledOff, rootDir, scopedPath),
  ]);
  return candidates.concat(
    discoverOmissions(onDir, offDir, { rootDir, inScope }),
  );
}

export function discoverBrowserMutants(on, off, { rootDir, inScope }) {
  return discoverCoverage(rootDir, 'browser', [
    mappedCoverage(on, off, rootDir, file => inScope(file) && file),
  ]);
}

function discoverCoverage(rootDir, runtime, channels) {
  const files = [...new Set(channels.flatMap(({ on }) => [...on.keys()]))];
  function pass(compareCounts) {
    return discover(rootDir, files, runtime, file => {
      const diffs = channels
        .filter(({ on, off }) => on.has(file) || off.has(file))
        .map(({ on, off, diff }) =>
          diff(on.get(file), off.get(file), compareCounts),
        );
      if (!diffs.some(d => d.changed)) return;
      // Either execution path can identify a branch in the same original AST.
      const onOnly = n => diffs.some(d => d.onOnly(n));
      if (compareCounts) return { onOnly };
      if (diffs.length === 1) return diffs[0];
      return {
        onOnly,
        offOnly: n => diffs.some(d => d.offOnly(n)),
        ranOn: n => diffs.some(d => d.ranOn(n)),
      };
    });
  }
  const candidates = pass(false);
  return candidates.length ? candidates : pass(true);
}

function discover(rootDir, files, targetRuntime, coverage) {
  const candidates = new Map();
  const parsed = [];
  const statementBoundaries = new Set();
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
    parsed.push({ filePath, diff, source, ast });
  }
  for (const { filePath, diff, source, ast } of parsed) {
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
      const id = `${path.relative(rootDir, filePath)}:${start}-${end}:${variant}`;
      if (before !== after) {
        candidates.set(id, {
          id,
          targetRuntime,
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
      // A leading '(' can continue the previous statement across an ASI
      // boundary. Only prefix a semicolon inside a statement list, never
      // between an unbraced if/loop/label and its body.
      const statements = types.isSwitchCase(node) ? node.consequent : node.body;
      if (Array.isArray(statements)) {
        for (const stmt of statements) {
          if (types.isExpressionStatement(stmt))
            statementBoundaries.add(`${filePath}:${stmt.start}`);
        }
      }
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
      } else if (
        types.isLogicalExpression(node, { operator: '&&' }) &&
        entered(node.right)
      ) {
        emit('ShortCircuitFalse', node, 'false');
      } else if (types.isAwaitExpression(node) && entered(node)) {
        emit('RemoveAwait', node, expression(node.argument));
      } else if (
        types.isLogicalExpression(node) &&
        ['||', '??'].includes(node.operator) &&
        entered(node)
      ) {
        emit('FallbackOnly', node, expression(node.right));
      }
    });
  }
  if (!candidates.size) {
    for (const { filePath, diff, source, ast } of parsed) {
      const entered = node => node && diff.onOnly(node);
      const slice = node => source.slice(node.start, node.end);
      function emitSkip(target) {
        const { start, end } = target;
        const before = slice(target);
        const id = `${path.relative(rootDir, filePath)}:${start}-${end}:SkipStatement`;
        if (before !== 'void 0') {
          candidates.set(id, {
            id,
            targetRuntime,
            operator: 'SkipStatement',
            filePath,
            start,
            end,
            line: target.loc.start.line,
            before,
            after: 'void 0',
          });
        }
      }
      types.traverseFast(ast, node => {
        if (
          types.isExpressionStatement(node) &&
          types.isCallExpression(node.expression) &&
          entered(node.expression)
        ) {
          emitSkip(node.expression);
        } else if (
          types.isArrowFunctionExpression(node) &&
          types.isCallExpression(node.body) &&
          entered(node.body)
        ) {
          emitSkip(node.body);
        }
      });
    }
  }
  for (const mutant of candidates.values()) {
    if (statementBoundaries.has(`${mutant.filePath}:${mutant.start}`))
      mutant.statementBoundary = true;
  }
  return [...candidates.values()];
}
