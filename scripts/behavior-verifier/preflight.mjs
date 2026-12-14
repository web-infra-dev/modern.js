import { parseArgs } from 'node:util';
import { matchingBehaviors, selectBehaviors } from './core/behaviors.mjs';

const help = `Usage
  node scripts/behavior-verifier/preflight.mjs [options]
  node scripts/behavior-verifier/preflight.mjs --list [--suite <dir>] [--behavior <text>] [--format json|text|md]

Options
  --suite <dir>        Suite of <id>.md + <id>.json pairs (default: tests/behaviors/).
                       ID is the relative path stem, including capability directories.
                       Legacy behaviors.md + bindings.json suites are also supported.
  --behaviors <file>   Read contracts from a legacy four-column table.
  --bindings <file>    Read bindings from a legacy title-keyed map.
                       With one override, the other side comes from <suite>/behaviors.md
                       or <suite>/bindings.json if present, otherwise from the pairs.
                       With both overrides, suite discovery is skipped.
  --behavior <text>    Select IDs or titles containing this non-empty substring (Gate 0 or list).
  --list               List contracts and current hosts, including unbound behaviors.
  --scan-integration   Inventory all integration hosts instead of running Gate 0.
                       Do not combine with --list. Findings are not gate failures.
  --format json|text   Print one JSON report (default) or a readable summary.
                       List mode also accepts md for a Markdown overview table.
  -h, --help           Print this help without loading the suite.
  Without --list or --scan-integration, run Gate 0: check paths, test selection,
  isolation, controls and matrix variants without starting the app.
  CLI paths resolve against cwd. Binding app, test and fixture paths remain
  relative to the repo root. See verify.mjs --help for the binding schema.

Exit codes
  0  Gate 0 passed, inventory completed or help printed.
  1  Gate 0 failed, input was invalid or the command could not complete.

Examples (from the repo root)
  node scripts/behavior-verifier/preflight.mjs --behavior disable-html
  node scripts/behavior-verifier/preflight.mjs --list --format md
  node scripts/behavior-verifier/preflight.mjs --scan-integration --format text`;

function listSuite({ behaviors, bindings }, pattern) {
  const entries = matchingBehaviors(behaviors, bindings, pattern).map(
    ({ id = null, title, form, must, mustNot }) => ({
      id,
      title,
      form,
      must,
      mustNot,
      appDir: bindings[title]?.modern?.appDir ?? null,
      testFile: bindings[title]?.modern?.testFile ?? null,
    }),
  );
  // Directory suites already iterate in ID order. Legacy tables have no IDs.
  if (!entries[0]?.id) entries.sort((a, b) => (a.title < b.title ? -1 : 1));
  return { ok: true, count: entries.length, behaviors: entries };
}
function formatList({ behaviors }) {
  const cell = value =>
    (value ?? '—').replace(/(\\*)\|/g, '$1$1\\|').replaceAll('\n', '<br>');
  return [
    '| ID | 要验证的行为 | 必须做到的 | 绝不能出现的 | 适用形态 | 当前宿主 (appDir) |',
    '| --- | --- | --- | --- | --- | --- |',
    ...behaviors.map(
      ({ id, title, must, mustNot, form, appDir }) =>
        `| ${[id, title, must, mustNot, form, appDir].map(cell).join(' | ')} |`,
    ),
  ].join('\n');
}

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
      list: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  const formats = values.list ? ['json', 'text', 'md'] : ['json', 'text'];
  if (!formats.includes(values.format))
    throw new Error(`Expected --format ${formats.join('|')}`);
  format = values.format;
  if (values.behavior === '') throw new Error('Expected non-empty --behavior');
  const scan = values['scan-integration'];
  if (values.list && scan)
    throw new Error('Do not combine --list with --scan-integration');

  const { loadSuite } = await import('./modern/suite-paths.mjs');
  if (values.list) {
    const result = listSuite(loadSuite(values), values.behavior);
    console.log(
      format === 'json' ? JSON.stringify(result) : formatList(result),
    );
    return;
  }
  const {
    formatIntegrationScan,
    formatPreflight,
    preflightBindings,
    scanIntegrationCompatibility,
  } = await import('./modern/preflight.mjs');
  const { repo } = await import('./modern/workspace.mjs');
  if (scan) {
    const result = scanIntegrationCompatibility(repo, values);
    console.log(
      format === 'json'
        ? JSON.stringify(result)
        : formatIntegrationScan(result),
    );
    return;
  }
  const { behaviors, bindings } = loadSuite(values);
  const result = await preflightBindings(
    selectBehaviors(behaviors, bindings, values.behavior),
    bindings,
  );
  console.log(
    format === 'json' ? JSON.stringify(result) : formatPreflight(result),
  );
  if (!result.ok) process.exitCode = 1;
}
try {
  await main();
} catch (error) {
  process.exitCode = 1;
  if (format === 'json')
    console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(error.message);
}
