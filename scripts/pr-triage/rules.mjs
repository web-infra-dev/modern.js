import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const fail = (where, message) => {
  throw new TypeError(`Invalid triage rules at ${where}: ${message}`);
};
function object(value, where, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(where, 'expected an object');
  for (const key of Object.keys(value))
    if (![...required, ...optional].includes(key))
      fail(where, `unknown key ${key}`);
  for (const key of required)
    if (!Object.hasOwn(value, key)) fail(where, `missing key ${key}`);
}
function string(value, where) {
  if (typeof value !== 'string' || !value.trim())
    fail(where, 'expected a nonempty string');
}
function bool(value, where) {
  if (typeof value !== 'boolean') fail(where, 'expected a boolean');
}
function integer(value, where, min = 0) {
  if (!Number.isSafeInteger(value) || value < min)
    fail(where, `expected integer >= ${min}`);
}
function choice(value, where, options) {
  if (!options.includes(value))
    fail(where, `expected one of ${options.join(', ')}`);
}
function list(value, where, validate = string) {
  if (!Array.isArray(value)) fail(where, 'expected an array');
  value.forEach((v, i) => validate(v, `${where}[${i}]`));
}
function regex(value, where) {
  string(value, where);
  try {
    new RegExp(value);
  } catch (error) {
    fail(where, error.message);
  }
}
function glob(value, where) {
  checkGlob(value, where, true);
}
function checkGlob(value, where, repositoryPath) {
  string(value, where);
  if (
    value.includes('\0') ||
    (repositoryPath &&
      (posix.isAbsolute(value) || value.split('/').includes('..')))
  )
    fail(where, 'expected a relative POSIX glob');
  // matchesGlob treats unclosed groups as literals. Reject those common typos
  // in configuration while allowing escaped literal brackets.
  const stack = [];
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (escaped) escaped = false;
    else if (c === '\\') escaped = true;
    else if (stack.at(-1) === ']') {
      if (c === ']') stack.pop();
    } else if (c === '*' && value[i + 1] === '*' && stack.includes('}')) {
      fail(where, 'globstar inside brace alternatives');
    } else if (c === '[') stack.push(']');
    else if (c === '{') stack.push('}');
    else if (c === '}' && stack.pop() !== '}')
      fail(where, 'unbalanced glob braces');
  }
  if (escaped || stack.length) fail(where, 'incomplete glob');
  posix.matchesGlob('path', value);
}
// Native globstars skip hidden directories. Prefix each segment on both sides
// when a path contains dotfiles, so wildcards also cover tracked hidden files.
// Keep ** as a whole segment so it retains its native recursive semantics.
export function matches(file, patterns) {
  const hidden = /(?:^|\/)\.[^/]/.test(file);
  return (Array.isArray(patterns) ? patterns : [patterns]).some(pattern => {
    if (posix.matchesGlob(file, pattern)) return true;
    if (!hidden) return false;
    const prefix = part => (part ? '_' + part : '');
    return posix.matchesGlob(
      file.split('/').map(prefix).join('/'),
      pattern
        .split('/')
        .map(part => (part === '**' ? part : prefix(part)))
        .join('/'),
    );
  });
}

