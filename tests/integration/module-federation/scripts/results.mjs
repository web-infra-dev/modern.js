import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  groups,
  jobs,
  jobEnv,
  selectFiles,
  testPrefix,
  unitFiles,
  validateGroups,
} from './groups.mjs';

const readJSON = file => JSON.parse(readFileSync(file, 'utf8'));
const key = identity => JSON.stringify(identity);
const expectedNames = id =>
  id === 'common' || id === 'serial'
    ? ['mf', ...Object.keys(unitFiles)]
    : ['mf'];

function exact(actual, expected, label) {
  assert.equal(new Set(actual).size, actual.length, `Duplicate ${label}`);
  const missing = expected.filter(item => !actual.includes(item));
  const extra = actual.filter(item => !expected.includes(item));
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] }, label);
}

function passed(result, label) {
  assert.equal(result.status, 'pass', `${label}: not passed`);
  assert.deepEqual(result.errors, [], `${label}: errors`);
  assert.equal(result.retryCount, 0, `${label}: retried`);
  assert.deepEqual(result.retryErrors, [], `${label}: retry errors`);
}

export function expectedTargets(id, name = 'mf') {
  if (name !== 'mf') {
    assert.ok(Object.hasOwn(unitFiles, name), `Unknown unit suite: ${name}`);
    return {
      files: [unitFiles[name]],
      pairs: [[unitFiles[name], 'common']],
    };
  }
  if (id === 'serial') {
    const labFiles = [...groups.A, ...groups.B].map(file => testPrefix + file);
    const commonFiles = groups.common.map(file => testPrefix + file);
    return {
      files: [...labFiles, ...commonFiles],
      pairs: [
        ...labFiles.map(file => [file, 'dev']),
        ...labFiles.map(file => [file, 'production']),
        ...commonFiles.map(file => [file, 'common']),
      ],
    };
  }
  const files = selectFiles(jobEnv(id)).map(file => testPrefix + file);
  const mode = jobs[id].mode ?? 'common';
  return {
    files,
    pairs: files.map(file => [file, mode]),
  };
}

function validateIdentity(identity, expectedFileSet, name) {
  assert.ok(
    Array.isArray(identity) &&
      identity.length === 5 &&
      typeof identity[0] === 'string' &&
      ['dev', 'production', 'common'].includes(identity[1]) &&
      Array.isArray(identity[2]) &&
      identity[2].every(parent => typeof parent === 'string') &&
      typeof identity[3] === 'string' &&
      identity[3].length > 0 &&
      typeof identity[4] === 'string',
    `Invalid identity: ${key(identity)}`,
  );
  const [file, mode, parents] = identity;
  assert.ok(expectedFileSet.has(file), `Unexpected file in ${name}: ${file}`);
  if (name === 'mf') {
    const isCommon = groups.common.some(item => testPrefix + item === file);
    if (isCommon) {
      assert.equal(mode, 'common', `${file}: expected common mode`);
    } else {
      assert.ok(
        ['dev', 'production'].includes(mode),
        `${file}: expected lab mode`,
      );
      assert.equal(
        parents[0],
        `Weather Lab (${mode})`,
        `${file}: missing Weather Lab (${mode}) suite root`,
      );
    }
  } else {
    assert.equal(file, unitFiles[name]);
    assert.equal(mode, 'common');
  }
}

export function validateReport(report, id, context, name) {
  const { files, pairs } = expectedTargets(id, name);
  const expectedFileSet = new Set(files);
  assert.equal(report.version, 1);
  assert.equal(report.name, name);
  for (const field of ['revision', 'runId', 'attempt', 'job'])
    assert.equal(report[field], context[field], `${name}: ${field}`);
  assert.deepEqual(report.unhandledErrors, [], `${name}: unhandled errors`);
  exact(
    report.files.map(file => file.file),
    files,
    `${id}/${name} files`,
  );
  for (const file of report.files) passed(file, file.file);
  assert.ok(
    Array.isArray(report.tests) && report.tests.length > 0,
    `Empty test report: ${id}/${name}`,
  );
  const keys = report.tests.map(test => key(test.identity));
  assert.equal(
    new Set(keys).size,
    keys.length,
    `Duplicate test identities in ${id}/${name}`,
  );
  const observedPairs = new Set();
  for (const test of report.tests) {
    validateIdentity(test.identity, expectedFileSet, name);
    passed(test, key(test.identity));
    observedPairs.add(`${test.identity[0]}::${test.identity[1]}`);
  }
  exact(
    [...observedPairs],
    pairs.map(([file, mode]) => `${file}::${mode}`),
    `${id}/${name} file+mode coverage`,
  );
  assert.ok(Number.isFinite(report.duration.totalTime), `${name}: duration`);
}

