import { execFileSync } from 'node:child_process';
import { resolve, dirname, matchesGlob } from 'node:path';
import {
  generatedDirectory,
  workspacePatterns,
} from '../check-dependencies/workspace.mjs';

export function git(root, ...args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
}

const blobs = new Map();
// Batch only previously unseen blobs. Most consecutive commits share their entire tree.
export function revision(root, ref) {
  const sha = git(
    root,
    'rev-parse',
    '--verify',
    '--end-of-options',
    ref + '^{commit}',
  ).trim();
  const files = new Map();
  const directories = new Set();
  for (const row of git(
    root,
    'ls-tree',
    '-rz',
    sha,
    '--',
    'packages',
    'scripts/rslib',
    'pnpm-workspace.yaml',
    'tsconfig.json',
  ).split('\0')) {
    if (!row) continue;
    const [meta, path] = row.split('\t');
    if (!/\.(?:[cm]?[jt]sx?|json|yaml)$/.test(path)) continue;
    const file = resolve(root, path);
    files.set(file, meta.split(' ')[2]);
    for (let dir = dirname(file); !directories.has(dir); dir = dirname(dir))
      directories.add(dir);
  }
  const missing = [...new Set(files.values())].filter(id => !blobs.has(id));
  if (missing.length) {
    const batch = execFileSync('git', ['cat-file', '--batch'], {
      cwd: root,
      input: missing.join('\n') + '\n',
      maxBuffer: 128 * 1024 * 1024,
    });
    let pos = 0;
    for (const id of missing) {
      const end = batch.indexOf(10, pos);
      const size = Number(batch.toString('ascii', pos, end).split(' ')[2]);
      blobs.set(id, batch.toString('utf8', end + 1, end + 1 + size));
      pos = end + 2 + size;
    }
  }
  const read = file => blobs.get(files.get(file));
  const patterns = workspacePatterns(
    read(resolve(root, 'pnpm-workspace.yaml')),
  );
  const packages = [];
  for (const file of files.keys()) {
    if (!file.endsWith('/package.json')) continue;
    const directory = dirname(file);
    const path = directory.slice(root.length + 1);
    if (
      generatedDirectory.test(path) ||
      !patterns.some(p => matchesGlob(path, p))
    )
      continue;
    packages.push({ path, directory, manifest: JSON.parse(read(file)) });
  }
  return { sha, packages, read, files, directories };
}
