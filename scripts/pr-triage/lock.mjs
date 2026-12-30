import { isDeepStrictEqual } from 'node:util';
import { defaultRules } from './rules.mjs';

// Index the actual pnpm text rather than reserializing YAML: duplicate keys,
// order, whitespace and the final newline are evidence for the two byte proofs.
const unquote = value => value.replace(/^(['"])(.*)\1$/, '$2');
const plainVersion = value => unquote(value).split('(')[0];
export function lockIndex(text) {
  const blocks = [];
  let section = '',
    line = 0,
    last = 0,
    pending;
  function finish(end) {
    if (pending)
      blocks.push({ ...pending, end, raw: text.slice(pending.start, end) });
    pending = undefined;
  }
  for (const match of text.matchAll(/^([^\r\n]+)\r?$/gm)) {
    const str = match[1];
    if (!/^\S|^ {2}\S/.test(str)) continue;
    finish(match.index);
    if (!str.startsWith(' ')) {
      section = str.replace(/:.*$/, '');
      continue;
    }
    if (!['packages', 'importers', 'snapshots'].includes(section)) continue;
    const key = /^ {2}(.+?):(?:\s+\{\})?\s*$/.exec(str)?.[1];
    if (!key)
      throw new Error(`无法识别 pnpm-lock.yaml 的 ${section} 条目：${str}`);
    line += (text.slice(last, match.index).match(/\n/g) ?? []).length;
    last = match.index;
    pending = {
      section,
      key: unquote(key),
      start: match.index,
      line: line + 1,
    };
  }
  finish(text.length);
  return {
    text,
    blocks,
    importers: new Map(
      blocks.filter(b => b.section === 'importers').map(b => [b.key, b]),
    ),
  };
}

function exactRemoval(before, post, remove) {
  if (!remove.length || before.text.includes('�') || post.includes('�'))
    return false;
  let cursor = 0;
  const kept = [];
  for (const b of remove) {
    kept.push(before.text.slice(cursor, b.start));
    cursor = b.end;
  }
  return kept.join('') + before.text.slice(cursor) === post;
}
export function deduplicated(before, after) {
  const next = after.blocks;
  const kept = new Map();
  const remove = [];
  const id = b => `${b.section}\0${b.raw}`;
  for (const b of next) kept.set(id(b), (kept.get(id(b)) ?? 0) + 1);
  let i = 0;
  for (const b of before.blocks) {
    if (next[i] && id(next[i]) === id(b)) {
      i++;
      continue;
    }
    if (b.section === 'importers' || kept.get(id(b)) !== 1) return [];
    remove.push(b);
  }
  if (i !== next.length) return [];
  return exactRemoval(before, after.text, remove)
    ? remove.map(b => `${b.section}/${b.key}`)
    : [];
}
export function retiredKey(key, dirs) {
  for (const dir of dirs)
    if (key === dir || key.startsWith(`${dir}/`)) return true;
  return false;
}
export function retirementOnly(before, post, dirs) {
  return exactRemoval(
    before,
    post,
    before.blocks.filter(
      b => b.section === 'importers' && retiredKey(b.key, dirs),
    ),
  );
}

const normalized = block =>
  block?.raw
    .trimEnd()
    .replace(/^(\s+(?:version|[^:\n]+): )([^\s(]+)\([^\n]*$/gm, '$1$2');
function resolutions(block, implicitGroup) {
  const entries = new Map();
  let group, dep;
  for (const [i, line] of (block?.raw ?? '').split('\n').entries()) {
    if (/^ {4}\S/.test(line)) group = line.trim();
    if (group !== `${implicitGroup}:`) continue;
    if (/^ {6}\S/.test(line)) dep = unquote(line.trim().replace(/:$/, ''));
    if (dep && /^ {8}version: /.test(line))
      entries.set(dep, {
        version: plainVersion(line.trim().slice(9)),
        line: block.line + i,
      });
  }
  return entries;
}

// Compare sets of (package, base version, resolved dependencies), not peer IDs.
function coreSnapshots(index, isCore) {
  const result = new Map();
  for (const b of index.blocks) {
    if (b.section !== 'snapshots') continue;
    const key = plainVersion(b.key),
      name = key.slice(0, key.lastIndexOf('@'));
    if (!isCore(name)) continue;
    if (!result.has(name)) result.set(name, new Set());
    const body = normalized(b).split('\n').slice(1).join('\n');
    result.get(name).add(`${key}\n${body}`);
  }
  return result;
}

export function lockAlerts(
  before,
  after,
  {
    targetDirs,
    checkDrift,
    isCore,
    implicitPackage,
    implicitGroup = defaultRules.packages.implicitGroup,
  },
) {
  const alerts = [],
    extra = [];
  for (const dir of new Set([
    ...before.importers.keys(),
    ...after.importers.keys(),
  ])) {
    const a = before.importers.get(dir),
      b = after.importers.get(dir);
    if (normalized(a) === normalized(b)) continue;
    if (checkDrift && !targetDirs.has(dir)) extra.push(dir);
    if (!implicitPackage(dir)) continue;
    const oldDeps = resolutions(a, implicitGroup),
      deps = resolutions(b, implicitGroup);
    for (const name of new Set([...oldDeps.keys(), ...deps.keys()])) {
      const old = oldDeps.get(name),
        next = deps.get(name);
      if (old?.version !== next?.version)
        alerts.push({
          code: 'implicit-dependency',
          dir,
          name,
          from: old?.version ?? null,
          to: next?.version ?? null,
          line: next?.line ?? b?.line ?? old.line,
          side: b ? 'head' : 'base',
        });
    }
  }
  if (checkDrift) {
    // Drift is checked only when none of the manifest targets is a core package.
    const a = coreSnapshots(before, isCore);
    const b = coreSnapshots(after, isCore);
    const packages = [...new Set([...a.keys(), ...b.keys()])]
      .filter(k => !isDeepStrictEqual(a.get(k), b.get(k)))
      .sort();
    if (extra.length || packages.length)
      alerts.unshift({ code: 'lock-drift', packages, importers: extra });
  }
  return alerts;
}
