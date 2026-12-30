import { isDeepStrictEqual } from 'node:util';

const caseNames = result => result.cases.map(item => item.name).sort();

// A failed assertion is evidence for the reviewer, not an automatic verdict
// about which clause of the behavior was violated.
export async function compareExample(run) {
  const baseline = await run(false);
  if (baseline.failed || baseline.problem)
    return { status: 'BASELINE_FAILED', baseline };

  const counterexample = await run(true);
  const evidence = { baseline, counterexample };
  if (counterexample.problem) return { status: 'INVALID', ...evidence };
  if (!isDeepStrictEqual(caseNames(baseline), caseNames(counterexample))) {
    return {
      status: 'INVALID',
      problem: 'Different cases ran in the two copies',
      ...evidence,
    };
  }
  if (!counterexample.failed) return { status: 'SURVIVED', ...evidence };
  const failures = counterexample.cases.filter(item => item.status === 'fail');
  if (
    failures.length !== counterexample.failed ||
    failures.some(
      item =>
        !item.errors.length ||
        item.errors.some(error => error.name !== 'AssertionError'),
    )
  ) {
    return {
      status: 'INVALID',
      problem: 'Failure was not isolated to case assertions',
      ...evidence,
    };
  }
  return { status: 'TEST_FAILED', ...evidence };
}
