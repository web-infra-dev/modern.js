import { describe, expect, it } from '@rstest/core';
import { analyze, lowRule, scoreFor } from './analyze.mjs';
import { render } from './card.mjs';
import { workspacePatterns } from './git.mjs';
import { packageImpact } from './graph.mjs';
import {
  deduplicated,
  lockAlerts,
  lockIndex,
  retirementOnly,
} from './lock.mjs';
import {
  allowlist,
  allowlistDelta,
  controlPath,
  manifestDelta,
  scriptCalls,
} from './manifests.mjs';
import { commandLiterals, inspectCode, proseOnly } from './source.mjs';

describe('先按路径和清单定档', () => {
  it('控制文件只在规定位置生效', () => {
    for (const p of [
      '.github/workflows/build.yml',
      '.github/renovate.json5',
      'scripts/foo/config.json',
      '.release/plan',
      'tsconfig.foo.json',
      'rstest.config.mts',
      '.changeset/config.json',
      '.prettierrc',
      'packages/toolkit/utils/compiled/a/index.js',
    ])
      expect(controlPath(p, false)).toBe(true);
    for (const p of [
      'docs/tsconfig.json',
      'scripts/foo/README.md',
      '.github/PULL_REQUEST_TEMPLATE.md',
      'tests/a/package.json',
    ])
      expect(controlPath(p, false)).toBe(false);
  });
  it('清单只许删条目，不能建表、删表、新增或改序', () => {
    const old = '["a","b","c"]';
    expect(allowlistDelta(old, '["a","c"]')).toEqual({
      only: true,
      removed: ['b'],
    });
    for (const [a, b] of [
      ['', '[]'],
      [old, ''],
      [old, '["a","d"]'],
      [old, '["c","a"]'],
    ])
      expect(allowlistDelta(a, b).only).toBe(false);
  });
  it('从 Git 版本的工作区配置取包含和排除模式', () => {
    expect(
      workspacePatterns(
        'packages:\n  - packages/*\n# 注释\n  - "!packages/private"\nother: true',
      ),
    ).toEqual(['packages/*', '!packages/private']);
  });
  it('exports 对键序敏感，scripts 不因仅重排报错，base 发布包也受保护', () => {
    const a = {
      exports: { import: './a', default: './b' },
      scripts: { build: 'b', test: 't' },
    };
    const b = {
      exports: { default: './b', import: './a' },
      scripts: { test: 't', build: 'b' },
    };
    const fake = (manifest, published) => ({
      read: () => '',
      manifest: () => manifest,
      published: () => published,
    });
    expect(
      manifestDelta(fake(a, true), fake(b, false), [
        { path: 'packages/p/package.json' },
      ]).contracts,
    ).toEqual(['packages/p/package.json：exports']);
    expect(
      manifestDelta(fake(a, false), fake(b, false), [
        { path: 'tests/p/package.json' },
      ]).contracts,
    ).toEqual([]);
    const root = (x, y) =>
      manifestDelta(fake(x, false), fake(y, false), [{ path: 'package.json' }])
        .contracts;
    expect(
      root({ devDependencies: { d: '1' } }, { devDependencies: { d: '2' } }),
    ).toEqual([]);
    expect(
      root(
        { devDependencies: { d: '1' } },
        { devDependencies: { other: '1' } },
      ),
    ).toHaveLength(1);
    expect(
      root({ scripts: { build: 'a' } }, { scripts: { build: 'b' } }),
    ).toHaveLength(1);
  });
  it('从脚本调用参数而不是注释和描述中提取行号', () => {
    const cmd = 'pnpm --filter pkg run check';
    expect(
      commandLiterals(
        `// execSync('${cmd}')\nconsole.log('${cmd}')\nexecSync(\n '${cmd}')`,
        'scripts/run.mjs',
      ),
    ).toEqual([{ cmd, line: 4 }]);
    expect(
      commandLiterals(
        JSON.stringify({ description: cmd, scripts: { ci: cmd } }, null, 2),
        'package.json',
      ),
    ).toEqual([{ cmd, line: 4 }]);
  });
  it('只认准确的命令、包名、目录和完整脚本名', () => {
    const missing = [{ key: 'test:build', pkg: '@m/p', dir: 'packages/p' }];
    const calls = cmd => scriptCalls(cmd, 'scripts/check.sh', missing);
    for (const cmd of [
      'pnpm --filter "@m/p" run test:build',
      'FOO=1 pnpm -C ./packages/p test:build',
      'yarn workspace @m/p run test:build',
      'true && pnpm --dir packages/p run test:build',
    ])
      expect(calls(cmd)).toEqual(missing);
    for (const cmd of [
      'pnpm --filter @m/p test:build-old',
      'pnpm --filter @m/px test:build',
      '# pnpm --filter @m/p test:build',
      'echo pnpm --filter @m/p test:build',
      'echo "ok && pnpm --filter @m/p test:build"',
    ])
      expect(calls(cmd)).toEqual([]);
  });
});

