import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { analyze } from './analyze.mjs';
import { render } from './card.mjs';
import { git } from './git.mjs';

const baseline = '96ac6d108f53801fe8a9bb9b6ae3b4496f3b43b2';
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--500')) {
  console.error('用法：node scripts/pr-triage/backtest.mjs [--500]');
  process.exit(1);
}
const fullWindow = args.length === 1;
const count = fullWindow ? 500 : 200;
const range = `${fullWindow ? '29c6b2b559' : 'c1ca2689a9'}^1..${baseline}`;
const rows = git('log', '--first-parent', '--format=%H %s', range)
  .trimEnd()
  .split('\n');
const sample = rows.filter(
  s =>
    !/^\w+ (?:Release:? v|chore\(release\): )\d+\.\d+\.\d+ \(#\d+\)$/i.test(s),
);
assert.equal(rows.length - sample.length, fullWindow ? 35 : 13);
assert.equal(sample.length, count);
const results = new Map();
function checkResult(r) {
  assert.equal(
    r.score,
    Object.values(r.scoreBreakdown).reduce((a, b) => a + b, 0),
  );
  const [min, max] = {
    'low-effort': [0, 25],
    standard: [26, 65],
    deep: [70, 100],
  }[r.tier];
  assert(r.score >= min && r.score <= max && Number.isInteger(r.score));
  assert.equal(r.shouldComment, r.tier === 'low-effort' || r.alerts.length > 0);
}
for (const row of sample) {
  const [, sha, title, pr] = /^(\w+) (.*) \(#(\d+)\)$/.exec(row);
  const result = analyze({ commit: sha });
  checkResult(result);
  results.set(sha.slice(0, 10), { pr, title, result });
}
const all = [...results.values()];
const low = all.filter(x => x.result.tier === 'low-effort');
assert.equal(all.length, count);
assert.equal(new Set(all.map(x => x.pr)).size, count);
const percent = n =>
  `${n} / ${all.length} (${((100 * n) / all.length).toFixed(1)}%)`;
console.log(`基线 ${baseline}，剔除 ${rows.length - sample.length} 条发版`);
for (const tier of ['low-effort', 'standard', 'deep']) {
  const group = all.filter(x => x.result.tier === tier);
  console.log(
    `review: ${tier}\t${percent(group.length)}\t评论 ${group.filter(x => x.result.shouldComment).length}`,
  );
}
const comments = all.filter(x => x.result.shouldComment).length;
console.log(
  '发评论',
  percent(comments),
  '静音',
  percent(all.length - comments),
);
console.log('\n低精力清单');
for (const { pr, title, result: r } of low)
  console.log(`${r.head.slice(0, 10)} #${pr} ${r.score} ${r.rule.id} ${title}`);
console.log('\n历史回滚原件');
for (const commit of ['eda048d027', '310e37f558', '74c4a0322d', '4c37f8c199']) {
  const r = analyze({ commit });
  checkResult(r);
  assert.notEqual(r.tier, 'low-effort');
  console.log(
    commit,
    r.label,
    r.score,
    `评论=${r.shouldComment}`,
    r.renovate ? 'Renovate' : '常规源码',
    r.alerts.length ? JSON.stringify(r.alerts) : '',
  );
}
console.log('回滚原件 low-effort：0/4\n\n锚点验收');
const anchors = [
  ['132992725b', 'deep', true, ['.github/workflows/diff.yml:46', 'test:build']],
  ['2c7fdfd30e', 'deep', true, ['webpack', '@tailwindcss/node']],
  ['7ca66a2203', 'deep', true, ['serialize-javascript', '7.1.2', '7.1.3']],
  [
    '6c379ca9cc',
    'standard',
    true,
    ['pnpm-lock.yaml:2711', 'tests/integration/alias-set'],
  ],
  ...['6e904a84a1', 'e54c5ee741', '6847546f4d', 'b93aead055', 'bfb65af61e'].map(
    c => [c, 'low-effort', true, []],
  ),
  ...['96ac6d108f', '6706929f50', 'c87cfe21f9', '6a50ea0215', 'b1c101883c'].map(
    c => [c, 'standard', false, []],
  ),
  ...(fullWindow
    ? [
        ...['917a941d19', 'c2914eadfe'].map(c => [c, 'standard', false, []]),
        ...[
          'b73b60cb42',
          '2e79d8dc4b',
          '288fbb71b4',
          'dd0764cabe',
          'a31e6aea20',
        ].map(c => [c, 'low-effort', true, []]),
      ]
    : []),
  ['38f430ec35', 'standard', false, []],
  ['4207c9e2cf', 'deep', false, []],
  ...['12a4d73320', '65fbaa613d'].map(c => [c, 'standard', false, []]),
];
for (const [sha, tier, comment, needles] of anchors) {
  const { pr, result: r } = results.get(sha);
  assert.equal(r.tier, tier, sha);
  assert.equal(r.shouldComment, comment, sha);
  for (const needle of needles)
    assert(render(r).includes(needle), `${sha}: ${needle}`);
  console.log(`${sha} #${pr} ${r.label} ${r.score} 评论=${comment} ✓`);
}
for (const sha of [
  '96ac6d108f',
  'b1c101883c',
  'e54c5ee741',
  '132992725b',
  '2c7fdfd30e',
]) {
  const { pr, result } = results.get(sha);
  console.log(`\n#${pr}\n${render(result)}`);
}

// First-parent snapshots with workflow-review enabled. Compared with c77afa5035,
// only PRs touching .github/workflows/** gained workflow-edit evidence.
const historical = all.map(({ result: r }) =>
  JSON.stringify([r.head, r.tier, r.score, r.shouldComment, render(r)]),
);
assert.equal(
  createHash('sha256').update(historical.join('\n')).digest('hex'),
  fullWindow
    ? '554f2377482bec7b909965e2bdd09438417a9a012867979338c19a3c410da16e'
    : 'b39c320792822c245f60d6a3f65d561f28a1264bf131bbba9b8d10ca0b687d39',
  'historical tiers, scores, comment decisions and Markdown cards',
);
