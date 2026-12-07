import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generatedDirectory } from '../check-dependencies/workspace.mjs';
import {
  extract,
  extractionCache,
  repository,
  publishable,
} from './extract.mjs';
import { git, revision } from './history.mjs';
import { diff } from './diff.mjs';

const { values } = parseArgs({
  options: {
    out: {
      type: 'string',
      default: '/tmp/modern-api-compat-backtest-500.json',
    },
  },
});
const end = '6f0a3f7fce';
const history = git(
  repository,
  'log',
  '--first-parent',
  '--format=%H%x09%P%x09%s',
  end,
);
const rows = [];
let releases = 0;
for (const row of history.trimEnd().split('\n')) {
  const [sha, parents, subject] = row.split('\t');
  if (
    /^\w+ (?:Release:? v|chore\(release\): )\d+\.\d+\.\d+ \(#\d+\)$/i.test(
      sha + ' ' + subject,
    )
  ) {
    releases++;
    continue;
  }
  const pr =
    subject.match(/\(#(\d+)\)$/) ?? subject.match(/^Merge pull request #(\d+)/);
  if (pr)
    rows.push({ sha, base: parents.split(' ')[0], pr: Number(pr[1]), subject });
  if (rows.length === 500) break;
}
if (rows.length !== 500)
  throw new Error('Insufficient first-parent PR history');
rows.reverse();
function affected(files, trees) {
  const names = new Set();
  const all = trees.flatMap(t => t.packages);
  const published = all.filter(publishable);
  const shared = files.some(f =>
    /^(scripts\/rslib|packages\/tsconfig)\//.test(f),
  );
  for (const { path, manifest } of published) {
    if (
      shared ||
      files.some(f => {
        if (!f.startsWith(path + '/')) return false;
        const rel = f.slice(path.length + 1);
        return (
          /^(?:package\.json|tsconfig[^/]*\.json|(?:rslib|rstack)\.config\.[^/]+)$/.test(
            rel,
          ) ||
          (!generatedDirectory.test(rel) && rel.startsWith('src/')) ||
          (rel.endsWith('.d.ts') && !/(?:^|\/)(?:tests|fixtures)\//.test(rel))
        );
      })
    )
      names.add(manifest.name);
  }
  let size;
  do {
    size = names.size;
    for (const { manifest: m } of all) {
      if (
        [
          m.dependencies,
          m.devDependencies,
          m.peerDependencies,
          m.optionalDependencies,
        ].some(d => Object.keys(d ?? {}).some(n => names.has(n)))
      )
        names.add(m.name);
    }
  } while (names.size !== size);
  return [
    ...new Set(published.map(p => p.manifest.name).filter(n => names.has(n))),
  ].sort();
}
const started = Date.now();
let lastSnapshot;
let previous;
const cache = extractionCache();
for (const [i, row] of rows.entries()) {
  const files = git(
    repository,
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    row.base,
    row.sha,
  )
    .split('\0')
    .filter(Boolean);
  row.affected = [];
  if (
    files.some(f => f.startsWith('packages/') || f.startsWith('scripts/rslib/'))
  ) {
    const base =
      previous?.sha === row.base ? previous : revision(repository, row.base);
    const head = revision(repository, row.sha);
    previous = head;
    row.affected = affected(files, [base, head]);
    if (row.affected.length) {
      const opts = { packages: row.affected, fromSource: true, cache };
      const selection = JSON.stringify(row.affected);
      const a =
        lastSnapshot?.sha === base.sha && lastSnapshot.selection === selection
          ? lastSnapshot.snapshot
          : await extract({ ...opts, tree: base });
      const b = await extract({ ...opts, tree: head });
      lastSnapshot = { sha: head.sha, selection, snapshot: b };
      row.breaking = diff(a, b, {
        lockChanged: files.includes('pnpm-lock.yaml'),
      }).breaking;
    }
  }
  row.breaking ??= [];
  row.status = row.affected.length ? 'package-touching' : 'untouched';
  if (row.breaking.length)
    console.log('#' + row.pr, row.breaking.length, row.subject);
  if ((i + 1) % 50 === 0)
    console.log(
      i + 1 + '/500',
      Math.round((Date.now() - started) / 1000) + 's',
    );
}
const parity = [];
const tree = revision(repository, end);
for (const name of [
  '@modern-js/types',
  '@modern-js/server-core',
  '@modern-js/plugin-i18n',
]) {
  const pkg = tree.packages.find(p => p.manifest.name === name);
  if (
    name !== '@modern-js/types' &&
    !existsSync(join(pkg.directory, 'dist/types'))
  )
    execFileSync('pnpm', ['--filter', name, 'build'], {
      cwd: repository,
      stdio: 'inherit',
    });
  const opts = { packages: [name] };
  const a = await extract(opts),
    b = await extract({ ...opts, fromSource: true, tree, cache });
  const gaps = [];
  let entries = 0;
  let symbolsCompared = 0;
  const dist = a.packages[name],
    source = b.packages[name];
  for (const path of new Set([...Object.keys(dist), ...Object.keys(source)])) {
    const variants = dist[path] ?? {},
      others = source[path] ?? {};
    for (const condition of new Set([
      ...Object.keys(variants),
      ...Object.keys(others),
    ])) {
      entries++;
      const entry = variants[condition],
        other = others[condition];
      if (
        !entry?.available ||
        !other?.available ||
        entry.target !== other.target ||
        entry.incomplete !== other.incomplete ||
        Boolean(entry.symbols) !== Boolean(other.symbols)
      ) {
        gaps.push({ path, condition, reason: 'entry' });
      }
      const symbols = new Set([
        ...Object.keys(entry?.symbols ?? {}),
        ...Object.keys(other?.symbols ?? {}),
      ]);
      symbolsCompared += symbols.size;
      for (const symbol of symbols) {
        if (
          JSON.stringify(entry?.symbols?.[symbol]) !==
          JSON.stringify(other?.symbols?.[symbol])
        )
          gaps.push({ path, condition, symbol });
      }
    }
  }
  parity.push({ name, entries, symbolsCompared, gaps });
}
const count = field => {
  const counts = {};
  for (const f of rows.flatMap(r => r.breaking))
    counts[f[field]] = (counts[f[field]] ?? 0) + 1;
  return counts;
};
const summary = {
  base: rows[0].base,
  head: rows.at(-1).sha,
  releases,
  prs: rows.length,
  untouched: rows.filter(r => !r.affected.length).length,
  packageTouching: rows.filter(r => r.affected.length).length,
  flagged: rows.filter(r => r.breaking.length).length,
  byRule: count('rule'),
  byPackage: count('pkg'),
  parity,
  seconds: (Date.now() - started) / 1000,
};
await writeFile(values.out, JSON.stringify({ summary, rows }, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
