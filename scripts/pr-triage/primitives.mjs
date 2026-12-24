import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { matches } from './rules.mjs';
import { fieldChanged } from './manifests.mjs';
import { isPublishedPackage } from './graph.mjs';
import { astMatches, introduced } from './source.mjs';

function diffMatches(file, tree, ranges, regex) {
  if (regex === undefined || !ranges.length) return [];
  const lines = tree.read(file).split('\n');
  const pattern = new RegExp(regex);
  const hits = [];
  for (const [start, end] of ranges) {
    for (let line = start; line <= end; line++) {
      const hit = pattern.exec(lines[line - 1]);
      if (hit) hits.push({ line, match: hit[0] });
    }
  }
  return hits;
}

function manifestMatches(rule, file, { base, head, config }) {
  if (!matches(file, config.paths.packageFiles)) return;
  const dir = posix.dirname(file);
  let previous, current;
  try {
    previous = base.manifest(dir) ?? {};
    current = head.manifest(dir) ?? {};
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (
    rule.publishedOnly &&
    !(
      isPublishedPackage(base, dir, previous, config) ||
      isPublishedPackage(head, dir, current, config)
    )
  )
    return;
  function changed(a, b) {
    return [
      ...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]),
    ].filter(key => !isDeepStrictEqual(a?.[key], b?.[key]));
  }
  const fields = (
    rule.fields ?? [
      ...new Set([...Object.keys(previous), ...Object.keys(current)]),
    ]
  ).filter(key => fieldChanged(key, previous, current));
  const deps = [
    ...new Set(
      config.packages.depGroups.flatMap(group =>
        changed(previous[group], current[group]),
      ),
    ),
  ].filter(name => !rule.dependencies || matches(name, rule.dependencies));
  if ((rule.fields && !fields.length) || (rule.dependencies && !deps.length))
    return;
  if (fields.length || deps.length) return { fields, deps };
}

function changedAstMatches(path, rule, ranges, base, head) {
  function touched(hits, lines, side) {
    const result = [];
    for (const { start, end, symbol } of hits) {
      const range = lines.find(([a, b]) => a <= end && start <= b);
      if (range) result.push({ symbol, side, line: Math.max(start, range[0]) });
    }
    return result;
  }
  const inspect = tree => astMatches(tree.read(path), path, rule);
  if (rule.direction === 'both') {
    return [
      ...(ranges.after.length
        ? touched(inspect(head), ranges.after, 'head')
        : []),
      ...(ranges.before.length
        ? touched(inspect(base), ranges.before, 'base')
        : []),
    ];
  }
  const removed = rule.direction === 'removed';
  const lines = removed ? ranges.before : ranges.after;
  if (!lines.length) return [];
  const other = inspect(removed ? head : base);
  const candidates = inspect(removed ? base : head)
    .map(hit => {
      const range = lines.find(([a, b]) => a <= hit.end && hit.start <= b);
      const line = range && Math.max(hit.start, range[0]);
      // Cancel untouched copies first, then overlaps, then newly started nodes.
      const priority = !range ? 0 : line === hit.start ? 2 : 1;
      return { ...hit, line, priority };
    })
    .sort((a, b) => a.priority - b.priority);
  const exact = hit => JSON.stringify([hit.symbol, hit.fingerprint]);
  const unmatched = introduced(other, candidates, exact);
  const unmatchedOther = introduced(candidates, other, exact);
  return introduced(unmatchedOther, unmatched, hit => hit.symbol)
    .filter(hit => hit.line !== undefined)
    .sort((a, b) => b.priority - a.priority)
    .map(({ symbol, line }) => ({
      symbol,
      line,
      side: removed ? 'base' : 'head',
    }));
}

const thresholds = {
  minFiles: 'fileCount',
  maxFiles: 'fileCount',
  minLines: 'totalLines',
  maxLines: 'totalLines',
  minAdded: 'added',
  minRemoved: 'removed',
  minReachablePackages: 'reachablePackages',
};
export function matchPrimitive(rule, context) {
  const { files, metrics, base, head, rangesFor, config } = context;
  if (rule.type === 'stats') {
    for (const [key, metric] of Object.entries(thresholds)) {
      if (rule[key] === undefined) continue;
      if (
        key.startsWith('min')
          ? metrics[metric] < rule[key]
          : metrics[metric] > rule[key]
      )
        return;
    }
    return metrics;
  }
  const scoped = files.filter(
    f =>
      (!rule.files || matches(f.path, rule.files)) &&
      (!rule.exclude || !matches(f.path, rule.exclude)) &&
      (!rule.statuses || rule.statuses.includes(f.status)),
  );
  if (
    !scoped.length ||
    (rule.match === 'all' && scoped.length !== files.length)
  )
    return;
  if (rule.type === 'path')
    return {
      files: scoped.map(f => f.path),
      file: scoped[0].path,
      count: scoped.length,
    };
  const hits = [];
  for (const { path, binary } of scoped) {
    if (binary) continue;
    if (rule.type === 'manifest') {
      const hit = manifestMatches(rule, path, context);
      if (hit) hits.push({ file: path, ...hit });
      continue;
    }
    if (rule.type === 'ast' && !matches(path, config.paths.sourceFiles))
      continue;
    const ranges = rangesFor(path);
    let evidence;
    if (rule.type === 'ast') {
      evidence = changedAstMatches(path, rule, ranges, base, head);
    } else {
      evidence = [
        ...diffMatches(path, head, ranges.after, rule.addedRegex),
        ...diffMatches(path, base, ranges.before, rule.removedRegex),
      ];
    }
    for (const hit of evidence)
      hits.push({ file: path, location: `${path}:${hit.line}`, ...hit });
  }
  if (!hits.length) return;
  const result = {
    ...hits[0],
    files: [...new Set(hits.map(h => h.file))],
    count: hits.length,
  };
  if (rule.type === 'manifest') {
    result.fields = [...new Set(hits.flatMap(h => h.fields))];
    result.deps = [...new Set(hits.flatMap(h => h.deps))];
  }
  return result;
}
