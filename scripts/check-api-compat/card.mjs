export const marker = '<!-- modern-api-compat -->';
export function line(f) {
  const location = [
    f.pkg + f.subpath.slice(1),
    f.condition && '[' + f.condition + ']',
    f.symbol,
    f.member,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    '- `' +
    location.replaceAll('`', '′') +
    '` ' +
    f.message +
    (f.maybeDependencyInduced ? '（可能来自依赖变更）' : '')
  );
}
export function card({ breaking }) {
  if (!breaking.length) return '';
  return [
    marker,
    '**公开类型兼容性提醒**',
    '发现 ' + breaking.length + ' 项可能影响调用方的变更。',
    '',
    ...breaking.slice(0, 8).map(line),
    ...(breaking.length > 8
      ? [
          '',
          '其余 ' +
            (breaking.length - 8) +
            ' 项请查看 Type Check 的 Job Summary',
        ]
      : []),
  ].join('\n');
}