describe('两种锁文件字节证明和两种解析警报', () => {
  const block = '  a@1: {}\n\n',
    other = '  b@2: {}\n\n';
  it('非相邻重复可保留后一个，但多改一个空格也不放行', () => {
    const old = lockIndex(`packages:\n${block}${other}${block}`);
    expect(deduplicated(old, lockIndex(`packages:\n${other}${block}`))).toEqual(
      ['packages/a@1'],
    );
    expect(
      deduplicated(old, lockIndex(`packages:\n${other}${block}\n`)),
    ).toEqual([]);
    expect(deduplicated(old, lockIndex(`packages:\n${other}`))).toEqual([]);
  });
  it('只删指定 importer，绝不吞掉额外的锁改动', () => {
    const start = 'importers:\n\n',
      stale = '  tests/out: {}\n\n',
      ok = '  tests/stays: {}\n\n';
    const old = lockIndex(start + stale + ok);
    expect(retirementOnly(old, start + ok, new Set(['tests/out']))).toBe(true);
    expect(
      retirementOnly(old, start + ok.trimEnd(), new Set(['tests/out'])),
    ).toBe(false);
    expect(retirementOnly(old, start, new Set(['tests/out']))).toBe(false);
  });
  const text = (peer, version, dep) =>
    `importers:\n  packages/a:\n    dependencies:\n      x:\n        specifier: ^1\n        version: ${version}(peer@${peer})\n\nsnapshots:\n  webpack@5(peer@${peer}):\n    dependencies:\n      d: ${dep}(peer@${peer})\n`;
  const opts = {
    targetDirs: new Set(['tests']),
    isCore: n => n === 'webpack',
    checkDrift: true,
    implicitPackage: d => d === 'packages/a',
  };
  it('同版本换 peer 后缀不会凭空报警', () => {
    expect(
      lockAlerts(lockIndex(text(1, 1, 1)), lockIndex(text(2, 1, 1)), opts),
    ).toEqual([]);
  });
  it('区分额外 importer、核心包内部的解析以及清单未声明的换版', () => {
    const alerts = lockAlerts(
      lockIndex(text(1, 1, 1)),
      lockIndex(text(1, 2, 2)),
      opts,
    );
    expect(alerts).toEqual([
      { code: 'lock-drift', packages: ['webpack'], importers: ['packages/a'] },
      {
        code: 'implicit-dependency',
        dir: 'packages/a',
        name: 'x',
        from: '1',
        to: '2',
        line: 6,
        side: 'head',
      },
    ]);
  });
});

