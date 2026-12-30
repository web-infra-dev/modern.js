// Each round gets a fresh process so config, worker pools and module state cannot leak.
import { loadConfig } from '@rstest/core';
import { createRstest } from '@rstest/core/api';
import { relative } from 'node:path';

const cwd = process.cwd();
const config = await loadConfig({ cwd });
const workers = Number(process.argv[2]);
const order = [];
const fileName = file => relative(cwd, file.testPath);
config.content.reporters = [
  'default',
  {
    onTestFileStart(file) {
      order.push(fileName(file));
    },
  },
];
const runner = await createRstest({ cwd, config });
const files = await runner.listTests({ filesOnly: true });
const run = await runner.run({
  retry: 0,
  ...(workers && { pool: { maxWorkers: workers } }),
});
const expected = new Set(files.map(fileName));
const problems = [];
const failures = [];
for (const file of run.results) {
  if (!expected.delete(fileName(file)))
    problems.push(`Unexpected file: ${fileName(file)}`);
  if (file.status !== 'pass' || file.errors?.length) {
    problems.push(
      `${fileName(file)}: ${file.errors?.[0]?.message || file.status}`,
    );
  }
}
for (const file of expected) problems.push(`Missing file: ${file}`);
for (const error of run.unhandledErrors) problems.push(error.message);
const cases = run.testResults.map(test => {
  const name = [fileName(test), ...(test.parentNames ?? []), test.name].join(
    ' > ',
  );
  if (test.status !== 'pass' || test.retryCount || test.retryErrors?.length) {
    failures.push({
      name,
      status: test.status,
      retries: test.retryCount ?? 0,
      error: test.errors?.[0]?.message ?? test.retryErrors?.[0]?.message,
    });
  }
  return name;
});
const { tests } = run.summary;
if (
  !files.length ||
  !cases.length ||
  tests.total !== cases.length ||
  tests.passed !== tests.total ||
  run.status !== 'pass'
) {
  problems.push(
    `Run status ${run.status}: ${tests.passed}/${tests.total} passed`,
  );
}
process.send({
  workers: workers || runner.context.config.pool.maxWorkers,
  tests,
  failures,
  problems,
  cases: cases.sort(),
  order,
  files: run.results
    .map(file => ({ file: fileName(file), ms: file.duration }))
    .sort((a, b) => b.ms - a.ms),
});
