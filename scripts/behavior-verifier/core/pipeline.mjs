import path from 'node:path';

const gates = [
  ['gate1-anti-cheat', 'Anti-Cheat', 'FORBIDDEN_TEST_PATTERN'],
  ['gate2-baseline-safety', 'Baseline (ON)', 'BASELINE_FAILED'],
  ['gate3-control-off', 'Control (OFF)', 'CONTROL_OFF_INVALID'],
  ['gate4-auto-mutation', 'Auto-Mutation', 'MUTATION_RUN_FAILED'],
  ['gate5-matrix', 'Matrix', 'MATRIX_VARIANT_FAILED'],
  ['gate6-timing-perturbation', 'Timing', 'TIMING_PERTURBATION_FAILED'],
];

export function gateError(code, evidence) {
  return Object.assign(new Error(code), { gateCode: code, evidence });
}

// prepare owns workspace creation. Each worker reuses one opaque context and
// restores its ON snapshot before each run. Keep results in discovery order.
async function runWorkers(
  tempDir,
  ctx,
  adapter,
  binding,
  baseline,
  mutants,
  concurrency,
) {
  const count = Math.min(concurrency, mutants.length);
  const slots = [];
  for (let i = 0; i < count; i++) {
    slots.push(
      i === 0
        ? ctx
        : await adapter.prepare(path.join(tempDir, `worker-${i}`), binding),
    );
  }
  const results = [];
  let next = 0;
  let firstError;
  await Promise.all(
    slots.map(async slot => {
      try {
        while (!firstError && next < mutants.length) {
          const index = next++;
          const m = mutants[index];
          await adapter.resetWorkspace(slot);
          const { loaded, hitCount, failed, evidence } =
            await adapter.runMutant(slot, binding, m, index, baseline);
          if (!loaded) throw new Error(`Mutation did not load: ${m.id}`);
          let status =
            hitCount === 0 ? 'not_executed' : failed ? 'killed' : 'survived';
          if (
            m.required &&
            (evidence?.reason || (failed && !evidence?.assertion))
          )
            status = 'invalid';
          results[index] = {
            mutantId: m.id,
            operator: m.operator,
            targetFile: adapter.formatTargetFile(m.filePath),
            line: m.line,
            before: m.before,
            after: m.after,
            hitCount,
            status,
            ...(m.required && {
              required: true,
              property: m.property,
              expectedAssertion: m.expectedAssertion,
              ...(evidence && { evidence }),
            }),
          };
        }
      } catch (error) {
        // Drain in-flight workers before the caller disposes their workspace.
        firstError ??= error;
      }
    }),
  );
  if (firstError) throw firstError;
  return results;
}

function summarizeMutants(
  mutants,
  survivedMutants,
  notExecutedMutants,
  testFile,
) {
  const killed = new Set();
  const gate = gates[3][0];
  for (const { status, ...evidence } of mutants) {
    if (status === 'killed') killed.add(evidence.mutantId);
    else if (status === 'not_executed') {
      notExecutedMutants.push({ gate, code: 'MUTANT_NOT_EXECUTED', evidence });
    } else if (status === 'survived') {
      survivedMutants.push({
        gate,
        code: 'MUTANT_SURVIVED',
        evidence: { ...evidence, observed: `${testFile} passed` },
      });
    }
  }
  const unmet = mutants.find(m => m.required && m.status !== 'killed');
  if (unmet) {
    const { evidence, ...candidate } = unmet;
    throw gateError('REQUIRED_MUTANT_NOT_KILLED', {
      ...candidate,
      testFile,
      ...evidence,
    });
  }
  if (!killed.size)
    throw gateError('NO_MUTANT_KILLED', {
      testFile,
      total: mutants.length,
      notExecuted: notExecutedMutants.length,
    });
  return `${killed.size}/${mutants.length} killed (survived: ${survivedMutants.length}, not_executed: ${notExecutedMutants.length})`;
}

// HostAdapter: binding and workspace details stay with the caller. Guarded
// runs return {detail} or throw gateError. Controls expose capabilities, a
// mode setter, and runOff returning {failed}. Discovery supplies candidates,
// not verdicts: only execution evidence from a worker can kill a candidate.
export async function verifyBehavior(
  tempDir,
  { title, must, mustNot },
  binding,
  adapter,
  { concurrency = 3 } = {},
) {
  const started = performance.now();
  const gateResults = [];
  let mutants = [];
  const survivedMutants = [];
  const notExecutedMutants = [];
  let testFile;
  let variant;
  let failure = null;
  const record = (status, detail) => {
    const [gate, label] = gates[gateResults.length];
    gateResults.push({ gate, label, status, detail });
  };
  try {
    testFile = adapter.getTargetLabel(binding);
    await adapter.validateBinding(binding);
    const violations = await adapter.inspectTest(binding);
    if (violations.length)
      throw gateError(violations[0].code, { testFile, violations });
    record('PASS', adapter.inspectionPassDetail ?? '0 violations');

    const ctx = await adapter.prepare(tempDir, binding);
    await adapter.resetWorkspace(ctx);
    const baseline = await adapter.runGuarded(ctx, binding);
    record('PASS', baseline.detail);

    const control = await adapter.createControl(ctx, binding);
    if (control.supportsOffGate) {
      await adapter.resetWorkspace(ctx);
      await control.setMode('off');
      const { failed } = await control.runOff(ctx, binding);
      if (!failed)
        throw gateError('CONTROL_OFF_PASSED', {
          testFile,
          control: binding.control,
        });
      record('PASS', `${failed} failed as expected`);
      await adapter.resetWorkspace(ctx);
    } else record('SKIP', control.type);

    if (control.supportsMutation) {
      const candidates = await adapter.discoverMutants(ctx, binding, control);
      mutants = await runWorkers(
        tempDir,
        ctx,
        adapter,
        binding,
        baseline,
        candidates,
        concurrency,
      );
      record(
        'PASS',
        summarizeMutants(
          mutants,
          survivedMutants,
          notExecutedMutants,
          testFile,
        ),
      );
    } else record('SKIP', control.type);

    if (binding.matrix?.length) {
      for (const entry of binding.matrix) {
        variant = entry.name;
        await adapter.resetWorkspace(ctx);
        await adapter.applyMatrixVariant(ctx, binding, entry);
        await adapter.runGuarded(ctx, binding, variant);
      }
      record(
        'PASS',
        `${binding.matrix.length}/${binding.matrix.length} variants passed (${binding.matrix.map(e => e.name).join(', ')})`,
      );
    } else record('SKIP', 'none configured');
    variant = undefined;
    if (typeof adapter.runTimingPerturbation === 'function') {
      const result = await adapter.runTimingPerturbation(
        ctx,
        binding,
        baseline,
      );
      record(result.skipped ? 'SKIP' : 'PASS', result.detail);
    } else record('SKIP', 'not supported');
  } catch (error) {
    const [gate, , fallback] = gates[gateResults.length];
    const code = error.gateCode ?? fallback;
    failure = {
      gate,
      code,
      evidence: error.evidence ?? { testFile, variant, message: error.message },
    };
    record('FAIL', code);
  }
  return {
    behavior: title,
    must,
    mustNot,
    testFile,
    ok: !failure,
    durationMs: Math.round(performance.now() - started),
    gates: gateResults,
    mutants,
    survivedMutants,
    notExecutedMutants,
    failure,
  };
}
