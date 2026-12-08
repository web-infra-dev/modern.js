// Regenerate the complete file-sized inventory without loading it into agent context.
// node scripts/agent-guidance-audit/inventory.mjs [--claims]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = file => fs.readFileSync(path.join(here, file), 'utf8');
const { baseline } = JSON.parse(read('protocol.json'));
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20 });
const tree = git('ls-tree', '-rlz', baseline).split('\0').filter(Boolean);
const sizes = new Map(
  tree.map(row => {
    const [meta, p] = row.split('\t');
    return [p, Number(meta.trim().split(/\s+/).at(-1))];
  }),
);
const evidence = read('claims.tsv')
  .trimEnd()
  .split('\n')
  .map(row => row.split('\t'));
const claims = new Map();
for (const [p, span, c, claim, ...extra] of evidence) {
  assert(
    sizes.has(p) &&
      /^\d+(?:-\d+)?$/.test(span) &&
      ['R', 'M', 'J'].includes(c) &&
      claim &&
      !extra.length,
    `Invalid ledger entry ${p}:${span}`,
  );
  if (!claims.has(p)) claims.set(p, []);
  claims.get(p).push({ span, c, claim });
}
for (const [p, entries] of claims) {
  const source = git('show', `${baseline}:${p}`).trimEnd().split('\n');
  for (const { span } of entries) {
    const [start, end = start] = span.split('-').map(Number);
    assert(
      start >= 1 && end >= start && end <= source.length,
      `Invalid baseline range ${p}:${span}`,
    );
  }
}
const isDoc = p =>
  /\.(?:mdx?|markdown|mdc|rst|txt)$/i.test(p) ||
  /(?:^|\/)(?:\.cursorrules|CLAUDE|AGENTS|LICENSE|THIRD-PARTY-LICENSE|NOTICE|COPYING)$/.test(
    p,
  );
const isRule = p =>
  /(?:^|\/)(?:\.cursor\/rules|\.github\/instructions|\.claude\/rules)\//.test(
    p,
  );
const isSkill = p =>
  /^(?:\.agents\/)?skills\//.test(p) || p === '.claude/skills';
function scope(p) {
  if (
    /(?:^|\/)(?:LICENSE|THIRD-PARTY-LICENSE|NOTICE|COPYING|OFL\.txt)$/.test(p)
  )
    return 'legal notice';
  if (/(?:^|\/)AGENTS\.md$/.test(p)) return 'agent instructions';
  if (isRule(p)) return 'agent rules';
  if (isSkill(p))
    return p === '.claude/skills'
      ? 'discovery symlink'
      : isDoc(p)
        ? 'skill text'
        : 'executable skill asset';
  if (claims.has(p)) return 'mixed-use specification or workflow';
  if (p.startsWith('packages/document/docs/')) return 'product documentation';
  if (/(?:^|\/)(?:fixtures?|integration|sandbox)\//i.test(p))
    return 'test/example input';
  if (/CHANGELOG\.md$/i.test(p)) return 'release history';
  if (/^(?:examples|benchmark)\//.test(p))
    return 'example documentation or data';
  return 'human reference or asset';
}
if (process.argv.includes('--claims')) {
  console.log('path\tbaseline_lines\tclass\tclaim_and_evidence');
  for (const row of evidence) console.log(row.join('\t'));
} else {
  const exposure = process.argv.includes('--exposure');
  const runs = exposure ? JSON.parse(read('evidence.json')).samples : [];
  const arms = ['A', 'B', 'C'];
  console.log(
    [
      'path',
      'baseline_bytes',
      'scope',
      'R',
      'M',
      'J',
      ...(exposure
        ? arms.flatMap(a => [`${a}_opened`, `${a}_injected_root_or_metadata`])
        : []),
    ].join('\t'),
  );
  for (const [p, size] of sizes) {
    if (!(isDoc(p) || isRule(p) || isSkill(p) || claims.has(p))) continue;
    const entries = claims.get(p) ?? [];
    console.log(
      [
        p,
        size,
        scope(p),
        ...['R', 'M', 'J'].map(c => entries.filter(e => e.c === c).length),
        ...(exposure
          ? arms.flatMap(a => {
              const arm = runs.filter(r => r.arm === a);
              return [
                arm.filter(r => r.opened.includes(p)).length,
                arm.filter(
                  r => p === 'AGENTS.md' || r.skillMetadataInjected.includes(p),
                ).length,
              ];
            })
          : []),
      ].join('\t'),
    );
  }
}
