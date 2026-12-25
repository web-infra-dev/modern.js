export function formatTextReport(result, safetyNote = '') {
  const lines = [];
  for (const m of result.mutants) {
    lines.push(`${m.mutantId} — hitCount=${m.hitCount}, ${m.status}`);
    if (m.required && m.evidence?.assertion) {
      lines.push(`  ${m.evidence.test}: ${m.evidence.message}`);
    }
    if (m.status !== 'killed') {
      lines.push(
        `  ${m.status} at ${m.targetFile}:${m.line} [${m.operator}]: ${m.before} => ${m.after}`,
      );
    }
  }
  if (result.failure) {
    const { gate, code, evidence } = result.failure;
    lines.push(`Failure: [${gate}] ${code}`);
    if (evidence?.violations?.length) {
      for (const v of evidence.violations) {
        lines.push(`  line ${v.line}: ${v.code} (${v.rule})`);
      }
    }
    for (const [key, values] of Object.entries(evidence ?? {})) {
      if (
        Array.isArray(values) &&
        values.length &&
        values.every(v => typeof v === 'string')
      ) {
        lines.push(`  ${key}: ${values.join(' | ')}`);
      }
    }
    if (evidence?.variant) {
      lines.push(`  variant: ${evidence.variant}`);
    }
    if (typeof evidence?.total === 'number') {
      lines.push(
        `  candidates: ${evidence.total}, not_executed: ${evidence.notExecuted}`,
      );
    }
    if (evidence?.message) {
      lines.push(`  message: ${evidence.message}`);
    }
    if (evidence?.output) {
      lines.push(evidence.output.trimEnd());
    }
  }
  const rows = result.gates.map(
    (g, index) =>
      `  [${g.status}] Gate ${index + 1} ${g.label.padEnd(14)} — ${g.detail}`,
  );
  lines.push(
    `Verification Receipt — ${result.behavior}
  Must:    ${result.must}
  MustNot: ${result.mustNot}${safetyNote}
  Test:    ${result.testFile}

${rows.join('\n')}

Result: ${result.ok ? 'VERIFIED' : 'FAILED'} (${(result.durationMs / 1000).toFixed(1)}s)`,
  );
  return lines.join('\n');
}

export function formatJsonReport(results, error) {
  return JSON.stringify(
    error === undefined
      ? { ok: results.every(r => r.ok), results }
      : { ok: false, error, results },
  );
}
