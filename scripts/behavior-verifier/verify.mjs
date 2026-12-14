import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const help = `Usage & Options
  node scripts/behavior-verifier/verify.mjs [options]

  --suite <dir>        Suite of <id>.md + <id>.json pairs (default: tests/behaviors/).
                       ID is the relative path stem, including capability directories.
                       Legacy behaviors.md + bindings.json suites are also supported.
  --behaviors <file>   Read contracts from a legacy four-column table.
  --bindings <file>    Read bindings from a legacy title-keyed map.
                       With one override, the other side comes from <suite>/behaviors.md
                       or <suite>/bindings.json if present, otherwise from the pairs.
                       With both overrides, suite discovery is skipped.
  --behavior <text>    Select all IDs or titles containing this non-empty substring (default: all).
  --format json|text   Print one JSON report (default) or a readable receipt.
  --concurrency <N>    Run up to N mutants at once in Gate 4 (positive integer, default: 3).
  --preflight          Run Gate 0 only.
  --no-preflight       Skip Gate 0. Do not combine with --preflight.
  -h, --help           Print this help without loading the suite.
  CLI paths resolve against cwd. Binding appDir, testFile and fixtureRoot
  resolve against the repo root, not the suite directory.
  Use preflight.mjs --list to inventory contracts and their current hosts.
  Exit codes: 0 = success or help, 1 = failed gate, invalid input or run error.

Binding schema (<id>.json)
  Each selected behavior needs a binding object. A legacy bindings.json or
  --bindings file maps verbatim behavior titles to these same objects.
  Each binding requires modern and control. Optional: runtime (node
  by default, or browser), safety and matrix. Legacy flat keys are rejected:
  appDir, testFile, fixtureRoot, configFile, testNamePattern, ignoreUrls, allowErrors.

  modern   appDir and testFile are required. If the test lives outside the app,
           set fixtureRoot to their common host under tests/ (default: appDir).
           Optional: configFile (relative to appDir, default: modern.config.ts)
           and testNamePattern (regex string matching test names).
  control  Choose one type:
           configReplace  Replace a unique literal from with to. Optional file
                          is relative to appDir and defaults to the config file.
           removeFile     Remove file (relative to appDir) for the OFF run.
           routeDiff      Compare distinct on and off paths starting with / (browser only).
           none           No OFF comparison or mutation run.
  safety   Omit when unused. Each supplied field must be a non-empty array of
           non-empty strings. ignoreUrls ignores HTTP errors by URL (/favicon.ico
           is ignored by default). allowErrors matches a page error, hydration
           error or "<status> <url>". Use a substring or /regex/flags. For page
           errors, matching uses the original Puppeteer message, not the extra
           rejection diagnostics shown in the receipt.
  matrix   Array of { name, configAppend } variants with unique names. Each
           configAppend is a property fragment merged into the default-exported
           config object or the object returned by its config function.

  {
    "modern": { "appDir": "tests/app", "testFile": "tests/app/entry.test.ts" },
    "control": { "type": "none" }
  }

Gates, Output & Failure Codes
  Gate 0  Preflight      Check bindings and isolation without starting the app.
  Gate 1  Anti-Cheat     Reject forbidden test markers and use of internals.
  Gate 2  Baseline (ON)  Run the isolated test with browser error guards.
                         Chromium reports unhandled promise rejections with their reason
                         and observed handling status. A later handler does not undo a failure.
  Gate 3  Control (OFF)  Require the OFF test to fail (skip for routeDiff or none).
  Gate 4  Auto-Mutation  Mutate ON/OFF coverage differences. Require at least one kill.
  Gate 5  Matrix         Rerun the guarded baseline for each configured variant.

  hitCount counts evaluations of the mutated expression, not module loads.
  Zero hits: not_executed even if the test failed. With hits: killed if the test
  failed, survived if it passed. Surviving and unexecuted mutants are reported
  individually and do not alone fail Gate 4.
  JSON: { ok, results: [...] }. Each results[] entry includes gates, mutants,
  survivedMutants, notExecutedMutants and failure (null or { gate, code, evidence }).
  A preflight-only run or failed Gate 0 returns { ok, checked, failures } instead.

  FORBIDDEN_TEST_PATTERN     Test contains a skip, focus or todo marker.
  INTERNAL_COUPLING          Test reads, imports or mocks framework internals.
  BASELINE_FAILED            The ON run or its assertions failed.
  IMPLICIT_SAFETY_VIOLATION  Page error, HTTP status >= 400 or hydration error.
  CONTROL_OFF_PASSED         Test still passed with the feature off.
  CONTROL_OFF_INVALID        Control or OFF test result was invalid.
  CONTROL_OFF_UNBUILDABLE    OFF configuration did not build or compile.
  MUTATION_RUN_FAILED        Mutation run failed, e.g. the target did not load.
  NO_MUTANT_KILLED           No executed mutant caused a test failure.
  MUTANT_SURVIVED            Mutated expression ran but the test passed.
  MUTANT_NOT_EXECUTED        Mutant loaded but its expression never ran.
  MATRIX_VARIANT_FAILED      A named variant failed. Inspect its evidence.

Examples (from the repo root)
  node scripts/behavior-verifier/verify.mjs --behavior disable-html
  node scripts/behavior-verifier/verify.mjs --preflight --format text
  node scripts/behavior-verifier/verify.mjs --suite ./my-suite
  node scripts/behavior-verifier/preflight.mjs --scan-integration --format text
  pnpm exec rstest run -c scripts/behavior-verifier/rstest.config.mts`;

