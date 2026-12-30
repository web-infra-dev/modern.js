#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { wrapMutation } from './core/mutation-runtime.mjs';
import { analyze } from './unit/mutants.mjs';
import { createRunner } from './unit/rstest.mjs';

const usage =
  'node scripts/behavior-verifier/verify-unit.mjs --source <file> --test <file> [--testNamePattern <regex>]';

async function verify(dir, { source, test, testNamePattern }) {
  assert.ok(source && test, usage);
  const file = realpathSync(source);
  const testFile = realpathSync(test);
  assert.ok(statSync(file).isFile() && statSync(testFile).isFile(), usage);
  assert.notEqual(file, testFile, 'Source and test must be different files');
  const code = readFileSync(file, 'utf8');
  const { instrumented, candidates } = analyze(code, file);
  const run = createRunner(dir, file, testFile, testNamePattern);
  const baseline = await run(instrumented);
  assert.ok(!baseline.failed, 'Baseline failed\n' + baseline.output);
  const entered = new Set(
    baseline.records.filter(record => record !== 'loaded'),
  );
  const summary = { total: 0, killed: 0, survived: 0, notExecuted: 0 };
  const survivedMutants = [];
  const notExecutedMutants = [];
  for (const mutant of candidates) {
    if (!entered.has(String(mutant.owner))) continue;
    const result = await run(wrapMutation(code, mutant));
    assert.ok(
      result.passed + result.failedTests === baseline.passed &&
        result.failed === result.failedTests,
      'Invalid mutant test run\n' + result.output,
    );
    const hitCount = result.records.filter(id => id === 'hit').length;
    const { line, column, operator, before, after } = mutant;
    const evidence = { line, column, operator, before, after, hitCount };
    summary.total++;
    if (!hitCount) {
      summary.notExecuted++;
      notExecutedMutants.push(evidence);
    } else if (result.failedTests) summary.killed++;
    else {
      summary.survived++;
      survivedMutants.push(evidence);
    }
  }
  return {
    ok: true,
    source,
    testFile: test,
    testNamePattern,
    functionsEntered: entered.size,
    summary,
    survivedMutants,
    notExecutedMutants,
    failure: null,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      source: { type: 'string' },
      test: { type: 'string' },
      testNamePattern: { type: 'string', short: 't' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(usage);
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'verify-unit-')));
  try {
    const report = await verify(dir, values);
    console.log(
      JSON.stringify({ ...report, durationMs: Math.round(performance.now()) }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => {
  console.log(
    JSON.stringify({ ok: false, failure: { message: error.message } }),
  );
  process.exitCode = 1;
});
