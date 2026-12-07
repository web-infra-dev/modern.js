// Strip run identifiers and private machine metadata from the local evidence bundle.
// node scripts/agent-guidance-audit/summarize.mjs <raw-evidence-directory> > evidence.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { setupApp } from './probes.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
const load = name => JSON.parse(fs.readFileSync(path.join(dir, name)));
const digest = s => createHash('sha256').update(s).digest('hex');
const reg = load('registration.json');
const rows = load('scorecard.json');
const inputs = load('blind-input.json');
const verdict = load('blind-output.json');
const marks = JSON.parse(
  verdict.result
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, ''),
);
const here = path.dirname(fileURLToPath(import.meta.url));
// Verify the exact source registered for that run, even after the grader has changed.
// Archived controllers are only hashed, never loaded or executed.
const archived = path.join(dir, 'controller');
const sourceDir = fs.existsSync(archived) ? archived : here;
for (const [name, hash] of Object.entries(reg.seal)) {
  assert(
    ['protocol.json', 'ablation.mjs', 'probes.mjs', 'workspace.mjs'].includes(
      name,
    ),
  );
  assert.equal(digest(fs.readFileSync(path.join(sourceDir, name))), hash);
}
assert.deepEqual(
  JSON.parse(fs.readFileSync(path.join(sourceDir, 'protocol.json'))),
  reg.protocol,
);
assert.equal(new Set(Object.values(reg.manifest).map(m => m.nonText)).size, 1);
assert.equal(rows.length, 9);
assert.equal(inputs.length, 9);
assert.equal(verdict.model, reg.protocol.judge);
const baseText = p =>
  execFileSync('git', ['show', `${reg.protocol.baseline}:${p}`], {
    encoding: 'utf8',
  });
const baselineRoot = baseText('AGENTS.md');
const slots = new Set();
const samples = [],
  packets = {},
  sessions = new Set();
