import { definition, loadRules } from './rules.mjs';

// Fence repository-controlled values individually (paths can contain Markdown).
const code = value => {
  const text = String(value).replace(/[\r\n\t]/g, ' '),
    ticks = '`'.repeat(
      1 + Math.max(0, ...Array.from(text.matchAll(/`+/g), m => m[0].length)),
    );
  return text.includes('`')
    ? `${ticks} ${text} ${ticks}`
    : `${ticks}${text}${ticks}`;
};

function interpolate(template, vars, card) {
  return template.replace(/\{(?:(code|few):)?(\w+)\}/g, (_, mode, key) => {
    const value = vars[key] ?? '';
    if (mode === 'few') {
      const items = Array.isArray(value) ? value : [value];
      return (
        items.slice(0, card.listLimit).map(code).join(card.listSeparator) +
        (items.length > card.listLimit
          ? card.listOverflow.replaceAll('{count}', String(items.length))
          : '')
      );
    }
    return mode === 'code' || typeof value === 'string' || Array.isArray(value)
      ? code(value)
      : String(value);
  });
}
function ruleVars(rule) {
  const vars = { ...rule, ...rule.vars };
  if (rule.budget)
    Object.assign(vars, {
      deleted: rule.budget.deleted,
      assertionsAdded: rule.budget.added,
      assertionsRemoved: rule.budget.removed,
    });
  if (rule.source) {
    const { path, before, after, entries } = rule.source;
    const symbols = [...after, ...before],
      symbol = symbols.find(s => !s.typeOnly) ?? symbols[0];
    Object.assign(vars, {
      path,
      location: symbol ? path + ':' + symbol.line : path,
      symbol: symbol?.name,
      entries,
    });
    vars.noEntries = !entries.length;
  }
  return vars;
}
export function render(result, { rules, rulesPath } = {}) {
  const config = loadRules(rules ?? rulesPath),
    { card } = config;
  const { rule, alerts } = result;
  const metrics = {
    fileCount: result.files?.length ?? 0,
    firstFile: result.files?.[0]?.path,
    added: result.added ?? 0,
    removed: result.removed ?? 0,
    totalLines: (result.added ?? 0) + (result.removed ?? 0),
    reachablePackages: result.reachablePackages?.length ?? 0,
  };
  const rankedAlerts = alerts
    .filter(a => a.ruleId !== rule.id)
    .sort(
      (a, b) => Number(b.severity === 'hard') - Number(a.severity === 'hard'),
    );
  const alertSpec = a =>
    a.ruleId ? definition(config, a.ruleId) : config.alerts[a.code];
  const records = rankedAlerts.map(a => ({
    spec: alertSpec(a),
    vars: {
      ...metrics,
      ...a,
      location: (a.file ?? config.paths.lockfile) + ':' + a.line,
      pkg: a.pkg ?? a.dir,
      from: a.from ?? card.absent,
      to: a.to ?? card.absent,
      ...a.vars,
    },
  }));
  const winner = definition(config, rule.id);
  if (rule.id !== 'static-alert')
    records.unshift({ spec: winner, vars: { ...metrics, ...ruleVars(rule) } });
  const title =
    rule.id === 'static-alert' ? alertSpec(alerts[0]).title : winner.title;
  const facts = records.flatMap(({ spec, vars }) => {
    const part = fragment => {
      if (typeof fragment === 'string')
        return interpolate(fragment, vars, card);
      const v = vars[fragment.when];
      return (Array.isArray(v) ? v.length : v)
        ? interpolate(fragment.text, vars, card)
        : '';
    };
    return (spec.facts.length ? spec.facts : card.facts)
      .map(f => (Array.isArray(f) ? f.map(part).join('') : part(f)))
      .filter(Boolean);
  });
  return [
    card.marker,
    `**${config.tiers[result.tier].icon} ${result.label} · ${result.score}/100｜${title}**`,
    ...facts.slice(0, card.maxFacts).map(f => '- ' + f),
  ].join('\n');
}
