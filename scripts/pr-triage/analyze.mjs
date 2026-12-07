import { posix } from 'node:path';
import { changes, git, hunks, resolve, tree } from './git.mjs';
import { packageImpact, workspaceOwner } from './graph.mjs';
import {
  deduplicated,
  lockAlerts,
  lockIndex,
  retiredKey,
  retirementOnly,
} from './lock.mjs';
import {
  allowlist,
  allowlistDelta,
  brokenScripts,
  controlPath,
  manifestDelta,
} from './manifests.mjs';
import {
  inspectCode,
  introduced,
  jsFile,
  proseOnly,
  publicEntries,
} from './source.mjs';

const lock = 'pnpm-lock.yaml';
const template = p => /^packages\/toolkit\/create\/template/.test(p);
const excluded = p =>
  p.startsWith('tests/utils/') ||
  template(p) ||
  /(?:^|\/)(?:skills\/|(?:AGENTS|CLAUDE)\.md$)/.test(p);
const testFile = p =>
  /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p) ||
  (p.includes('/__tests__/') && jsFile.test(p));
const testArea = p =>
  !excluded(p) &&
  (/^(?:tests|examples|benchmark)\//.test(p) ||
    (p.startsWith('packages/') &&
      (testFile(p) ||
        /\/(?:__tests__|tests|fixtures|__snapshots__)\//.test(p))));
function retirements(head, files, removed) {
  const dirs = new Set(removed.map(k => `tests/integration/${k}`));
  const candidates = new Set();
  for (const f of files)
    if (f.status === 'D' && testArea(f.path)) {
      for (
        let d = posix.dirname(f.path);
        testArea(`${d}/`);
        d = posix.dirname(d)
      )
        candidates.add(d);
    }
  for (const dir of candidates)
    if (
      !head.paths.has(dir) &&
      ![...head.paths.keys()].some(p => p.startsWith(`${dir}/`))
    )
      dirs.add(dir);
  return dirs;
}

function inspectChange(base, head, path, rangesFor) {
  const ranges = rangesFor(path);
  return {
    before: inspectCode(base.read(path), path, ranges.before),
    after: inspectCode(head.read(path), path, ranges.after),
  };
}

function testBudget(base, head, files, rangesFor) {
  const budget = { deleted: 0, added: 0, removed: 0, skips: [] };
  for (const { path, status } of files) {
    if (!jsFile.test(path)) continue;
    const { before, after } = inspectChange(base, head, path, rangesFor);
    if (status === 'D' && testFile(path)) budget.deleted++;
    budget.added += after.assertions;
    budget.removed += before.assertions;
    budget.skips.push(...introduced(before.skips, after.skips));
  }
  return budget;
}

const coreEntries = new Set([
  'packages/solutions/app-tools',
  'packages/runtime/plugin-runtime',
  'packages/server/server',
  'packages/server/prod-server',
  'packages/toolkit/create',
]);

function isPackagePatch(base, head, note, packageName) {
  const text = head.read(note.path);
  const front = text.match(/^---\r?\n([^\n]+)\r?\n---(?:\r?\n|$)/)?.[1];
  const entry = front?.match(/^['"]?([^'"\s:]+)['"]?:\s*patch\s*$/);
  return (
    entry &&
    entry[1] === packageName &&
    (note.status !== 'M' ||
      base.read(note.path).split(/^---\s*$/m)[1] === text.split(/^---\s*$/m)[1])
  );
}

function leafPackage(base, head, files, impact, rangesFor) {
  if (!impact.complete || impact.changed.size !== 1) return;
  const [dir] = impact.changed;
  if (coreEntries.has(dir)) return;
  const src = files.filter(
    f =>
      !testArea(f.path) &&
      f.path.startsWith(`${dir}/src/`) &&
      jsFile.test(f.path),
  );
  if (src.length !== 1) return;
  const [f] = src;
  if (f.added + f.removed > 40) return;
  const tests = files.filter(
    x =>
      testFile(x.path) &&
      [base, head].every(
        t => !t.paths.has(x.path) || workspaceOwner(t, x.path) === dir,
      ),
  );
  const notes = files.filter(x => /^\.changeset\/[^/]+\.md$/.test(x.path));
  if (
    tests.length > 1 ||
    notes.length > 1 ||
    files.length !== 1 + tests.length + notes.length
  )
    return;
  const manifest = head.manifest(dir) ?? base.manifest(dir);
  if (!manifest) return;
  if (notes.length && !isPackagePatch(base, head, notes[0], manifest.name))
    return;
  const { before, after } = inspectChange(base, head, f.path, rangesFor);
  if (introduced(before.dangers, after.dangers).length) return;
  const entries = publicEntries(manifest, f.path.slice(dir.length + 1));
  let testAssertions = 0;
  let testDangers = [];
  if (tests.length) {
    const test = inspectChange(base, head, tests[0].path, rangesFor);
    const from = posix.dirname(tests[0].path);
    if (
      !introduced(test.before.assertionCalls, test.after.assertionCalls)
        .length ||
      introduced(test.before.skips, test.after.skips).length ||
      !test.after.imports.some(id =>
        id.startsWith('.')
          ? [
              f.path,
              f.path.replace(jsFile, ''),
              f.path.replace(/\/index\.[^/]+$/, ''),
            ].includes(posix.join(from, id))
          : entries.some(e => posix.join(manifest.name, e) === id),
      )
    )
      return;
    testAssertions = test.after.assertions;
    testDangers = introduced(test.before.dangers, test.after.dangers);
  }
  const downstream = impact.reachablePackages.some(pkg => pkg.dir !== dir);
  const evidence = {
    source: {
      path: f.path,
      before: before.symbols,
      after: after.symbols,
      entries,
    },
    testAssertions,
  };
  if (downstream)
    return { standard: true, kind: '其他发布包依赖此包', ...evidence };
  if (!testDangers.length) return { kind: '单叶包小修', ...evidence };
}

export function lowRule(
  base,
  head,
  files,
  { only, retired, dedupe, cleanLock, deps, impact },
  rangesFor = path => hunks(base, head, path),
) {
  if (
    !files.length ||
    deps.invalid.length ||
    files.some(
      f =>
        excluded(f.path) ||
        (f.binary && (!testArea(f.path) || jsFile.test(f.path))) ||
        [base, head].some(
          t =>
            t.paths.has(f.path) &&
            t.paths.get(f.path).mode !== '100644' &&
            t.paths.get(f.path).mode !== '100755',
        ),
    )
  )
    return;
  if (files.length === 1 && dedupe.length)
    return { kind: '机械锁去重', blocks: dedupe };
  if (
    files.every(
      f =>
        testArea(f.path) ||
        (only && f.path === allowlist) ||
        (cleanLock && f.path === lock),
    )
  ) {
    // Even a workspace nested under a test directory can ship production code.
    for (const f of files.filter(x => testArea(x.path))) {
      let d = posix.dirname(f.path);
      while (d !== '.') {
        if (base.published(d) || head.published(d)) {
          if (
            !testFile(f.path) &&
            !/^(?:.*\/)?(?:tests|__tests__|fixtures|__snapshots__)\//.test(
              f.path.slice(d.length + 1),
            )
          )
            return;
          break;
        }
        d = posix.dirname(d);
      }
    }
    const budget = testBudget(base, head, files, rangesFor);
    if (budget.deleted || budget.removed || budget.skips.length)
      return {
        standard: true,
        kind: budget.skips.length
          ? '新增跳过或独占测试标记'
          : '删除测试文件或断言',
        budget,
      };
    return {
      kind: only || cleanLock ? '干净退场' : '纯测试或独立示例',
      budget,
      retired,
    };
  }
  if (files.every(f => /^packages\/document\/docs\/.*\.mdx?$/.test(f.path))) {
    for (const f of files)
      if (!proseOnly(base.read(f.path), head.read(f.path), rangesFor(f.path)))
        return { standard: true, kind: '文档含可执行语法', path: f.path };
    return { kind: '文档文案或展示代码' };
  }
  if (
    files.every(
      f =>
        f.path.endsWith('.md') &&
        !f.path.startsWith('packages/document/docs/') &&
        (!f.path.startsWith('.changeset/') ||
          (base.read(f.path).match(/^---\r?\n[\s\S]*?^---$/m)?.[0] ?? '') ===
            (head.read(f.path).match(/^---\r?\n[\s\S]*?^---$/m)?.[0] ?? '')),
    )
  )
    return { kind: '非执行说明文案' };
  return leafPackage(base, head, files, impact, rangesFor);
}

export function scoreFor(tier, count, lines, alerts) {
  const [base, cap] = {
    'low-effort': [5, 25],
    standard: [30, 65],
    deep: [70, 100],
  }[tier];
  const scoreBreakdown = {
    基础: base,
    文件数: Math.min(count, 10),
    增删行数: Math.min(Math.ceil(lines / 25), 10),
  };
  scoreBreakdown.警报 = Math.min(
    new Set(alerts.map(a => a.code)).size * 5,
    cap - base - scoreBreakdown.文件数 - scoreBreakdown.增删行数,
  );
  return {
    score: Object.values(scoreBreakdown).reduce((a, b) => a + b, 0),
    scoreBreakdown,
  };
}
export function analyze({ commit, base: from, head: to = 'HEAD', author }) {
  const head = tree(resolve(commit ?? to)),
    base = tree(resolve(commit ? `${head.rev}^1` : from));
  const authorSource = author === undefined ? 'commit' : 'override';
  const renovate =
    author === undefined
      ? /renovate/i.test(git('show', '-s', '--format=%an <%ae>', head.rev))
      : /^(?:app\/)?renovate(?:\[bot\])?$/i.test(author);
  const files = changes(base, head),
    paths = new Set(files.map(f => f.path));
  const delta = paths.has(allowlist)
    ? allowlistDelta(base.read(allowlist), head.read(allowlist))
    : { removed: [], only: false };
  const dirs = retirements(head, files, delta.removed);
  const deps = manifestDelta(base, head, files);
  const impact = packageImpact(
    base,
    head,
    files.filter(f => !testArea(f.path) && !/\.mdx?$/i.test(f.path)),
  );
  const controls = files
    .filter(f => controlPath(f.path, delta.only))
    .map(f => f.path);
  if (deps.invalid.includes('package.json')) controls.push('package.json');
  const alerts = brokenScripts(head, deps.missing);
  let dedupe = [],
    cleanLock = false;
  if (dirs.size || paths.has(lock)) {
    const after = lockIndex(head.read(lock));
    for (const [dir, b] of after.importers)
      if (retiredKey(dir, dirs))
        alerts.push({ code: 'retired-importer', dir, line: b.line });
    if (paths.has(lock)) {
      const before = lockIndex(base.read(lock));
      alerts.push(...lockAlerts(before, after, deps));
      cleanLock = retirementOnly(before, after.text, dirs);
      if (files.length === 1) dedupe = deduplicated(before, after);
    }
  }
  const hard =
    renovate ||
    controls.length ||
    deps.contracts.length ||
    alerts.some(a => a.code !== 'retired-importer');
  let rule;
  if (!hard && !alerts.length) {
    try {
      rule = lowRule(base, head, files, {
        only: delta.only,
        retired: delta.removed,
        dedupe,
        cleanLock,
        deps,
        impact,
      });
    } catch (error) {
      if (error.code !== 'BABEL_PARSE_ERROR') throw error;
      rule = { standard: true, kind: '语法无法静态解析' };
    }
  }
  const tier = hard
    ? 'deep'
    : rule && !rule.standard
      ? 'low-effort'
      : 'standard';
  const added = files.reduce((n, f) => n + f.added, 0),
    removed = files.reduce((n, f) => n + f.removed, 0);
  return {
    base: base.rev,
    head: head.rev,
    authorSource,
    renovate,
    tier,
    label: `review: ${tier}`,
    ...scoreFor(tier, files.length, added + removed, alerts),
    shouldComment: tier === 'low-effort' || alerts.length > 0,
    rule: rule ?? {
      kind: alerts.length
        ? '静态警报'
        : renovate
          ? 'Renovate 更新'
          : controls.length
            ? '工程控制文件'
            : deps.contracts.length
              ? '包入口或脚本'
              : deps.targets.size
                ? '依赖改动'
                : '常规改动',
    },
    alerts,
    controls,
    contracts: deps.contracts,
    reachablePackages: impact.reachablePackages,
    added,
    removed,
    files,
  };
}
