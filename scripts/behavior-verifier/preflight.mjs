import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const help = `Usage
  node scripts/behavior-verifier/preflight.mjs [options]

Options
  --suite <dir>        Suite directory (default: tests/behaviors/ in the repo).
  --behaviors <file>   Override the suite's behaviors.md.
  --bindings <file>    Override the suite's bindings.json.
  --behavior <text>    Select titles containing this substring (Gate 0 only).
  --scan-integration   Scan all of tests/integration instead of running Gate 0.
  --format json|text   Print one JSON report (default) or a readable summary.
  -h, --help           Print this help without loading the suite.
  CLI paths resolve against cwd. Binding app, test and fixture paths remain
  relative to the repo root. See verify.mjs --help for the bindings.json schema.

Modes
  Gate 0 (default)  Check selected bindings, or all if no filter is given.
                    Validate paths, test selection, isolation, controls and
                    matrix variants without starting the app.
  Integration scan  Inventory all integration hosts, compatibility issues and
                    binding coverage. Findings are reported, not gate failures.

Exit codes
  0  Gate 0 passed, scan completed or help printed.
  1  Gate 0 failed, input was invalid or the command could not complete.

Examples (from the repo root)
  node scripts/behavior-verifier/preflight.mjs --behavior enableAsyncEntry
  node scripts/behavior-verifier/preflight.mjs --suite ./my-suite --format text
  node scripts/behavior-verifier/preflight.mjs --scan-integration --format text`;

let format = 'json';
async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      suite: { type: 'string' },
      behaviors: { type: 'string' },
      bindings: { type: 'string' },
      behavior: { type: 'string' },
      format: { type: 'string', default: 'json' },
      'scan-integration': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  format = values.format;
  if (!['json', 'text'].includes(format))
    throw new Error('Expected --format json|text');
  const { resolveSuitePaths } = await import('./modern/suite-paths.mjs');
  const { loadBehaviors, selectBehaviors } =
    await import('./core/behaviors.mjs');
  const {
    formatIntegrationScan,
    formatPreflight,
    preflightBindings,
    scanIntegrationCompatibility,
  } = await import('./modern/preflight.mjs');
  const { repo } = await import('./modern/workspace.mjs');
  const paths = resolveSuitePaths(values);
  const bindings = JSON.parse(readFileSync(paths.bindings, 'utf8'));
  const scan = values['scan-integration'];
  const result = scan
    ? scanIntegrationCompatibility(repo, bindings, paths.behaviors)
    : await preflightBindings(
        selectBehaviors(
          loadBehaviors(readFileSync(paths.behaviors, 'utf8')),
          bindings,
          values.behavior,
        ),
        bindings,
      );
  console.log(
    format === 'json'
      ? JSON.stringify(result)
      : scan
        ? formatIntegrationScan(result)
        : formatPreflight(result),
  );
  if (result.ok === false) process.exitCode = 1;
}
try {
  await main();
} catch (error) {
  process.exitCode = 1;
  if (format === 'json')
    console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(error.message);
}
