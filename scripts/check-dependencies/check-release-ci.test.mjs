import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from '@rstest/core';
import {
  checkReleaseCi,
  resolveJobCheckName,
  workflowTriggersOn,
} from './check-release-ci.mjs';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

function makeFixture(config, workflows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-ci-contract-'));
  const ghDir = path.join(dir, '.github');
  const wfDir = path.join(ghDir, 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  if (config !== undefined) {
    fs.writeFileSync(
      path.join(ghDir, 'release-ci.json'),
      typeof config === 'string' ? config : JSON.stringify(config, null, 2),
    );
  }
  const allWorkflows = {
    'release.yml':
      'name: Release\non:\n  workflow_dispatch:\njobs:\n  publish:\n    runs-on: ubuntu-latest\n',
    'release-build.yml':
      'name: Release Build\non:\n  workflow_dispatch:\njobs:\n  build:\n    runs-on: ubuntu-latest\n',
    'release-prepare.yml':
      'name: Release Prepare\non:\n  workflow_dispatch:\njobs:\n  prepare:\n    runs-on: ubuntu-latest\n',
    ...workflows,
  };
  for (const [name, content] of Object.entries(allWorkflows)) {
    if (content === null) continue;
    fs.writeFileSync(path.join(wfDir, name), content);
  }
  return dir;
}

describe('check-release-ci', () => {
  test('current repository satisfies its own .github/release-ci.json contract', () => {
    const result = checkReleaseCi(REPO_ROOT);
    assert.equal(result.ok, true, result.errors.join('\n'));
    assert.ok(result.config.mainRequired.includes('integration-test-linux'));
    assert.ok(result.config.mainRequired.includes('type-check'));
    assert.ok(result.mainChecks.includes('ut-mac'));
    assert.ok(result.prChecks.includes('ut-linux'));
  });

  test('fails when a mainRequired job is renamed or dropped from push:main workflows', () => {
    const dir = makeFixture(
      { schemaVersion: 1, mainRequired: ['integration-test-linux'] },
      {
        'integration.yml': `
name: Integration
on:
  push:
    branches: [main]
jobs:
  integration-test-ubuntu:
    runs-on: ubuntu-latest
`,
      },
    );
    try {
      const result = checkReleaseCi(dir);
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some(e =>
          e.includes('mainRequired check "integration-test-linux"'),
        ),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails when a mainRequired workflow only triggers on pull_request and not push to main', () => {
    const dir = makeFixture(
      { schemaVersion: 1, mainRequired: ['lint-linux'] },
      {
        'lint.yml': `
name: Lint
on:
  pull_request:
    branches: [main]
jobs:
  lint-linux:
    runs-on: ubuntu-latest
`,
      },
    );
    try {
      const result = checkReleaseCi(dir);
      assert.equal(result.ok, false);
      assert.ok(
        result.errors.some(e => e.includes('mainRequired check "lint-linux"')),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('resolves dynamic event-based job names accurately for push vs pull_request', () => {
    const utWorkflow = `
name: Unit Test
on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
jobs:
  unit-test:
    name: \${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && 'ut-linux' || 'ut-mac' }}
    runs-on: ubuntu-latest
`;
    assert.deepEqual(
      resolveJobCheckName(
        'unit-test',
        {
          name: "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && 'ut-linux' || 'ut-mac' }}",
        },
        'push',
      ),
      ['ut-mac'],
    );
    assert.deepEqual(
      resolveJobCheckName(
        'unit-test',
        {
          name: "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && 'ut-linux' || 'ut-mac' }}",
        },
        'pull_request',
      ),
      ['ut-linux'],
    );

    const okDir = makeFixture(
      { schemaVersion: 1, mainRequired: ['ut-mac'] },
      { 'ut.yml': utWorkflow },
    );
    const badDir = makeFixture(
      { schemaVersion: 1, mainRequired: ['ut-linux'] },
      { 'ut.yml': utWorkflow },
    );
    try {
      assert.equal(checkReleaseCi(okDir).ok, true);
      assert.equal(checkReleaseCi(badDir).ok, false);
    } finally {
      fs.rmSync(okDir, { recursive: true, force: true });
      fs.rmSync(badDir, { recursive: true, force: true });
    }
  });

  test('validates schema, duplicates, and required release workflow presence', () => {
    const dupDir = makeFixture(
      { schemaVersion: 1, mainRequired: ['check', 'check'] },
      {
        'check.yml':
          'on:\n  push:\n    branches: [main]\njobs:\n  check:\n    runs-on: ubuntu-latest\n',
      },
    );
    const missingReleaseDir = makeFixture(
      { schemaVersion: 1, mainRequired: ['check'] },
      {
        'release.yml': null,
        'check.yml':
          'on:\n  push:\n    branches: [main]\njobs:\n  check:\n    runs-on: ubuntu-latest\n',
      },
    );
    try {
      assert.equal(checkReleaseCi(dupDir).ok, false);
      assert.ok(
        checkReleaseCi(dupDir).errors.some(e => e.includes('duplicate')),
      );
      assert.equal(checkReleaseCi(missingReleaseDir).ok, false);
      assert.ok(
        checkReleaseCi(missingReleaseDir).errors.some(e =>
          e.includes('release.yml'),
        ),
      );
    } finally {
      fs.rmSync(dupDir, { recursive: true, force: true });
      fs.rmSync(missingReleaseDir, { recursive: true, force: true });
    }
  });

  test('matches branch filters including branches-ignore and wildcards', () => {
    assert.equal(workflowTriggersOn('push', 'push', 'main'), true);
    assert.equal(
      workflowTriggersOn(['push', 'pull_request'], 'push', 'main'),
      true,
    );
    assert.equal(workflowTriggersOn({ push: null }, 'push', 'main'), true);
    assert.equal(
      workflowTriggersOn({ push: { branches: ['release/*'] } }, 'push', 'main'),
      false,
    );
    assert.equal(
      workflowTriggersOn(
        { push: { 'branches-ignore': ['main'] } },
        'push',
        'main',
      ),
      false,
    );
    assert.equal(
      workflowTriggersOn(
        { push: { branches: ['**', '!main'] } },
        'push',
        'main',
      ),
      false,
    );
  });
});