const context = [
  'fileCount',
  'added',
  'removed',
  'totalLines',
  'firstFile',
  'reachablePackages',
];
const tiers = ['low-effort', 'standard', 'deep'];
const severities = ['hard', 'soft'];
const budget = ['retired', 'deleted', 'assertionsAdded', 'assertionsRemoved'];
const leaf = [
  'path',
  'symbol',
  'entries',
  'testAssertions',
  'location',
  'noEntries',
];
const builtinVars = {
  'lock-dedupe': ['blocks'],
  'test-area': budget,
  'mdx-prose-only': ['path'],
  'non-exec-markdown': [],
  'leaf-package': leaf,
};
const outcomes = {
  'test-area': [
    'clean-retirement',
    'test-or-example',
    'test-skip-added',
    'test-deleted-or-weakened',
  ],
  'mdx-prose-only': ['docs-executable'],
  'leaf-package': ['leaf-has-dependents'],
};
const statuses = [
  'static-alert',
  'renovate',
  'control-file',
  'manifest-contract',
  'dependency-change',
  'general-change',
  'parse-error',
];
const alertVars = {
  'broken-script': ['location', 'file', 'line', 'pkg', 'dir', 'key'],
  'retired-importer': ['location', 'line', 'dir'],
  'implicit-dependency': ['location', 'line', 'dir', 'name', 'from', 'to'],
  'lock-drift': ['packages', 'importers'],
};
const metricKeys = [
  'minFiles',
  'maxFiles',
  'minLines',
  'maxLines',
  'minAdded',
  'minRemoved',
  'minReachablePackages',
];
const primitiveKeys = {
  path: ['files', 'exclude', 'statuses', 'match'],
  diff: ['files', 'exclude', 'addedRegex', 'removedRegex'],
  manifest: ['files', 'exclude', 'publishedOnly', 'fields', 'dependencies'],
  ast: [
    'direction',
    'files',
    'exclude',
    'calls',
    'imports',
    'commentsRegex',
    'nodeTypes',
  ],
  stats: metricKeys,
};
const primitiveVars = {
  path: ['file', 'files', 'count'],
  diff: ['file', 'line', 'location', 'match', 'files', 'count'],
  manifest: ['file', 'files', 'fields', 'deps', 'count'],
  ast: ['side', 'file', 'line', 'location', 'symbol', 'files', 'count'],
  stats: [],
};
function template(value, where, vars) {
  string(value, where);
  if (value.includes('`'))
    fail(where, 'use a typed placeholder instead of a raw backtick');
  if (value.includes('\\{')) fail(where, 'backslash before placeholder');
  if (value.includes('}{'))
    fail(where, 'adjacent placeholders require a separator');
  const rest = value.replace(
    /\{(?:(?:few|code):)?([A-Za-z]\w*)\}/g,
    (_, key) => {
      if (!vars.includes(key)) fail(where, `unknown placeholder {${key}}`);
      return '';
    },
  );
  if (/[{}]/.test(rest)) fail(where, 'invalid placeholder');
}
function presentation(item, where, vars) {
  string(item.title, where + '.title');
  facts(item.facts, where + '.facts', [...context, ...vars]);
  if ('comment' in item) bool(item.comment, where + '.comment');
}
function facts(value, where, vars) {
  const part = (fact, at) => {
    if (typeof fact === 'string') return template(fact, at, vars);
    object(fact, at, ['when', 'text']);
    choice(fact.when, at + '.when', vars);
    template(fact.text, at + '.text', vars);
  };
  list(value, where, (fact, at) => {
    if (!Array.isArray(fact)) return part(fact, at);
    let needsSeparator = false;
    list(fact, at, (fragment, loc) => {
      if (typeof fragment === 'string' && fragment.length && !fragment.trim()) {
        needsSeparator = false;
        return;
      }
      part(fragment, loc);
      const conditional = typeof fragment !== 'string';
      const text = conditional ? fragment.text : fragment;
      if (needsSeparator && text.startsWith('{'))
        fail(
          loc,
          'placeholder needs a separator after a placeholder or backslash',
        );
      needsSeparator =
        text.endsWith('}') ||
        text.endsWith('\\') ||
        (conditional && needsSeparator);
    });
  });
}
const baseKeys = ['id', 'type', 'title', 'facts'];
function validateRule(rule, at, record) {
  if (!rule || typeof rule !== 'object') fail(at, 'expected a rule object');
  const { type, id } = rule;
  record(id, at);
  if (type === 'status') {
    object(rule, at, baseKeys, ['comment']);
    choice(id, at, statuses);
    presentation(rule, at, []);
    return;
  }
  bool(rule.enabled, at + '.enabled');
  if (type === 'builtin') {
    const name = rule.builtin;
    choice(name, at + '.builtin', Object.keys(builtinVars));
    const children = outcomes[name] ?? [];
    object(
      rule,
      at,
      [
        ...baseKeys,
        'enabled',
        'params',
        'builtin',
        ...(children.length ? ['outcomes'] : []),
      ],
      ['comment'],
    );
    const limits = [
      'maxSrcFiles',
      'maxChangedLines',
      'maxTestFiles',
      'maxChangesets',
    ];
    object(
      rule.params,
      at + '.params',
      name === 'leaf-package' ? [...limits, 'allowedBump'] : [],
    );
    if (name === 'leaf-package') {
      for (const k of limits) integer(rule.params[k], at + '.params.' + k);
      choice(rule.params.allowedBump, at + '.params.allowedBump', [
        'patch',
        'minor',
        'major',
      ]);
    }
    if (children.length) object(rule.outcomes, at + '.outcomes', children);
    for (const child of children) {
      record(child, at + '.outcomes');
      const desc = rule.outcomes[child];
      object(desc, at + '.outcomes.' + child, ['title'], ['comment', 'facts']);
      presentation(
        { facts: rule.facts, ...desc },
        at + '.outcomes.' + child,
        builtinVars[name],
      );
    }
    presentation(rule, at, builtinVars[name]);
    return;
  }
  choice(type, at + '.type', Object.keys(primitiveKeys));
  object(
    rule,
    at,
    [...baseKeys, 'enabled', 'tier'],
    ['alert', 'comment', ...primitiveKeys[type]],
  );
  choice(rule.tier, at + '.tier', tiers);
  if ('alert' in rule) {
    object(rule.alert, at + '.alert', ['code', 'severity']);
    identifier(rule.alert.code, at + '.alert.code');
    choice(rule.alert.severity, at + '.alert.severity', severities);
  }
  for (const key of primitiveKeys[type]) {
    if (!(key in rule)) continue;
    const v = rule[key],
      w = at + '.' + key;
    if (Array.isArray(v) && !v.length && key !== 'exclude')
      fail(w, 'expected a nonempty selector');
    if (key === 'direction') choice(v, w, ['added', 'removed', 'both']);
    else if (metricKeys.includes(key)) integer(v, w);
    else if (key.endsWith('Regex')) regex(v, w);
    else if (key === 'match') choice(v, w, ['any', 'all']);
    else if (key === 'statuses')
      list(v, w, (s, p) => choice(s, p, ['A', 'M', 'D']));
    else if (key === 'publishedOnly') bool(v, w);
    else if (key === 'imports')
      list(v, w, (pattern, at) => checkGlob(pattern, at, false));
    else if (['files', 'exclude', 'dependencies'].includes(key))
      list(v, w, glob);
    else list(v, w);
  }
  const requiredSelectors = {
    manifest: ['fields', 'dependencies'],
    path: ['files'],
    diff: ['addedRegex', 'removedRegex'],
    ast: ['calls', 'imports', 'commentsRegex', 'nodeTypes'],
    stats: metricKeys,
  };
  if (requiredSelectors[type] && !requiredSelectors[type].some(k => k in rule))
    fail(at, 'missing selector');
  presentation(rule, at, primitiveVars[type]);
}
function identifier(value, where) {
  string(value, where);
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value))
    fail(where, 'expected a kebab-case identifier');
}
export function validateRules(config) {
  object(config, 'config', [
    'tiers',
    'scoring',
    'paths',
    'packages',
    'detectors',
    'alerts',
    'rules',
    'card',
  ]);
  object(config.tiers, 'tiers', tiers);
  for (const [id, t] of Object.entries(config.tiers)) {
    const at = 'tiers.' + id;
    object(t, at, [
      'label',
      'color',
      'description',
      'icon',
      'base',
      'cap',
      'comment',
    ]);
    for (const k of ['label', 'color', 'description', 'icon'])
      string(t[k], at + '.' + k);
    if (!/^[\da-f]{6}$/i.test(t.color))
      fail(at + '.color', 'expected six hex digits');
    integer(t.base, at + '.base');
    integer(t.cap, at + '.cap', t.base);
    choice(t.comment, at + '.comment', ['always', 'on-alert', 'never']);
  }
  const score = config.scoring;
  const weights = [
    'fileWeight',
    'fileCap',
    'linesPerPoint',
    'linesCap',
    'alertWeight',
  ];
  object(score, 'scoring', [...weights, 'labels']);
  for (const k of weights)
    integer(score[k], 'scoring.' + k, k === 'linesPerPoint' ? 1 : 0);
  object(score.labels, 'scoring.labels', ['base', 'files', 'lines', 'alerts']);
  for (const v of Object.values(score.labels)) string(v, 'scoring.labels');
  if (new Set(Object.values(score.labels)).size !== 4)
    fail('scoring.labels', 'expected distinct labels');
  const literals = [
    'lockfile',
    'integrationAllowlist',
    'prebundleConstant',
    'integrationRoot',
    'rootManifest',
  ];
  const patterns = [
    'controls',
    'controlExcludes',
    'excluded',
    'testRoots',
    'testFiles',
    'packageTestDirs',
    'docsRoot',
    'nonDocMarkdown',
    'changesetFiles',
    'sourceFiles',
    'packageFiles',
    'markdownFiles',
    'packages',
    'changesets',
    'packageSources',
    'publishedDirs',
    'workflows',
    'commandExcludes',
  ];
  object(config.paths, 'paths', [...literals, ...patterns, 'commandRoots']);
  function literalPath(value, where) {
    glob(value, where);
    if (/[*?{}[\]\\]|[@+!]\(/.test(value))
      fail(where, 'expected a literal path');
  }
  for (const k of literals) literalPath(config.paths[k], 'paths.' + k);
  list(config.paths.commandRoots, 'paths.commandRoots', literalPath);
  for (const k of patterns) list(config.paths[k], 'paths.' + k, glob);
  const p = config.packages;
  object(p, 'packages', [
    'coreEntries',
    'coreDependencies',
    'contractFields',
    'depGroups',
    'runtimeDepGroups',
    'rootVersionGroup',
    'implicitGroup',
    'renovate',
  ]);
  for (const k of ['coreEntries', 'coreDependencies'])
    list(p[k], 'packages.' + k, glob);
  for (const k of ['contractFields', 'depGroups', 'runtimeDepGroups'])
    list(p[k], 'packages.' + k);
  for (const k of ['rootVersionGroup', 'implicitGroup'])
    string(p[k], 'packages.' + k);
  object(p.renovate, 'packages.renovate', ['author', 'commit']);
  for (const k of ['author', 'commit'])
    regex(p.renovate[k], 'packages.renovate.' + k);
  const d = config.detectors;
  const tokens = [
    'skipMarkers',
    'dangerCalls',
    'dangerNodeTypes',
    'fsWritePrefixes',
    'fsModules',
    'childModules',
    'commandRunners',
    'mdxFenceKeywords',
    'commandTags',
  ];
  object(d, 'detectors', [
    'assertionCall',
    'dangerCommentsRegex',
    'rootVersionRegex',
    'packageCommands',
    ...tokens,
  ]);
  for (const k of tokens) list(d[k], 'detectors.' + k);
  string(d.assertionCall, 'detectors.assertionCall');
  regex(d.rootVersionRegex, 'detectors.rootVersionRegex');
  if (
    !d.packageCommands ||
    typeof d.packageCommands !== 'object' ||
    Array.isArray(d.packageCommands)
  )
    fail('detectors.packageCommands', 'expected an object');
  for (const [cmd, modes] of Object.entries(d.packageCommands)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(cmd))
      fail('detectors.packageCommands', 'invalid command name');
    const at = 'detectors.packageCommands.' + cmd;
    object(modes, at, ['package', 'directory']);
    list(modes.package, at + '.package');
    list(modes.directory, at + '.directory');
  }
  regex(d.dangerCommentsRegex, 'detectors.dangerCommentsRegex');
  object(config.alerts, 'alerts', Object.keys(alertVars));
  for (const [id, a] of Object.entries(config.alerts)) {
    const at = 'alerts.' + id;
    object(a, at, ['enabled', 'severity', 'title', 'facts'], ['comment']);
    bool(a.enabled, at + '.enabled');
    choice(a.severity, at + '.severity', severities);
    presentation(a, at, alertVars[id]);
  }
  const ids = new Set();
  list(config.rules, 'rules', (r, at) =>
    validateRule(r, at, (id, w) => {
      identifier(id, w + '.id');
      if (ids.has(id)) fail(w, `duplicate rule ID ${id}`);
      ids.add(id);
    }),
  );
  const codes = new Set(Object.keys(config.alerts));
  for (const rule of config.rules) {
    if (!rule.alert) continue;
    if (codes.has(rule.alert.code))
      fail(rule.id + '.alert.code', 'reserved or duplicate alert code');
    codes.add(rule.alert.code);
  }
  for (const id of statuses)
    if (!config.rules.some(r => r.type === 'status' && r.id === id))
      fail('rules', 'missing status ' + id);
  const c = config.card;
  object(c, 'card', [
    'marker',
    'maxFacts',
    'listLimit',
    'listOverflow',
    'listSeparator',
    'absent',
    'facts',
  ]);
  for (const k of ['marker', 'listSeparator', 'absent'])
    string(c[k], 'card.' + k);
  if (c.listSeparator.includes('`') || c.listSeparator.endsWith('\\'))
    fail('card.listSeparator', 'separator must preserve Markdown code spans');
  for (const k of ['maxFacts', 'listLimit']) integer(c[k], 'card.' + k, 1);
  template(c.listOverflow, 'card.listOverflow', ['count']);
  if (c.listOverflow.includes(':count}'))
    fail('card.listOverflow', 'expected {count}');
  facts(c.facts, 'card.facts', context);
  return config;
}

export function definition(config, id) {
  for (const rule of config.rules) {
    if (rule.id === id) return rule;
    if (rule.outcomes && Object.hasOwn(rule.outcomes, id))
      return { facts: rule.facts, comment: rule.comment, ...rule.outcomes[id] };
  }
  throw new Error(`Unknown triage rule: ${id}`);
}

function readRules(path) {
  return validateRules(JSON.parse(readFileSync(path, 'utf8')));
}
export const defaultRules = readRules(new URL('./rules.json', import.meta.url));
export function loadRules(source) {
  if (source === undefined) return defaultRules;
  if (typeof source === 'string' || source instanceof URL)
    return readRules(source);
  return validateRules(source);
}