describe('按改动行检查源码和文档', () => {
  it('统计 AST 而非注释、字符串或每行的调用次数', () => {
    const r = inspectCode(
      '// expect(x)\n"it.skip()"\nexpect(x); expect(y);\nit.only("x", f);',
      'a.test.ts',
      [[1, 4]],
    );
    expect(r.assertions).toBe(1);
    expect(r.skips).toEqual(['only']);
  });
  it('识别类型逃逸、文件写入别名和已有危险模块的新调用', () => {
    const r = inspectCode(
      "import {rm as remove} from 'node:fs/promises'\nimport cp from 'node:child_process'\n// @ts-expect-error\nconst f = (x:any) => {remove(x); eval(x); new Function(x); cp.exec(x)}",
      'foo.ts',
      [[3, 4]],
    );
    expect(r.dangers).toEqual(
      expect.arrayContaining([
        'any',
        'remove',
        'eval',
        'Function',
        'child_process.exec',
        '@ts-expect-error',
      ]),
    );
    expect(r.symbols).toEqual([{ name: 'f', line: 4 }]);
  });
  it.each([
    ['````tsx\n```\n<Demo x={x}/>\n````', 3, true],
    ['导入 `import {x}`', 1, true],
    ['<Demo\n  label="x"\n/>', 2, false],
    ['export {\n x,\n y\n}', 2, false],
    ['{\n a+b\n}', 2, false],
    ['<PackageManagerTabs />', 1, false],
    ['```tsx live\n<Demo/>\n```', 2, false],
    ['<Demo title="a > b"\n  label="new"\n/>', 2, false],
  ])('识别完整文档语境 %s', (text, line, ok) =>
    expect(proseOnly('', text, { before: [], after: [[line, line]] })).toBe(ok),
  );
  it('删除围栏暴露原本不执行的代码时不放行', () =>
    expect(
      proseOnly('```js\nexport default 1\n```', 'export default 1', {
        before: [
          [1, 1],
          [3, 3],
        ],
        after: [],
      }),
    ).toBe(false));
});

function snapshot(manifests, contents) {
  return {
    workspaces: new Set(Object.keys(manifests)),
    paths: new Map(Object.keys(contents).map(p => [p, { mode: '100644' }])),
    manifest: dir => manifests[dir],
    published: dir => Boolean(manifests[dir] && !manifests[dir].private),
    read: p => contents[p] ?? '',
  };
}

describe('两个版本的工作区反向依赖图', () => {
  const path = 'packages/a/src/index.ts';
  it('只沿运行、peer 和可选边走最短链。私包可中转，自环和循环会终止', () => {
    const t = snapshot(
      {
        'packages/a': { name: 'a', dependencies: { a: '*', c: '*' } },
        'packages/b': { name: 'b', private: true, dependencies: { a: '*' } },
        'packages/c': { name: 'c', peerDependencies: { b: '*' } },
        'packages/d': { name: 'd', optionalDependencies: { c: '*', a: '*' } },
        'packages/e': { name: 'e', devDependencies: { a: '*' } },
        'tests/app': { name: 'fixture', dependencies: { a: '*' } },
      },
      { [path]: '' },
    );
    expect(packageImpact(t, t, [{ path }]).reachablePackages).toEqual([
      { name: 'a', dir: 'packages/a', path: ['a'] },
      { name: 'c', dir: 'packages/c', path: ['a', 'b', 'c'] },
      { name: 'd', dir: 'packages/d', path: ['a', 'd'] },
    ]);
  });
  it('源文件移动时保留两端所有者，跨版本取最短路径，不能把两端的边拼起来', () => {
    const next = 'packages/new/src/index.ts';
    const common = {
      'packages/mid': { name: 'mid', dependencies: { a: '*' } },
      'packages/consumer': { name: 'consumer', dependencies: { mid: '*' } },
    };
    const base = snapshot(
      { ...common, 'packages/a': { name: 'a' } },
      { [path]: '' },
    );
    const head = snapshot(
      {
        ...common,
        'packages/new': { name: 'new' },
        'packages/mid': { name: 'mid' },
        'packages/consumer': {
          name: 'consumer',
          peerDependencies: { new: '*' },
        },
        'packages/late': { name: 'late', dependencies: { mid: '*' } },
      },
      { [next]: '' },
    );
    const impact = packageImpact(base, head, [{ path }, { path: next }]);
    expect(impact.changed).toEqual(new Set(['packages/a', 'packages/new']));
    expect(impact.reachablePackages.map(p => p.path)).toEqual([
      ['a'],
      ['new', 'consumer'],
      ['a', 'mid'],
      ['new'],
    ]);
    expect(packageImpact(base, head, []).reachablePackages).toEqual([]);
  });
  it('新增源码也检查已有包在 base 的消费者，私有子工作区不归到父发布包', () => {
    const nested = 'packages/a/nested/src/x.ts';
    const both = {
      'packages/a': { name: 'a' },
      'packages/a/nested': { name: 'nested', private: true },
    };
    const base = snapshot(
      { ...both, 'packages/old': { name: 'old', dependencies: { a: '*' } } },
      {},
    );
    const head = snapshot(both, { [path]: '', [nested]: '' });
    expect(
      packageImpact(base, head, [{ path }]).reachablePackages.map(p => p.path),
    ).toEqual([['a'], ['a', 'old']]);
    expect(
      packageImpact(base, head, [{ path: nested }]).reachablePackages,
    ).toEqual([]);
  });
});

