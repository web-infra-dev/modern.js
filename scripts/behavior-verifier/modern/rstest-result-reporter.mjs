import { writeFileSync } from 'node:fs';

export default class BehaviorResultReporter {
  onTestRunEnd({ summary, testResults, results, unhandledErrors }) {
    const file = process.env.BEHAVIOR_RSTEST_RESULT;
    if (!file) return;
    const { passed, failed, total } = summary.tests;
    writeFileSync(
      file,
      JSON.stringify({
        passed,
        failed,
        total,
        filesFailed: summary.files.failed,
        ...(process.env.BEHAVIOR_RSTEST_FAILURE_DETAILS && {
          failureDetails: {
            failedCases: testResults
              .filter(test => test.status === 'fail')
              .map(test => ({
                name: [...(test.parentNames ?? []), test.name].join(' > '),
                path: test.testPath,
                retried: Boolean(test.retryCount || test.retryErrors?.length),
                errors: test.errors ?? [],
              })),
            otherErrors: [
              ...results.flatMap(file => file.errors ?? []),
              ...unhandledErrors,
            ].map(error => error.message),
          },
        }),
      }),
    );
  }
}
