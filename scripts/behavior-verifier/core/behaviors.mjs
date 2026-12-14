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

function stepFence(line, fence) {
  if (fence) {
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
    return {
      inFence: true,
      fence: close?.startsWith(fence) ? undefined : fence,
    };
  }
  const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (open && (open[1][0] === '~' || !open[2].includes('`')))
    return { inFence: false, opened: true, fence: open[1] };
  return { inFence: false, opened: false, fence: undefined };
}

export function looksLikeBehaviorDoc(markdown) {
  let fence;
  for (const line of markdown.split(/\r?\n/)) {
    const state = stepFence(line, fence);
    fence = state.fence;
    if (state.inFence || state.opened) continue;
    if (
      /^ {0,3}(?:- 适用形态：|## (?:必须做到的|绝不能出现的)[ \t]*$)/.test(line)
    )
      return true;
  }
  return false;
}

export function loadBehaviorDoc(markdown) {
  const lines = markdown.split(/\r?\n/);
  const titleLine = lines.findIndex(line => line.trim());
  const title = /^ {0,3}#[ \t]+(.+)$/.exec(lines[titleLine] ?? '')?.[1].trim();
  assert.ok(title, 'Expected a non-empty # title');
  const formLine = lines.findIndex((line, i) => i > titleLine && line.trim());
  const form = /^ {0,3}- 适用形态：(.*)$/
    .exec(lines[formLine] ?? '')?.[1]
    .trim();
  assert.ok(form, 'Expected a non-empty 适用形态');

  const sections = new Map();
  let body;
  let fence;
  for (const line of lines.slice(formLine + 1)) {
    const trimmed = line.trim();
    const state = stepFence(line, fence);
    fence = state.fence;
    if (state.inFence) {
      body.push(line);
      continue;
    }
    if (state.opened) {
      assert.ok(body, `Unexpected text before sections: ${line}`);
      body.push(line);
    } else if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
      const heading = trimmed;
      assert.ok(
        ['## 必须做到的', '## 绝不能出现的'].includes(heading),
        `Unknown behavior section: ${heading}`,
      );
      assert.ok(
        !sections.has(heading),
        `Duplicate behavior section: ${heading}`,
      );
      body = [];
      sections.set(heading, body);
    } else {
      assert.ok(!/^ {0,3}- 适用形态：/.test(line), 'Duplicate 适用形态');
      assert.ok(body || !trimmed, `Unexpected text before sections: ${line}`);
      body?.push(line);
    }
  }
  function content(heading) {
    const lines = sections.get(heading) ?? [];
    const first = lines.findIndex(line => line.trim());
    assert.ok(first >= 0, `Missing or empty behavior section: ${heading}`);
    return lines
      .slice(first, lines.findLastIndex(line => line.trim()) + 1)
      .join('\n');
  }
  return {
    title,
    form,
    must: content('## 必须做到的'),
    mustNot: content('## 绝不能出现的'),
  };
}

export function matchingBehaviors(behaviors, bindings, pattern = '') {
  for (const title of Object.keys(bindings))
    assert.ok(
      behaviors.has(title),
      `Behavior missing from behaviors.md: ${title}`,
    );
  const selected = [];
  for (const [title, entry] of behaviors) {
    if (!title.includes(pattern) && !entry.id?.includes(pattern)) continue;
    selected.push({ title, ...entry });
  }
  return selected;
}

export function selectBehaviors(behaviors, bindings, pattern = '') {
  const selected = matchingBehaviors(behaviors, bindings, pattern);
  assert.ok(selected.length, 'No matching behavior');
  for (const { title } of selected)
    assert.ok(Object.hasOwn(bindings, title), `Missing binding: ${title}`);
  return selected;
}
