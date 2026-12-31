import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { selectBehaviors } from './core/behaviors.mjs';
import { compareExample } from './core/counterexample.mjs';
import { guardSharedApp, readSafetyEvidence } from './modern/adapter.mjs';
import { checkControlBuild } from './modern/builder-hook.mjs';
import { applyExample } from './modern/patch.mjs';
import { preflightBindings } from './modern/preflight.mjs';
import { runTest } from './modern/runner.mjs';
import { loadSuite } from './modern/suite-paths.mjs';
import { createRunDirectory, prepare } from './modern/workspace.mjs';

const usage = `node scripts/behavior-verifier/counterexample.mjs --behavior <exact-id> --patch <file>
Use a trusted unified diff with a/ and b/ repo-relative paths to existing files in modern.appDir.
Runs the unmodified tests on two fresh copies. Not a sandbox for untrusted code.
Exit 0: SURVIVED or TEST_FAILED (inspect case evidence). Exit 1: BASELINE_FAILED or INVALID.`;

const controller = new AbortController();
const { signal } = controller;
for (const name of ['SIGINT', 'SIGTERM']) {
  process.on(name, () => controller.abort(new Error(name)));
}

async function observe(ctx, binding) {
  const safety = path.join(ctx.temp, 'safety.json');
  writeFileSync(safety, '');
  try {
    const { passed, failed, evidence, output } = await guardSharedApp(
      ctx.app,
      binding.modern,
      () =>
        runTest(
          ctx.testRoot,
          ctx.target,
          {
            BEHAVIOR_COUNTEREXAMPLE: '1',
            BEHAVIOR_SAFETY_FILE: safety,
            BEHAVIOR_BUILD_LOG_DIR: ctx.temp,
            NODE_OPTIONS: [
              process.env.NODE_OPTIONS,
              '--import=' +
                new URL('./modern/coverage-preload.mjs', import.meta.url).href,
            ]
              .filter(Boolean)
              .join(' '),
          },
          ctx.testNamePattern,
          false,
          undefined,
          signal,
        ),
    );
    const browser = readSafetyEvidence(safety);
    const result = { passed, failed, ...evidence, ...browser };
    try {
      checkControlBuild(ctx.temp, binding);
    } catch (error) {
      result.problem = error.evidence?.message ?? error.message;
    }
    if (
      evidence.errors.length ||
      !evidence.cases.length ||
      Object.values(browser).some(list => list.length)
    )
      result.problem ??= 'File, hook or browser errors, or no cases executed';
    if (failed || result.problem) result.output = output.slice(-4000);
    return result;
  } catch (error) {
    return {
      problem: error.message.slice(-4000),
      ...readSafetyEvidence(safety),
    };
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      behavior: { type: 'string' },
      patch: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(usage);
  const { behavior, patch } = values;
  assert.ok(behavior && patch, usage);
  const { behaviors, bindings } = loadSuite({}, behavior);
  const selected = selectBehaviors(behaviors, bindings, behavior);
  assert.ok(
    selected.length === 1 && selected[0].id === behavior,
    'Expected an exact behavior ID',
  );
  const binding = bindings[selected[0].title];
  const preflight = await preflightBindings(selected, bindings);
  if (!preflight.ok) throw new Error(JSON.stringify(preflight.failures));
  const input = readFileSync(patch);
  const temp = createRunDirectory(binding.modern);
  try {
    const changed = await prepare(temp, binding);
    const files = applyExample(temp, binding.modern, input);
    const result = await compareExample(async patched => {
      if (patched) return observe(changed, binding);
      const clean = createRunDirectory(binding.modern);
      try {
        return await observe(await prepare(clean, binding), binding);
      } finally {
        rmSync(clean, { recursive: true, force: true });
      }
    });
    signal.throwIfAborted();
    console.log(JSON.stringify({ behavior, files, ...result }));
    if (['INVALID', 'BASELINE_FAILED'].includes(result.status))
      process.exitCode = 1;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.log(JSON.stringify({ status: 'INVALID', problem: error.message }));
  process.exitCode = signal.aborted
    ? signal.reason.message === 'SIGINT'
      ? 130
      : 143
    : 1;
}