// Synthetic whole-file replacements use the real AST and the same rule as Git diffs.
function classify(manifests, oldFiles, newFiles) {
  const base = snapshot(manifests, oldFiles),
    head = snapshot(manifests, newFiles);
  const files = [...new Set([...base.paths.keys(), ...head.paths.keys()])].map(
    path => ({
      path,
      status: !base.paths.has(path) ? 'A' : !head.paths.has(path) ? 'D' : 'M',
      added: head.read(path).split('\n').filter(Boolean).length,
      removed: base.read(path).split('\n').filter(Boolean).length,
    }),
  );
  const ranges = text => (text ? [[1, text.split('\n').length]] : []);
  const { only, removed } = allowlistDelta(
    base.read(allowlist),
    head.read(allowlist),
  );
  return lowRule(
    base,
    head,
    files,
    {
      deps: { invalid: [] },
      dedupe: [],
      only,
      retired: removed,
      impact: packageImpact(base, head, files),
    },
    p => ({ before: ranges(base.read(p)), after: ranges(head.read(p)) }),
  );
}

describe('单叶包准入和纯测试结构条件', () => {
  const dir = 'packages/cli/plugin-ssg',
    src = dir + '/src/index.ts',
    test = dir + '/tests/a.test.ts',
    note = '.changeset/leaf.md';
  const manifests = { [dir]: { name: 'leaf', exports: './src/index.ts' } };
  const source = { [src]: 'export const value = 1' };
  const spec = "import {value} from 'leaf'\nexpect(value).toBe(1)";
  const patch = '---\n"leaf": patch\n---\nfix';
  it.each(['leaf', '../src/index'])(
    '允许包入口或直接引用 %s，卡片给出叶包、符号和入口',
    id => {
      const rule = classify(
        manifests,
        {},
        { ...source, [test]: spec.replace('leaf', id), [note]: patch },
      );
      expect(rule).toMatchObject({ kind: '单叶包小修', testAssertions: 1 });
      const card = render({
        tier: 'low-effort',
        label: 'review: low-effort',
        score: 9,
        alerts: [],
        rule,
      });
      for (const fact of [
        '未被其他发布包依赖',
        src + ':1',
        'value',
        '包入口 `.`',
      ])
        expect(card).toContain(fact);
      expect(card.split('\n')).toHaveLength(3);
    },
  );
  it.each([
    'packages/solutions/app-tools',
    'packages/runtime/plugin-runtime',
    'packages/server/server',
    'packages/server/prod-server',
    'packages/toolkit/create',
  ])('即使零下游也排除核心主入口 %s', d => {
    expect(
      classify(
        { [d]: { name: 'entry' } },
        {},
        { [d + '/src/a.ts']: 'export const a = 1' },
      ),
    ).toBeUndefined();
  });
  it('源码增删合计最多 40 行，必须属于发布包', () => {
    const lines = n => Array(n).fill('work()').join('\n');
    const edit = n =>
      classify(manifests, { [src]: lines(20) }, { [src]: lines(n) });
    expect(edit(20)?.kind).toBe('单叶包小修');
    expect(edit(21)).toBeUndefined();
    expect(
      classify({ [dir]: { name: 'leaf', private: true } }, {}, source),
    ).toBeUndefined();
  });
  it('排除第二个源文件、额外测试或文件、不合规 changeset 和缺少证明的测试', () => {
    for (const extra of [
      { [dir + '/src/b.ts']: 'f()' },
      { [dir + '/README.md']: 'text' },
      { [test]: spec, [dir + '/b.test.ts']: spec },
      { [test]: spec, [note]: patch, '.changeset/b.md': patch },
      { [note]: patch.replace('patch', 'minor') },
      { [note]: patch.replace('leaf', 'other') },
      { [test]: spec.replace('leaf', 'other') },
      { [test]: "import 'leaf'" },
      { [test]: spec + '\nit.skip("x", f)' },
      { [test]: spec + '\nfs.writeFile("x", value)' },
      { 'packages/other/tests/a.test.ts': spec },
    ])
      expect(classify(manifests, {}, { ...source, ...extra })).toBeUndefined();
    for (const danger of [
      'export const a: any = 1',
      '// @ts-ignore\nf()',
      'eval(x)',
      'new Function(x)',
      "require('child_process')",
      "require('fs').rm(x)",
    ])
      expect(classify(manifests, {}, { [src]: danger })).toBeUndefined();
  });
  it('共享测试工具单独或随测试改动都不能准入', () => {
    const helper = { 'tests/utils/helper.js': 'export const x = 1' };
    expect(classify({}, {}, helper)).toBeUndefined();
    expect(
      classify({}, {}, { ...helper, 'tests/a.test.ts': 'expect(x)' }),
    ).toBeUndefined();
    expect(
      classify(
        {},
        {},
        { 'tests/a.test.ts': "import {x} from './utils/helper.js'\nexpect(x)" },
      )?.kind,
    ).toBe('纯测试或独立示例');
  });
  it('删除一个空测试或一行既有断言即进常规档，补更多断言也不能抵消', () => {
    const p = 'tests/a.test.ts';
    expect(classify({}, { [p]: '// empty' }, {})).toMatchObject({
      standard: true,
      budget: { deleted: 1, removed: 0 },
    });
    expect(
      classify({}, { [p]: 'expect(old)' }, { [p]: 'expect(a)\nexpect(b)' }),
    ).toMatchObject({
      standard: true,
      budget: { deleted: 0, removed: 1, added: 2 },
    });
    for (const marker of ['skip', 'only', 'todo'])
      expect(classify({}, {}, { [p]: `it.${marker}('x', f)` })?.standard).toBe(
        true,
      );
  });
  it('只删除 fixture 并移出集成清单可干净退场，同时删除测试文件则进入常规档', () => {
    const base = {
      [allowlist]: '["old"]',
      'tests/integration/old/fixture.json': '{}',
    };
    const head = { [allowlist]: '[]' };
    expect(classify({}, base, head)).toEqual({
      kind: '干净退场',
      budget: { deleted: 0, added: 0, removed: 0, skips: [] },
      retired: ['old'],
    });
    expect(
      classify({}, { ...base, 'tests/integration/old/a.test.ts': '' }, head),
    ).toMatchObject({
      standard: true,
      budget: { deleted: 1 },
    });
  });
});

