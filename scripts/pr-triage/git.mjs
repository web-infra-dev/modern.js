import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

function runGit(args, options) {
  return execFileSync(
    'git',
    ['--no-optional-locks', '--literal-pathspecs', ...args],
    {
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 128 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
      ...options,
    },
  );
}

export const git = (...args) => runGit(args);

export function resolve(rev) {
  try {
    return git(
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${rev}^{commit}`,
    ).trim();
  } catch (error) {
    if (error.status === 1) throw new Error(`无法解析本地提交 ${rev}`);
    throw error;
  }
}

// pnpm's block list as used by this repository. Do not silently truncate a
// workspace when given a different YAML representation.
export function workspacePatterns(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/),
    i = lines.findIndex(s => /^packages:\s*(?:#.*)?$/.test(s));
  if (i < 0) throw new Error('pnpm-workspace.yaml 需要 packages 多行列表');
  const patterns = [];
  for (const line of lines.slice(i + 1)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (/^\w/.test(line)) break;
    const item = /^\s*-\s+(?:'([^']+)'|"([^"]+)"|([^\s#]+))\s*(?:#.*)?$/.exec(
      line,
    );
    if (!item) throw new Error(`无法识别工作区目录：${line}`);
    patterns.push(item[1] ?? item[2] ?? item[3]);
  }
  return patterns;
}

// All lookups, including unchanged callers and manifests, use the selected tree.
export function tree(rev) {
  const paths = new Map();
  for (const record of git('ls-tree', '-rz', rev).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    paths.set(record.slice(tab + 1), { mode, oid });
  }
  const cache = new Map();
  const read = path => {
    if (!paths.has(path)) return '';
    if (!cache.has(path))
      cache.set(path, git('cat-file', 'blob', paths.get(path).oid));
    return cache.get(path);
  };
  const parsedManifests = new Map();
  const manifest = dir => {
    if (!parsedManifests.has(dir)) {
      const text = read(posix.join(dir, 'package.json'));
      parsedManifests.set(dir, text ? JSON.parse(text) : null);
    }
    return parsedManifests.get(dir);
  };
  const patterns = workspacePatterns(read('pnpm-workspace.yaml'));
  const workspaces = new Set();
  const manifests = [];
  for (const [path, { oid }] of paths) {
    if (posix.basename(path) !== 'package.json') continue;
    const dir = posix.dirname(path);
    if (
      dir !== '.' &&
      (!patterns.some(p => !p.startsWith('!') && posix.matchesGlob(dir, p)) ||
        patterns.some(
          p => p.startsWith('!') && posix.matchesGlob(dir, p.slice(1)),
        ))
    )
      continue;
    workspaces.add(dir);
    manifests.push({ path, oid });
  }
  // A single batch reads every manifest from this revision. Blob sizes are bytes.
  if (manifests.length) {
    const blobs = runGit(['cat-file', '--batch'], {
      input: manifests.map(m => m.oid).join('\n') + '\n',
      encoding: null,
    });
    let offset = 0;
    for (const { path, oid } of manifests) {
      const start = blobs.indexOf(10, offset) + 1;
      const [object, type, length] = blobs
        .toString('ascii', offset, start - 1)
        .split(' ');
      if (object !== oid || type !== 'blob')
        throw new Error(`无法读取 ${rev}:${path}`);
      const size = Number(length);
      cache.set(path, blobs.toString('utf8', start, start + size));
      offset = start + size + 1;
    }
  }
  const published = dir =>
    dir !== '.' && workspaces.has(dir) && manifest(dir)?.private !== true;
  return { rev, paths, read, manifest, published, workspaces };
}

const diffFlags = [
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-commit-id',
  '-r',
];
export function changes(base, head) {
  return git(
    'diff-tree',
    ...diffFlags,
    '--numstat',
    '-z',
    base.rev,
    head.rev,
    '--',
  )
    .split('\0')
    .filter(Boolean)
    .map(record => {
      const [, plus, minus, path] = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(
        record,
      );
      return {
        path,
        status: !base.paths.has(path) ? 'A' : !head.paths.has(path) ? 'D' : 'M',
        added: Number(plus) || 0,
        removed: Number(minus) || 0,
        binary: plus === '-',
      };
    });
}

export function hunks(base, head, path) {
  const patch = git(
    'diff-tree',
    ...diffFlags,
    '-p',
    '-U0',
    base.rev,
    head.rev,
    '--',
    path,
  );
  const ranges = { before: [], after: [] };
  for (const m of patch.matchAll(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
  )) {
    for (const [side, i] of [
      ['before', 1],
      ['after', 3],
    ]) {
      const count = Number(m[i + 1] ?? 1);
      if (count) ranges[side].push([Number(m[i]), Number(m[i]) + count - 1]);
    }
  }
  return ranges;
}
