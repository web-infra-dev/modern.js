import assert from 'node:assert/strict';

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

export function matchingBehaviors(behaviors, pattern = '') {
  const selected = [];
  for (const [title, entry] of behaviors) {
    if (entry.id === pattern) return [{ title, ...entry }];
    if (entry.id.includes(pattern) || title.includes(pattern))
      selected.push({ title, ...entry });
  }
  return selected;
}

export function selectBehaviors(behaviors, bindings, pattern = '') {
  const selected = matchingBehaviors(behaviors, pattern);
  assert.ok(selected.length, 'No matching behavior');
  for (const { title } of selected)
    assert.ok(Object.hasOwn(bindings, title), `Missing binding: ${title}`);
  return selected;
}
