// Fence repository-controlled values individually (paths can contain Markdown).
const code = value => {
  const text = String(value).replace(/[\r\n\t]/g, ' '),
    ticks = '`'.repeat(
      1 + Math.max(0, ...Array.from(text.matchAll(/`+/g), m => m[0].length)),
    );
  return text.includes('`')
    ? `${ticks} ${text} ${ticks}`
    : `${ticks}${text}${ticks}`;
};
const few = items =>
  items.slice(0, 3).map(code).join('、') +
  (items.length > 3 ? ` 等 ${items.length} 项` : '');
const titles = {
  'broken-script': '删掉的脚本还有地方在调用',
  'lock-drift': '这次更新还改动了其他依赖记录',
  'implicit-dependency': '包清单没改运行依赖，锁文件却换了版本',
  'retired-importer': '测试目录已退场，锁文件里还留着记录',
  干净退场: '清理了退场测试目录的记录',
  纯测试或独立示例: '只改了测试或独立示例',
  单叶包小修: '此包未被其他发布包依赖',
  文档文案或展示代码: '只改了文档文字或展示用代码',
  非执行说明文案: '只改了说明文字',
  机械锁去重: '只删了锁文件里重复的记录',
};
function alertFacts(a) {
  switch (a.code) {
    case 'broken-script':
      return [
        `${code(`${a.file}:${a.line}`)} 还在调用 ${code(a.pkg ?? a.dir)} 已删除的 ${code(a.key)}。`,
      ];
    case 'retired-importer':
      return [`${code(`pnpm-lock.yaml:${a.line}`)} 还列着 ${code(a.dir)}。`];
    case 'implicit-dependency':
      return [
        `${code(a.dir)} 的 ${code(a.name)}：${code(a.from ?? '无')} → ${code(a.to ?? '无')}（${code(`pnpm-lock.yaml:${a.line}`)}）。`,
      ];
    case 'lock-drift':
      return [
        ...(a.packages.length ? [`${few(a.packages)} 的锁定记录也变了。`] : []),
        ...(a.importers.length
          ? [`其他工作区的依赖记录也变了：${few(a.importers)}。`]
          : []),
      ];
    default:
      throw new Error(`未知警报 ${a.code}`);
  }
}
function facts(r) {
  if (r.alerts.length) return r.alerts.flatMap(alertFacts);
  const { rule } = r;
  if (rule.budget) {
    const { added, removed, deleted } = rule.budget;
    return [
      ...(rule.retired?.length ? [`退场目录：${few(rule.retired)}。`] : []),
      `删除 ${deleted} 个测试文件，断言行新增 ${added}、删除 ${removed}。`,
    ];
  }
  if (rule.source) {
    const { path, after, before, entries } = rule.source;
    const symbols = [...after, ...before];
    const symbol = symbols.find(item => !item.typeOnly) ?? symbols[0];
    const location = symbol
      ? `${code(`${path}:${symbol.line}`)} 改了 ${code(symbol.name)}`
      : code(path);
    const entry = entries.length
      ? `包入口 ${few(entries)} 直接指向这个文件`
      : '包清单没有直接列出这个源码路径';
    const tests = rule.testAssertions
      ? `，配套测试新增 ${rule.testAssertions} 行断言`
      : '';
    return [`${location}。${entry}${tests}。`];
  }
  if (rule.blocks) return [`保留一份，删除重复项：${few(rule.blocks)}。`];
  return [
    `${r.files.length} 个文件，新增 ${r.added} 行、删除 ${r.removed} 行。`,
    ...(r.files[0] ? [`其中一处：${code(r.files[0].path)}。`] : []),
  ];
}
export function render(r) {
  const icon = { 'low-effort': '🟢', standard: '🟡', deep: '🔴' }[r.tier],
    key = r.alerts[0]?.code ?? r.rule.kind;
  return [
    '<!-- modern-pr-triage -->',
    `**${icon} ${r.label} · ${r.score}/100｜${titles[key] ?? key}**`,
    ...facts(r)
      .slice(0, 2)
      .map(v => `- ${v}`),
  ].join('\n');
}