let outputFormat = 'json';
async function main() {
  const usage =
    'Usage: verify.mjs [--suite dir] [--behaviors file] [--bindings file] [--behavior substring] [--format json|text] [--concurrency N] [--preflight|--no-preflight]';
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      suite: { type: 'string' },
      behaviors: { type: 'string' },
      bindings: { type: 'string' },
      behavior: { type: 'string' },
      format: { type: 'string', default: 'json' },
      concurrency: { type: 'string', default: '3' },
      preflight: { type: 'boolean' },
      'no-preflight': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  const {
    behavior,
    format,
    preflight: preflightOnly,
    'no-preflight': noPreflight,
  } = values;
  assert.ok(['json', 'text'].includes(format), usage);
  outputFormat = format;
  assert.ok(behavior !== '' && !(preflightOnly && noPreflight), usage);
  const concurrency = Number(values.concurrency);
  assert.ok(
    /^\d+$/.test(values.concurrency) &&
      Number.isSafeInteger(concurrency) &&
      concurrency >= 1,
    usage,
  );
  const { loadSuite } = await import('./modern/suite-paths.mjs');
  const { selectBehaviors } = await import('./core/behaviors.mjs');
  const { behaviors, bindings } = loadSuite(values);
  const selected = selectBehaviors(behaviors, bindings, behavior);
  if (!noPreflight) {
    const { formatPreflight, preflightBindings } =
      await import('./modern/preflight.mjs');
    const result = await preflightBindings(selected, bindings);
    if (preflightOnly || !result.ok) {
      console.log(
        format === 'json' ? JSON.stringify(result) : formatPreflight(result),
      );
      if (!result.ok) process.exitCode = 1;
      return;
    }
  }
  const { ModernHostAdapter } = await import('./modern/adapter.mjs');
  const { verifyBehavior } = await import('./core/pipeline.mjs');
  const { formatTextReport, formatJsonReport } =
    await import('./core/report.mjs');
  const adapter = new ModernHostAdapter();
  const results = [];
  for (const entry of selected) {
    const temp = mkdtempSync(path.join(tmpdir(), 'behavior-verifier-'));
    try {
      const result = await verifyBehavior(
        temp,
        entry,
        bindings[entry.title],
        adapter,
        { concurrency },
      );
      results.push(result);
      if (!result.ok) process.exitCode = 1;
      if (format === 'text')
        console.log(formatTextReport(result, adapter.safetyNote));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (format === 'json') console.log(formatJsonReport(results));
}
try {
  await main();
} catch (error) {
  process.exitCode = 1;
  if (outputFormat === 'json') {
    const { formatJsonReport } = await import('./core/report.mjs');
    console.log(formatJsonReport([], error.message));
  } else console.error(error.message);
}
