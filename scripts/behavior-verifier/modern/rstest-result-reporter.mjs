import { readFileSync, writeFileSync } from 'node:fs';

// Rstest reports per-case hook errors as test errors. Match public registration
// and source-mapped user locations instead of interpreting runner stack frames.
async function inTestBody(file, location, stack) {
  if (!location || !stack) return false;
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const frames = [
    ...stack.matchAll(
      new RegExp(
        `^\\s*at (?:.* \\(|async )?${escaped}:(\\d+):(\\d+)\\)?$`,
        'gm',
      ),
    ),
  ];
  if (!frames.length) return false;

  try {
    const { traverse, types } = await import('@babel/core');
    const { parse } = await import('./static-rules.mjs');
    const source = readFileSync(file, 'utf8');
    const lines = [0, ...Array.from(source.matchAll(/\n/g), m => m.index + 1)];
    const offset = (line, column) => lines[line - 1] + Number(column) - 1;
    const registration = offset(location.line, location.column);
    const contains = (node, pos) => node.start <= pos && pos < node.end;
    const owners = new Map(frames.map(([, l, c]) => [offset(l, c), undefined]));
    let callback;
    traverse(parse(source), {
      CallExpression({ node }) {
        if (contains(node.callee, registration))
          callback ??= node.arguments
            .slice(1)
            .find(arg => types.isFunction(arg));
      },
      Function({ node }) {
        // The innermost function owns a frame. A deferred hook declared inside
        // a case is not its body, even though both share a source range.
        for (const pos of owners.keys()) {
          if (contains(node, pos)) owners.set(pos, node);
        }
      },
    });
    return callback && [...owners.values()].includes(callback);
  } catch {
    // Unavailable source or source mappings cannot prove a case-body failure.
    return false;
  }
}

async function singleAssertion(
  { summary, testResults, results, unhandledErrors },
  locations,
) {
  if (
    summary.tests.passed !== 0 ||
    summary.tests.failed !== 1 ||
    unhandledErrors.length ||
    results.some(file => file.errors?.length)
  )
    return;
  const test = testResults.find(test => test.status === 'fail');
  if (test?.errors?.length !== 1 || test.retryCount) return;
  const [error] = test.errors;
  if (
    error.name === 'AssertionError' &&
    typeof error.message === 'string' &&
    (await inTestBody(test.testPath, locations.get(test.testId), error.stack))
  )
    return {
      name: test.name,
      message: error.message,
      actual: error.actual,
      expected: error.expected,
    };
}

export default class BehaviorResultReporter {
  constructor() {
    if (process.env.BEHAVIOR_ASSERTION_EVIDENCE !== '1') return;
    this.locations = new Map();
    this.onTestCaseStart = test =>
      this.locations.set(test.testId, test.location);
  }

  async onTestRunEnd(payload) {
    const { summary } = payload;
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
        assertionFailure:
          this.locations && (await singleAssertion(payload, this.locations)),
      }),
    );
  }
}