describe('真实 Git 对象与输出契约', () => {
  it.each([
    ['96ac6d108f', 'standard', false, '删除 1 个测试文件'],
    ['6a50ea0215', 'standard', false, 'parseCookie'],
    ['6e904a84a1', 'low-effort', true, '只改了测试或独立示例'],
    ['6e86aaccd8', 'low-effort', true, '未被其他发布包依赖'],
    ['e54c5ee741', 'low-effort', true, 'lazy-compilation.mdx'],
    ['bfb65af61e', 'low-effort', true, 'glob@14.0.6'],
    ['b93aead055', 'low-effort', true, 'PULL_REQUEST_TEMPLATE'],
    ['132992725b', 'deep', true, '.github/workflows/diff.yml:46'],
    ['2c7fdfd30e', 'deep', true, '@tailwindcss/node'],
    ['7ca66a2203', 'deep', true, 'serialize-javascript'],
    ['6c379ca9cc', 'standard', true, 'pnpm-lock.yaml:2711'],
    ['4207c9e2cf', 'deep', false, 'Renovate 更新'],
    ['38f430ec35', 'standard', false, '文档含可执行语法'],
    ['12a4d73320', 'standard', false, '依赖改动'],
    ['58177fc737', 'standard', false, '常规改动'],
  ])('%s ⇒ %s', (commit, tier, shouldComment, evidence) => {
    const r = analyze({ commit });
    expect(r).toMatchObject({ tier, label: `review: ${tier}`, shouldComment });
    const [marker, title, ...facts] = render(r).split('\n');
    expect(marker).toBe('<!-- modern-pr-triage -->');
    expect(title).toContain(`${r.label} · ${r.score}/100`);
    expect(facts.length).toBeGreaterThanOrEqual(1);
    expect(facts.length).toBeLessThanOrEqual(2);
    expect([title, ...facts].join('\n')).toContain(evidence);
    if (r.rule.budget) expect(r.reachablePackages).toEqual([]);
  });
  it('按目录列出改动包及其下游，卡片指到具体源码符号', () => {
    const r = analyze({ commit: 'b1c101883c' });
    expect(r.tier).toBe('standard');
    expect(render(r)).toContain('container.ts:19` 改了 `calculateSize');
    expect(r.reachablePackages).toHaveLength(14);
    expect(r.reachablePackages[0].path).toEqual([
      '@modern-js/runtime-utils',
      '@modern-js/plugin-data-loader',
      '@modern-js/app-tools',
      '@modern-js/adapter-rstest',
    ]);
    const i18n = analyze({ commit: 'c2914eadfe' });
    expect(i18n.rule.kind).toBe('其他发布包依赖此包');
    expect(i18n.reachablePackages.map(p => p.path)).toEqual([
      [
        '@modern-js/i18n-utils',
        '@modern-js/app-tools',
        '@modern-js/adapter-rstest',
      ],
      ['@modern-js/i18n-utils', '@modern-js/app-tools'],
      ['@modern-js/i18n-utils'],
    ]);
  });
  it('显式作者优先，commit 与父提交范围等价', () => {
    const r = analyze({ commit: '4207c9e2cf', author: 'human' });
    expect(r).toMatchObject({
      tier: 'standard',
      renovate: false,
      shouldComment: false,
    });
    expect(analyze({ base: r.base, head: r.head, author: 'human' })).toEqual(r);
    expect(
      analyze({ commit: '96ac6d108f', author: 'app/renovate' }),
    ).toMatchObject({ tier: 'deep', renovate: true, shouldComment: false });
  });
  it.each([
    ['low-effort', 5, 25],
    ['standard', 30, 65],
    ['deep', 70, 100],
  ])('规模再大也不会越出 %s 档', (tier, min, max) => {
    for (const n of [0, 1, 40, 100000]) {
      const r = scoreFor(
        tier,
        n,
        n * 25,
        Array.from({ length: n ? 4 : 0 }, (_, i) => ({ code: String(i) })),
      );
      expect(r.score).toBeGreaterThanOrEqual(min);
      expect(r.score).toBeLessThanOrEqual(max);
      expect(r.score).toBe(
        Object.values(r.scoreBreakdown).reduce((a, b) => a + b, 0),
      );
    }
  });
});
