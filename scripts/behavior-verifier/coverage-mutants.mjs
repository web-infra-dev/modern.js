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

const PACKAGE_PATTERN =
  /^(?:@[a-z0-9._-]+\/(?:[a-z0-9._-]+|\*)|[a-z0-9._-]+)$/i;

function loadDefaultMutationPackages() {
  const packages = JSON.parse(
    readFileSync(new URL('./mutation-packages.json', import.meta.url), 'utf8'),
  );
  if (
    !Array.isArray(packages) ||
    !packages.every(pkg => typeof pkg === 'string' && PACKAGE_PATTERN.test(pkg))
  ) {
    throw new Error('Invalid scripts/behavior-verifier/mutation-packages.json');
  }
  return packages;
}

const DEFAULT_MUTATION_PACKAGES = loadDefaultMutationPackages();

function matchesPackage(name, pattern) {
  return pattern.endsWith('/*')
    ? name.startsWith(pattern.slice(0, -1))
    : name === pattern;
}

function inMutationScope(repoRoot, file, mutationPackages = []) {
  if (!/\.[cm]?jsx?$/.test(file)) return false;
  const resolvedRoot = path.resolve(repoRoot);
  if (!file.startsWith(resolvedRoot + path.sep)) return false;
  const packagesDir = path.join(resolvedRoot, 'packages');
  if (file.startsWith(packagesDir + path.sep)) {
    const relative = path.relative(packagesDir, file);
    if (
      !/(?:^|[/\\])(?:node_modules|__tests__|tests?)(?:[/\\])|\.(?:test|spec)\.[^.]+$/.test(
        relative,
      )
    )
      return true;
  }
  const marker = `${path.sep}node_modules${path.sep}`;
  const idx = file.lastIndexOf(marker);
  if (idx === -1) return false;
  const after = file.slice(idx + marker.length);
  const parts = after.split(path.sep);
  const pkg = parts[0]?.startsWith('@')
    ? parts[1]
      ? `${parts[0]}/${parts[1]}`
      : ''
    : (parts[0] ?? '');
  if (!pkg) return false;
  const scopes = [...DEFAULT_MUTATION_PACKAGES, ...mutationPackages];
  if (!scopes.some(pattern => matchesPackage(pkg, pattern))) return false;
  const insidePkg = parts.slice(parts[0].startsWith('@') ? 2 : 1).join('/');
  return !/(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[^.]+$/.test(
    insidePkg,
  );
}

// Within one V8 script the innermost range wins. Across workers/processes
// counts add. A positive sum also preserves the union of executed ranges.
function collect(dir, repoRoot, mutationPackages) {
  const files = new Map();
  for (const name of readdirSync(dir).filter(name => name.endsWith('.json'))) {
    const { result } = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
    for (const { url, functions } of result) {
      if (!url.startsWith('file:')) continue;
      const file = fileURLToPath(url);
      if (!inMutationScope(repoRoot, file, mutationPackages)) continue;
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
        const delta = range.count - (stack.at(-1)?.count ?? 0);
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

export function discoverMutants(repoRoot, onDir, offDir, mutationPackages) {
  const on = collect(onDir, repoRoot, mutationPackages);
  const off = collect(offDir, repoRoot, mutationPackages);
  const files = [...on.keys()];
  const candidates = discover(repoRoot, files, file => {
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
  if (candidates.length) return candidates;
  return discover(repoRoot, files, file => {
    const changed = difference(on.get(file), off.get(file), true);
    if (changed.length) return { onOnly: node => contains(changed, node) };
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
function browserPoints(repoRoot, entries, mutationPackages) {
  const files = new Map();
  for (const { text, map, rawScriptCoverage } of entries) {
    const trace = new TraceMap(map);
    const sources = trace.resolvedSources.map((name, index) => {
      const file = name.startsWith('file:')
        ? fileURLToPath(name)
        : path.resolve(repoRoot, name);
      if (!inMutationScope(repoRoot, file, mutationPackages)) return;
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

export function discoverBrowserMutants(
  repoRoot,
  onEntries,
  offEntries,
  mutationPackages,
) {
  const on = browserPoints(repoRoot, onEntries, mutationPackages);
  const off = browserPoints(repoRoot, offEntries, mutationPackages);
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
  const parsed = [];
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
  if (!candidates.size) {
    for (const { filePath, diff, source, ast } of parsed) {
      const entered = node => node && diff.onOnly(node);
      const slice = node => source.slice(node.start, node.end);
      function emitSkip(target) {
        const { start, end } = target;
        const before = slice(target);
        const id = `${path.relative(repoRoot, filePath)}:${start}-${end}:SkipStatement`;
        if (before !== 'void 0') {
          candidates.set(id, {
            id,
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
  return [...candidates.values()];
}
