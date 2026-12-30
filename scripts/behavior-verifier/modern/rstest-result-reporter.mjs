import { writeFileSync } from 'node:fs';

export default class BehaviorResultReporter {
  onTestRunEnd({ summary }) {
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
      }),
    );
  }
}
