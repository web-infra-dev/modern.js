import { writeFileSync } from 'node:fs';

export default class BehaviorResultReporter {
  onTestRunEnd({ summary, testResults, results, unhandledErrors }) {
    const file = process.env.BEHAVIOR_RSTEST_RESULT;
    if (!file) return;
    const { passed, failed, total } = summary.tests;
    const serialize = error => ({
      name: error.name,
      message: error.message?.slice(0, 2000),
      stack: error.stack?.slice(0, 3000),
    });
    const evidence =
      process.env.BEHAVIOR_COUNTEREXAMPLE === '1'
        ? {
            cases: testResults
              .filter(test => ['pass', 'fail'].includes(test.status))
              .map(test => ({
                name: [...(test.parentNames ?? []), test.name].join(' > '),
                status: test.status,
                errors: (test.errors ?? []).map(serialize),
              })),
            errors: [
              ...unhandledErrors,
              ...results.flatMap(file => file.errors ?? []),
            ].map(serialize),
          }
        : undefined;
    writeFileSync(
      file,
      JSON.stringify({
        passed,
        failed,
        total,
        evidence,
        filesFailed: summary.files.failed,
      }),
    );
  }
}
