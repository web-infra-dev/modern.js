import assert from 'node:assert/strict';

export function loadBehaviors(markdown) {
  const cells = line =>
    line
      .trim()
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map(cell => cell.trim().replaceAll('\\|', '|'));
  const lines = markdown.split(/\r?\n/);
  const header = lines.findIndex(
    line =>
      cells(line).join('|') ===
      '要验证的行为|必须做到的（该干什么）|绝不能出现的（不能干什么）|适用形态',
  );
  assert.ok(header >= 0, 'Missing four-column behavior table in behaviors.md');
  const separator = cells(lines[header + 1] ?? '');
  assert.ok(
    separator.length === 4 && separator.every(cell => /^:?-{3,}:?$/.test(cell)),
    'Invalid behavior table separator',
  );
  const behaviors = new Map();
  for (const line of lines.slice(header + 2)) {
    if (!line.trim().startsWith('|')) break;
    const columns = cells(line);
    assert.ok(
      columns.length === 4 && columns.every(Boolean),
      `Invalid behavior row: ${line}`,
    );
    const [title, must, mustNot, form] = columns;
    assert.ok(!behaviors.has(title), `Duplicate behavior: ${title}`);
    behaviors.set(title, { must, mustNot, form });
  }
  return behaviors;
}

export function selectBehaviors(behaviors, bindings, pattern = '') {
  for (const title of Object.keys(bindings))
    assert.ok(
      behaviors.has(title),
      `Behavior missing from behaviors.md: ${title}`,
    );
  const selected = [...behaviors.keys()].filter(title =>
    title.includes(pattern),
  );
  assert.ok(selected.length, 'No matching behavior');
  for (const title of selected)
    assert.ok(Object.hasOwn(bindings, title), `Missing binding: ${title}`);
  return selected.map(title => ({ title, ...behaviors.get(title) }));
}