export function validateBundle(bundle, id, context) {
  const status = bundle.status;
  assert.equal(status.version, 1);
  assert.equal(status.result, 'success', `${id}: job did not succeed`);
  for (const field of ['revision', 'runId', 'attempt'])
    assert.equal(status[field], context[field], `${id}: ${field}`);
  assert.equal(status.job, id);
  const names = expectedNames(id);
  exact(Object.keys(status.commands), names, `${id}: commands`);
  exact(Object.keys(bundle.reports), names, `${id}: reports`);
  exact(Object.keys(bundle.cleanup), names, `${id}: cleanup reports`);
  for (const name of names) {
    const command = status.commands[name];
    assert.equal(command.code, 0, `${id}/${name}: process failed`);
    assert.equal(command.signal, null, `${id}/${name}: process signaled`);
    assert.equal(command.error, undefined, `${id}/${name}: process error`);
    assert.equal(command.cleanup, true, `${id}/${name}: cleanup failed`);
    const cleanup = bundle.cleanup[name];
    assert.equal(cleanup.ok, true, `${id}/${name}: cleanup report failed`);
    assert.equal(cleanup.auditError, undefined, `${id}/${name}: audit failed`);
    assert.deepEqual(cleanup.live, [], `${id}/${name}: live processes`);
    assert.deepEqual(
      cleanup.remaining,
      [],
      `${id}/${name}: remaining workspaces`,
    );
    validateReport(bundle.reports[name], id, { ...context, job: id }, name);
  }
}

export function verifyAll(bundles, context, needs) {
  validateGroups();
  exact(Object.keys(needs), ['mf-tests'], 'required jobs');
  assert.equal(
    needs['mf-tests'].result,
    'success',
    'A shard failed, cancelled or skipped',
  );
  exact(Object.keys(bundles), Object.keys(jobs), 'job artifacts');
  const identities = [];
  const counts = { dev: 0, production: 0, common: 0 };
  for (const id of Object.keys(jobs)) {
    validateBundle(bundles[id], id, context);
    for (const test of bundles[id].reports.mf.tests) {
      identities.push(key(test.identity));
      counts[test.identity[1]]++;
    }
  }
  assert.equal(
    new Set(identities).size,
    identities.length,
    'Duplicate identities across shards',
  );
  for (const mode of ['dev', 'production', 'common']) {
    assert.ok(counts[mode] > 0, `No ${mode} cases executed`);
  }
  const rows = Object.entries(bundles).map(([job, bundle]) => ({
    job,
    cases: bundle.reports.mf.tests.length,
    mfSeconds: bundle.reports.mf.duration.totalTime / 1000,
    commandSeconds:
      (Date.parse(bundle.status.finishedAt) -
        Date.parse(bundle.status.startedAt)) /
      1000,
  }));
  return { counts, totalCases: identities.length, rows };
}

export function readBundle(directory, id) {
  const names = expectedNames(id);
  return {
    status: readJSON(path.join(directory, 'status.json')),
    reports: Object.fromEntries(
      names.map(name => [name, readJSON(path.join(directory, `${name}.json`))]),
    ),
    cleanup: Object.fromEntries(
      names.map(name => [
        name,
        readJSON(path.join(directory, `${name}-cleanup.json`)),
      ]),
    ),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length || command !== 'check')
    throw new Error('Usage: results.mjs check <artifacts>');
  const context = {
    revision: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
  };
  for (const [field, value] of Object.entries(context))
    assert.ok(value, `Missing ${field}`);
  const bundles = Object.fromEntries(
    Object.keys(jobs).map(id => [
      id,
      readBundle(
        path.join(directory, `mf-${id}-${context.runId}-${context.attempt}`),
        id,
      ),
    ]),
  );
  const { counts, totalCases, rows } = verifyAll(
    bundles,
    context,
    JSON.parse(process.env.MF_JOB_NEEDS ?? '{}'),
  );
  console.log(JSON.stringify({ counts, rows }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `All ${totalCases} MF cases across registered files and both unit suites passed with 0 failures, 0 skips and 0 leaked processes.\n\n| Job | MF cases | MF seconds | Commands seconds |\n| --- | ---: | ---: | ---: |\n${rows.map(row => `| ${row.job} | ${row.cases} | ${row.mfSeconds.toFixed(1)} | ${row.commandSeconds.toFixed(1)} |`).join('\n')}\n\nCommand times exclude runner setup, installation, builds and artifact uploads. Use workflow job timestamps for total runner minutes.\n`,
    );
  }
}
