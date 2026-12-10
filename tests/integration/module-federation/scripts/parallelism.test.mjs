import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test as nodeTest } from 'node:test';
import {
  discoverFiles,
  groups,
  jobs,
  jobEnv,
  selectFiles,
  testPrefix,
  unitFiles,
  validateGroups,
} from './groups.mjs';
import { expectedTargets, verifyAll } from './results.mjs';
import { runCommand } from './run.mjs';

const test =
  globalThis.test ??
  (process.env.RSTEST ? (await import('@rstest/core')).test : nodeTest);

const files = Object.values(groups).flat();
const context = { revision: 'test-commit', runId: '123', attempt: '2' };
const needs = { 'mf-tests': { result: 'success' } };
const success = { status: 'pass', errors: [], retryCount: 0, retryErrors: [] };

function makeIdentities(pairs, unit = false) {
  return pairs.flatMap(([file, mode]) =>
    unit
      ? [[file, mode, ['unit'], 'case', 'rstest']]
      : [
          [
            file,
            mode,
            mode === 'common' ? [] : [`Weather Lab (${mode})`, 'suite'],
            'case 1',
            'rstest',
          ],
          [
            file,
            mode,
            mode === 'common' ? [] : [`Weather Lab (${mode})`, 'suite'],
            'case 2',
            'rstest',
          ],
        ],
  );
}

function fixture() {
  const bundles = {};
  for (const id of Object.keys(jobs)) {
    const selected = {
      mf: makeIdentities(expectedTargets(id, 'mf').pairs),
      ...(id === 'common'
        ? Object.fromEntries(
            Object.keys(unitFiles).map(name => [
              name,
              makeIdentities(expectedTargets(id, name).pairs, true),
            ]),
          )
        : {}),
    };
    bundles[id] = {
      status: {
        version: 1,
        ...context,
        job: id,
        result: 'success',
        startedAt: '2026-01-01T00:00:00Z',
        finishedAt: '2026-01-01T00:00:02Z',
        commands: Object.fromEntries(
          Object.keys(selected).map(name => [
            name,
            { code: 0, signal: null, cleanup: true },
          ]),
        ),
      },
      cleanup: Object.fromEntries(
        Object.keys(selected).map(name => [
          name,
          { ok: true, live: [], remaining: [] },
        ]),
      ),
      reports: Object.fromEntries(
        Object.entries(selected).map(([name, cases]) => [
          name,
          {
            version: 1,
            name,
            ...context,
            job: id,
            unhandledErrors: [],
            duration: { totalTime: 1000 },
            files: [...new Set(cases.map(item => item[0]))].map(file => ({
              file,
              ...success,
            })),
            tests: cases.map(identity => ({ identity, ...success })),
          },
        ]),
      ),
    };
  }
  return { bundles };
}

test('every real MF test file belongs to exactly one group', () => {
  validateGroups();
  assert.deepEqual([...discoverFiles()].sort(), [...files].sort());
});

test('default and mode-only entry points retain all files', () => {
  for (const env of [{}, { MF_LAB_MODE: 'dev' }, { MF_LAB_MODE: 'production' }])
    assert.deepEqual([...selectFiles(env)].sort(), [...files].sort());
});

test('five selections cover each intended file and mode once', () => {
  const { bundles } = fixture();
  const summary = verifyAll(bundles, context, needs);
  assert.equal(summary.rows.length, 5);
  assert.ok(summary.totalCases > 0);
  for (const id of Object.keys(jobs)) {
    assert.equal(
      selectFiles(jobEnv(id)).length,
      id === 'common'
        ? groups.common.length
        : groups[id.endsWith('A') ? 'A' : 'B'].length,
    );
  }
  assert.equal(
    selectFiles({ MF_LAB_SUITE: 'lab' }).length,
    groups.A.length + groups.B.length,
  );
});

for (const [name, change] of [
  [
    'unassigned nested file',
    assignment => [assignment, [...files, 'tests/nested/new.test.ts']],
  ],
  [
    'unknown file',
    assignment => {
      assignment.A.push('tests/unknown.test.ts');
      return [assignment, files];
    },
  ],
  [
    'duplicate across groups',
    assignment => {
      assignment.B.push(assignment.A[0]);
      return [assignment, files];
    },
  ],
  [
    'duplicate within group',
    assignment => {
      assignment.A.push(assignment.A[0]);
      return [assignment, files];
    },
  ],
  [
    'empty shard',
    assignment => {
      assignment.A = [];
      return [assignment, files];
    },
  ],
  [
    'unknown group',
    assignment => {
      assignment.C = [assignment.A[0]];
      return [assignment, files];
    },
  ],
]) {
  test(`rejects ${name} before collection`, () => {
    const [assignment, discovered] = change(structuredClone(groups));
    assert.throws(() => selectFiles({}, discovered, assignment));
  });
}

for (const env of [
  { MF_LAB_SUITE: '' },
  { MF_LAB_SUITE: 'all' },
  { MF_LAB_MODE: '' },
  { MF_LAB_MODE: 'development' },
  { MF_LAB_SHARD: 'A' },
  { MF_LAB_SUITE: 'lab', MF_LAB_SHARD: '' },
  { MF_LAB_SUITE: 'lab', MF_LAB_SHARD: 'C' },
  { MF_LAB_SUITE: 'common', MF_LAB_MODE: 'dev' },
  { MF_LAB_SUITE: 'common', MF_LAB_SHARD: 'B' },
]) {
  test(`rejects invalid selection ${JSON.stringify(env)}`, () => {
    assert.throws(() => selectFiles(env));
  });
}

test('rejects unknown job IDs', () =>
  assert.throws(() => jobEnv('lab-prod-A')));

