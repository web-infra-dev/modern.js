function compareLiterals(before, after, report, member) {
  if (!before || !after) return;
  const missing = before.filter(value => !after.includes(value));
  if (missing.length) {
    report(
      'union-narrowed',
      '移除了可选字面量 ' + missing.map(v => JSON.stringify(v)).join('、'),
      member,
    );
  }
}

function compareSymbol(before, after, report) {
  if (before.kind !== 'type' && after.kind === 'type') {
    report('export-degraded-to-type', '运行时导出变为仅类型导出');
  }
  compareLiterals(before.literals, after.literals, report);
  if (
    before.callable &&
    after.callable &&
    (before.min < after.min ||
      before.optional?.some(
        (optional, i) => optional && after.optional?.[i] === false,
      ))
  )
    report('required-params-increased', '调用时需要提供更多必填参数');

  for (const group of ['properties', 'instance', 'static']) {
    if (!before[group] || !after[group]) continue;
    for (const [key, old] of Object.entries(before[group])) {
      const member = group === 'static' ? 'static ' + key : key;
      if (!Object.hasOwn(after[group], key)) {
        if (!after.indexed)
          report(
            group === 'properties' ? 'property-removed' : 'member-removed',
            '移除了公开成员',
            member,
          );
        continue;
      }
      const next = after[group][key];
      if (old.optional && !next.optional)
        report('property-became-required', '可选属性变为必填', member);
      if (!old.readonly && next.readonly)
        report('property-became-readonly', '可写属性变为只读', member);
      compareLiterals(old.literals, next.literals, report, member);
    }
  }
  if (after.members) {
    for (const key of before.members ?? []) {
      if (!after.members.includes(key))
        report('member-removed', '移除了公开成员', key);
    }
  }
}

export function diff(base, head, { lockChanged = false, packages } = {}) {
  if (base.version !== 1 || head.version !== 1)
    throw new Error('Unsupported snapshot version');
  const breaking = [];
  for (const [pkg, paths] of Object.entries(base.packages)) {
    if (packages && !packages.includes(pkg)) continue;
    for (const [subpath, variants] of Object.entries(paths)) {
      function add(
        rule,
        message,
        { condition, symbol = '', member, origin = 'local' } = {},
      ) {
        breaking.push({
          pkg,
          subpath,
          symbol,
          ...(member === undefined ? {} : { member }),
          ...(condition ? { condition } : {}),
          rule,
          message,
          origin,
          maybeDependencyInduced: lockChanged && origin === 'external',
        });
      }
      const current = head.packages[pkg]?.[subpath];
      if (!current) {
        add('subpath-removed', '移除了公开导出路径');
        continue;
      }
      // A new condition can override the previous default. A removed condition
      // can still be served by the new default.
      for (const condition of new Set([
        ...Object.keys(variants),
        ...Object.keys(current),
      ])) {
        const old = variants[condition] ?? variants[''];
        const next = current[condition] ?? current[''];
        if (!old) continue;
        if (
          condition &&
          old.target === variants['']?.target &&
          next?.target === current['']?.target
        )
          continue;
        if (
          !next ||
          (head.mode === 'dist' && old.available && !next.available)
        ) {
          add('types-entry-removed', '移除了类型声明入口', { condition });
          continue;
        }
        if (!old.symbols || !next.symbols) continue;
        for (const [symbol, before] of Object.entries(old.symbols)) {
          if (before.unknown) continue;
          const report = (rule, message, member) =>
            add(rule, message, {
              symbol,
              condition,
              member,
              origin: before.origin,
            });
          if (!Object.hasOwn(next.symbols, symbol)) {
            if (!next.incomplete) report('export-removed', '移除了公开导出');
            continue;
          }
          const after = next.symbols[symbol];
          if (!after.unknown) compareSymbol(before, after, report);
        }
      }
    }
  }
  return { breaking };
}