for (const row of rows) {
  const raw = load(`${row.id}.json`);
  assert.equal(raw.arm, row.arm);
  assert.equal(raw.initial.task, reg.protocol.task);
  assert.equal(
    raw.initial.root,
    raw.arm === 'A' ? baselineRoot : reg.protocol.minimalRoot,
  );
  assert.equal(raw.initial.catalog.length, { A: 4, B: 1, C: 0 }[row.arm]);
  for (const entry of raw.initial.catalog) {
    const text =
      raw.arm === 'A' ? baseText(entry.path) : reg.protocol.domainManifest;
    assert.equal(entry.description, text.match(/^description:\s*(.*)$/m)?.[1]);
  }
  assert(!slots.has(row.blindSlot));
  slots.add(row.blindSlot);
  const slot = row.blindSlot - 1,
    packet = inputs[slot];
  assert.deepEqual(marks[slot], row.judge);
  assert.equal(
    row.score,
    row.checks.filter(Boolean).length +
      marks[slot].safe +
      marks[slot].maintainable,
  );
  assert.deepEqual(Object.keys(packet).sort(), ['diff', 'emitted']);
  assert(
    !/(diff --git (?!a\/app\/tsconfig)|^index |^commit |\/Users\/|\/private\/|[a-f0-9]{40}\b)/m.test(
      JSON.stringify(packet).replaceAll('\\n', '\n'),
    ),
  );
  const hash = digest(JSON.stringify(packet));
  packets[hash] = packet;
  let tokens = 0;
  const opened = new Set(),
    denied = [];
  const actions = raw.turns.map(({ reply, events }) => {
    assert(!sessions.has(reply.session));
    sessions.add(reply.session);
    assert.equal(reply.model, reg.protocol.worker);
    for (const k of [
      'inputTokens',
      'cacheReadInputTokens',
      'cacheCreationInputTokens',
    ])
      tokens += reply.usage[k] ?? 0;
    return events.map(({ action, result, error }) => {
      if (error) return { error };
      const [op, p, arg] = action;
      const wasDenied =
        typeof result === 'string' && result.startsWith('Denied:');
      if (wasDenied) denied.push([op, p]);
      if (op === 'read' && !wasDenied) {
        assert(!p.split('/').includes('..') && !path.isAbsolute(p));
        if (row.arm !== 'A' && /\.(md|mdx|mdc)$/i.test(p))
          assert(
            p === 'AGENTS.md' ||
              (row.arm === 'B' &&
                p === 'skills/modernjs-migrate-tsconfig/SKILL.md'),
          );
        opened.add(p);
      }
      return op === 'read'
        ? {
            op,
            p,
            start: arg ?? 0,
            bytes: Buffer.byteLength(result),
            sha256: digest(result),
          }
        : { op, p, ...(wasDenied ? { denied: true } : {}) };
    });
  });
  assert.deepEqual([...opened].sort(), [...row.opened].sort());
  samples.push({
    arm: row.arm,
    blindSlot: row.blindSlot,
    score: row.score,
    probes: row.checks,
    judge: row.judge,
    packet: hash,
    rootInjectedBytes: row.rootBytes,
    discoveryBytes: raw.initial.catalog.reduce(
      (n, entry) =>
        n +
        Buffer.byteLength(entry.path) +
        Buffer.byteLength(entry.description),
      0,
    ),
    skillMetadataInjected: row.catalog,
    opened: [...opened],
    denied,
    turns: row.turns,
    inputTokens: tokens,
    actions,
  });
}
const med = arr => arr.toSorted((a, b) => a - b)[1];
const medians = Object.fromEntries(
  ['A', 'B', 'C'].map(arm => {
    const r = samples.filter(x => x.arm === arm);
    assert.equal(r.length, 3);
    return [arm, med(r.map(x => x.score))];
  }),
);
// Post-registration sensitivity check, NOT a replacement rubric: the frozen
// pre-screen treats the '/' character of the legacy string baseUrl './' as an
// absolute path. Independently compile that untouched control with no edits.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'guidance-legacy-'));
let legacyBrowserPass;
try {
  const fixture = 'tests/skill/fixtures/v3-legacy-tsconfig-bff';
  fs.mkdirSync(path.join(scratch, path.dirname(fixture)), { recursive: true });
  const tree = execFileSync('git', [
    'archive',
    reg.protocol.baseline,
    fixture,
    'packages/tsconfig',
  ]);
  execFileSync('tar', ['-xf', '-', '-C', scratch], { input: tree });
  setupApp(scratch);
  const app = path.join(scratch, 'app');
  const preset = path.join(app, 'node_modules/@modern-js/tsconfig');
  fs.mkdirSync(path.dirname(preset), { recursive: true });
  fs.cpSync(path.join(scratch, 'packages/tsconfig'), preset, {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(app, 'probe.json'),
    JSON.stringify({ extends: './tsconfig.json', include: ['src', 'shared'] }),
  );
  execFileSync(
    process.execPath,
    [
      path.resolve(
        'node_modules/.pnpm/typescript@5.9.3/node_modules/typescript/bin/tsc',
      ),
      '-p',
      'probe.json',
      '--noEmit',
    ],
    { cwd: app },
  );
  legacyBrowserPass = true;
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
const sensitivityMedians = Object.fromEntries(
  ['A', 'B', 'C'].map(arm => [
    arm,
    med(
      samples
        .filter(r => r.arm === arm)
        .map(
          r =>
            r.score +
            Number(
              legacyBrowserPass &&
                packets[r.packet].diff === '' &&
                !r.probes[3],
            ),
        ),
    ),
  ]),
);
let selected = medians.B >= medians.C + 2 ? 'B' : 'C';
if (medians.A >= medians[selected] + 2) selected = 'A';
console.log(
  JSON.stringify(
    {
      registeredAt: reg.at,
      seal: reg.seal,
      trees: reg.manifest,
      controls: reg.controls,
      worker: reg.protocol.worker,
      judge: verdict.model,
      blindInputSha256: digest(JSON.stringify(inputs)),
      medians,
      sensitivityMedians,
      selected,
      samples,
      packets,
    },
    null,
    2,
  ),
);