for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
  test(`rejects matrix result ${result}`, () => {
    const { bundles } = fixture();
    assert.throws(() =>
      verifyAll(bundles, context, { 'mf-tests': { result } }),
    );
  });
}

const corruptions = [
  [
    'missing shard',
    bundles => {
      delete bundles['lab-dev-B'];
    },
  ],
  [
    'unknown shard',
    bundles => {
      bundles.other = bundles.common;
    },
  ],
  [
    'failed command',
    bundles => {
      bundles.common.status.commands.mf.code = 1;
    },
  ],
  [
    'cancelled command',
    bundles => {
      bundles.common.status.commands.mf.signal = 'SIGTERM';
    },
  ],
  [
    'skipped job',
    bundles => {
      bundles.common.status.result = 'skipped';
    },
  ],
  [
    'missing MF report',
    bundles => {
      delete bundles.common.reports.mf;
    },
  ],
  [
    'missing unit report',
    bundles => {
      delete bundles.common.reports.rootExposes;
    },
  ],
  [
    'unit run in another shard',
    bundles => {
      bundles['lab-dev-A'].reports.rootExposes =
        bundles.common.reports.rootExposes;
    },
  ],
  [
    'missing file result',
    bundles => {
      bundles.common.reports.mf.files.pop();
    },
  ],
  [
    'duplicate file result',
    bundles => {
      bundles.common.reports.mf.files.push(bundles.common.reports.mf.files[0]);
    },
  ],
  [
    'failed file hook with passed cases',
    bundles => {
      bundles.common.reports.mf.files[0].status = 'fail';
    },
  ],
  [
    'registered file with zero executed cases',
    bundles => {
      const targetFile = testPrefix + groups.common[0];
      bundles.common.reports.mf.tests = bundles.common.reports.mf.tests.filter(
        item => item.identity[0] !== targetFile,
      );
    },
  ],
  [
    'unhandled error',
    bundles => {
      bundles.common.reports.mf.unhandledErrors = ['late rejection'];
    },
  ],
  [
    'skipped case',
    bundles => {
      bundles.common.reports.mf.tests[0].status = 'skip';
    },
  ],
  [
    'todo case',
    bundles => {
      bundles.common.reports.mf.tests[0].status = 'todo';
    },
  ],
  [
    'failed case',
    bundles => {
      bundles.common.reports.mf.tests[0].status = 'fail';
    },
  ],
  [
    'pass after retry',
    bundles => {
      bundles.common.reports.mf.tests[0].retryCount = 1;
    },
  ],
  [
    'hidden retry error',
    bundles => {
      bundles.common.reports.mf.tests[0].retryErrors = ['first attempt'];
    },
  ],
  [
    'duplicated identity',
    bundles => {
      bundles.common.reports.mf.tests[1] = structuredClone(
        bundles.common.reports.mf.tests[0],
      );
    },
  ],
  [
    'wrong mode',
    bundles => {
      bundles['lab-dev-A'].reports.mf.tests[0].identity[1] = 'production';
    },
  ],
  [
    'missing Weather Lab suite root',
    bundles => {
      bundles['lab-dev-A'].reports.mf.tests[0].identity[2] = ['Wrong root'];
    },
  ],
  [
    'missing cleanup report',
    bundles => {
      delete bundles.common.cleanup.mf;
    },
  ],
  [
    'leaked process',
    bundles => {
      bundles.common.cleanup.mf.live = [{ pid: 42 }];
    },
  ],
  [
    'leaked workspace',
    bundles => {
      bundles.common.cleanup.mf.remaining = ['modern-mf-x'];
    },
  ],
  [
    'cleanup audit error',
    bundles => {
      bundles.common.cleanup.mf.auditError = 'ps failed';
    },
  ],
];
for (const field of ['revision', 'runId', 'attempt', 'job']) {
  corruptions.push(
    [
      `stale report ${field}`,
      bundles => {
        bundles.common.reports.mf[field] = 'stale';
      },
    ],
    [
      `stale status ${field}`,
      bundles => {
        bundles.common.status[field] = 'stale';
      },
    ],
  );
}
for (const [name, corrupt] of corruptions) {
  test(`summary rejects ${name}`, () => {
    const { bundles } = fixture();
    const actual = structuredClone(bundles);
    corrupt(actual);
    assert.throws(() => verifyAll(actual, context, needs));
  });
}

for (const [name, script, verify] of [
  [
    'preserves a failing process exit code and its log after cleanup',
    "console.error('expected failure'); process.exitCode = 7",
    (result, cleanup, log) => {
      assert.equal(result.code, 7);
      assert.equal(result.cleanup, true);
      assert.deepEqual(cleanup.live, []);
      assert.match(log, /expected failure/);
    },
  ],
  [
    'detects an orphan even when its parent exits between process samples',
    "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).unref()",
    (result, cleanup) => {
      assert.equal(result.code, 0);
      assert.equal(result.cleanup, false);
      assert.ok(cleanup.live.length > 0);
      assert.deepEqual(cleanup.afterCleanup, []);
    },
  ],
  [
    'forwards cancellation to the owned process group',
    "setTimeout(() => process.kill(process.ppid, 'SIGTERM'), 100); setInterval(() => {}, 1000)",
    (result, cleanup) => {
      assert.equal(result.signal, 'SIGTERM');
      assert.equal(result.cleanup, true);
      assert.deepEqual(cleanup.live, []);
    },
  ],
]) {
  test(`runner ${name}`, async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'mf-runner-test-'));
    try {
      const result = await runCommand(
        process.execPath,
        ['-e', script],
        process.env,
        directory,
        'probe',
      );
      verify(
        result,
        JSON.parse(
          readFileSync(path.join(directory, 'probe-cleanup.json'), 'utf8'),
        ),
        readFileSync(path.join(directory, 'probe.log'), 'utf8'),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
