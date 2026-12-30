import {
  readFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { expect, it } from '@rstest/core';
import { loadBehaviorDoc, selectBehaviors } from './behaviors.mjs';
import {
  discoverBrowserMutants,
  discoverMutants,
} from './coverage-mutants.mjs';
import {
  instrumentSpreads,
  observeKey,
  spreadRecorder,
} from './property-mutant.mjs';
import {
  readHitCount,
  realPath,
  recordHitKey,
  wrapMutation,
} from './mutation-runtime.mjs';
import { verifyBehavior } from './pipeline.mjs';
import { formatJsonReport, formatTextReport } from './report.mjs';

const doc =
  '# feature A\n\n- 适用形态：sample\n\n## 必须做到的\n\n- one\n- two\n\n## 绝不能出现的\n\nfirst\nsecond\n';
it('preserves multiline contract text and selects a behavior by title or ID', () => {
  const { title, ...entry } = loadBehaviorDoc(doc.replaceAll('\n', '\r\n'));
  expect({ title, ...entry }).toEqual({
    title: 'feature A',
    form: 'sample',
    must: '- one\n- two',
    mustNot: 'first\nsecond',
  });
  const map = new Map([[title, { id: 'domain/example', ...entry }]]);
  for (const pattern of ['ature', 'domain/ex'])
    expect(selectBehaviors(map, { [title]: {} }, pattern)).toEqual([
      { id: 'domain/example', title, ...entry },
    ]);
  expect(() => selectBehaviors(map, {}, 'domain/ex')).toThrow(
    'Missing binding: feature A',
  );
  expect(() => selectBehaviors(map, {}, 'absent')).toThrow(
    'No matching behavior',
  );
});
it.each(['`', '~'])(
  'keeps structural-looking lines inside %s fences verbatim',
  char => {
    const open = char.repeat(4);
    const block = [
      '  ' + open + 'md',
      '# example',
      char.repeat(3),
      '## 绝不能出现的',
      char === '`' ? '~~~~' : '````',
      '- 适用形态：example',
      open + ' still code',
      '  indented  ',
      char.repeat(5) + ' ',
    ].join('\n');
    expect(loadBehaviorDoc(doc.replace('- one\n- two', block)).must).toBe(
      block,
    );
    const missing =
      doc.split('## 绝不能出现的')[0] +
      [open, '## 绝不能出现的', 'not a real section', open].join('\n');
    expect(() => loadBehaviorDoc(missing)).toThrow(
      'Missing or empty behavior section: ## 绝不能出现的',
    );
    const indentedClose =
      doc.split('## 绝不能出现的')[0] +
      [
        open + 'text',
        '    ' + open,
        '## 绝不能出现的',
        'still inside fence',
        open,
      ].join('\n');
    expect(() => loadBehaviorDoc(indentedClose)).toThrow(
      'Missing or empty behavior section: ## 绝不能出现的',
    );
    const indentedHeading =
      doc.split('## 绝不能出现的')[0] +
      ['    ## 绝不能出现的', 'indented text'].join('\n');
    expect(() => loadBehaviorDoc(indentedHeading)).toThrow(
      'Missing or empty behavior section: ## 绝不能出现的',
    );
  },
);
it.each([
  ['missing title', doc.replace('# feature A', '')],
  ['indented title', '    ' + doc],
  ['empty title', doc.replace('feature A', ' ')],
  ['missing form', doc.replace('- 适用形态：sample', '')],
  [
    'indented form',
    doc.replace('- 适用形态：sample', '    - 适用形态：sample'),
  ],
  ['empty form', doc.replace('：sample', '：  ')],
  ['duplicate form', doc + '- 适用形态：other'],
  ['missing section', doc.split('## 绝不能出现的')[0]],
  ['empty section', doc.replace('- one\n- two', '  ')],
  ['duplicate section', doc + '## 必须做到的\nmore'],
  ['duplicate title', doc + '# another title'],
  ['unknown section', doc + '## other\nmore'],
  ['unexpected preamble', doc.replace('：sample', '：sample\nother')],
])('rejects a behavior document with %s', (_label, text) => {
  expect(() => loadBehaviorDoc(text)).toThrow();
});

function temporary(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'verifier-core-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function scriptCoverage(file, source, counts) {
  const ranges = counts.map(([text, count]) => ({
    startOffset: source.indexOf(text),
    endOffset: source.indexOf(text) + text.length,
    count,
  }));
  return { url: pathToFileURL(file).href, functions: [{ ranges }] };
}
it('discovers spread omissions alongside branches at original offsets', () =>
  temporary(rootDir => {
    const source =
      'const a = {...config.tools}; const b = {...config.tools}; if (flag) run();';
    const file = path.join(rootDir, 'input.js');
    writeFileSync(file, source);
    const { code, originalOffset } = instrumentSpreads(source, file);
    expect(originalOffset(code.indexOf('behaviorVerifier.spread'))).toBe(
      source.indexOf('config.tools'),
    );
    let reads = 0;
    const symbol = Symbol('preserved');
    const tools = {
      get feature() {
        reads++;
        return true;
      },
      common: 1,
      [symbol]: 2,
    };
    for (const mode of ['on', 'off']) {
      const dir = path.join(rootDir, mode);
      mkdirSync(dir);
      const record = spreadRecorder(path.join(dir, 'worker.spreads'));
      const execute = value =>
        runInNewContext(code + ' [a,b]', {
          config: { tools: value },
          flag: false,
          [Symbol.for(observeKey)]: record,
        });
      execute(null);
      execute({ common: 0 });
      execute({ common: 1 });
      const [copy] = execute(mode === 'on' ? tools : { offOnly: true });
      if (mode === 'on') {
        expect(copy[symbol]).toBe(2);
        expect(copy.feature).toBe(true);
      }
      expect(
        readFileSync(path.join(dir, 'worker.spreads'), 'utf8')
          .trim()
          .split('\n'),
      ).toHaveLength(6);
      if (mode === 'on') record([file, 0, 1, 1], { unpaired: true });
      writeFileSync(
        path.join(dir, 'coverage.json'),
        JSON.stringify({
          result: [
            scriptCoverage(file, code, [
              [code, 1],
              ['run();', mode === 'on' ? 1 : 0],
            ]),
          ],
        }),
      );
    }
    expect(reads).toBe(2);
    expect(
      discoverMutants(path.join(rootDir, 'on'), path.join(rootDir, 'off'), {
        rootDir,
        inScope: () => false,
      }),
    ).toEqual([]);
    const [branch, first, second, ...rest] = discoverMutants(
      path.join(rootDir, 'on'),
      path.join(rootDir, 'off'),
      { rootDir, inScope: () => true },
    );
    expect(branch).toMatchObject({
      operator: 'FlipCondition',
      before: 'flag',
      start: source.indexOf('flag'),
    });
    expect(rest).toEqual([]);
    expect(first).toMatchObject({
      operator: 'omitProperty',
      property: 'feature',
      before: 'config.tools',
      start: source.indexOf('config.tools'),
    });
    expect(second.start).toBe(source.lastIndexOf('config.tools'));
    let hits = 0;
    const run = value =>
      runInNewContext(wrapMutation(source, first) + ' [a,b]', {
        config: { tools: value },
        flag: false,
        [Symbol.for(recordHitKey)]: () => hits++,
      });
    const [a, b] = run(tools);
    expect({ ...a }).toEqual({ common: 1, [symbol]: 2 });
    expect(b.feature).toBe(true);
    expect(reads).toBe(4);
    run(null);
    run(Object.create({ feature: true }));
    expect(hits).toBe(1);
  }));

it('observes nested object spreads without instrumenting arrays or rest bindings', () => {
  expect(
    instrumentSpreads(
      'const {...rest} = {...input}; [...rest]',
      'file',
    ).code.match(/behaviorVerifier.spread/g),
  ).toHaveLength(1);
  expect(
    instrumentSpreads('const {...rest} = input; [...rest]', 'file'),
  ).toBeUndefined();
  expect(instrumentSpreads('const value = 1;', 'file')).toBeUndefined();
  const { code } = instrumentSpreads('({...{...input}})', 'file');
  const sites = [];
  const value = runInNewContext(code, {
    input: { a: 1 },
    [Symbol.for(observeKey)]: (site, copy) => {
      sites.push(site);
      return copy;
    },
  });
  expect({ ...value }).toEqual({ a: 1 });
  expect(sites).toEqual([
    ['file', 9, 14, 1],
    ['file', 5, 15, 1],
  ]);
});

function mappedEntry(file, source, counts) {
  const text = '/* generated */' + source;
  return {
    text,
    map: {
      version: 3,
      names: [],
      sources: [file],
      sourcesContent: [source],
      mappings: [
        counts.map(([part]) => [
          text.indexOf(part),
          0,
          0,
          source.indexOf(part),
        ]),
      ],
    },
    rawScriptCoverage: scriptCoverage('bundle.js', text, counts),
  };
}
function nodeDiff(
  source,
  on,
  off,
  predicate = () => true,
  bundles = () => ({}),
) {
  return temporary(rootDir => {
    const file = path.join(rootDir, 'input.js');
    writeFileSync(file, source);
    for (const [mode, counts] of [
      ['on', on],
      ['off', off],
    ]) {
      mkdirSync(path.join(rootDir, mode));
      writeFileSync(
        path.join(rootDir, mode, 'v8.json'),
        JSON.stringify({ result: [scriptCoverage(file, source, counts)] }),
      );
    }
    return discoverMutants(
      path.join(rootDir, 'on'),
      path.join(rootDir, 'off'),
      { rootDir, inScope: predicate, ...bundles(rootDir, file) },
    );
  });
}
it('uses ON-only, OFF-only and count-only V8 evidence with caller-defined scope', () => {
  const src = 'if (enabled) run();';
  expect(nodeDiff(src, [['run();', 1]], [])).toMatchObject([
    { operator: 'FlipCondition', before: 'enabled', after: 'false' },
  ]);
  expect(
    nodeDiff(
      src,
      [
        [src, 1],
        ['run();', 0],
      ],
      [[src, 1]],
    ),
  ).toMatchObject([{ operator: 'FlipCondition', after: 'true' }]);
  expect(
    nodeDiff(
      'a ?? b',
      [
        ['a ?? b', 1],
        ['b', 0],
      ],
      [['a ?? b', 1]],
    ),
  ).toMatchObject([{ operator: 'FallbackOnly', offOnly: true }]);
  expect(nodeDiff(src, [[src, 2]], [[src, 1]])).toMatchObject([
    { operator: 'FlipCondition', after: 'false' },
  ]);
  expect(nodeDiff(src, [[src, 1]], [], file => file.endsWith('.ts'))).toEqual(
    [],
  );
});
it('targets the right-hand && evaluation, falling back to skipping a call only without branches', () => {
  expect(nodeDiff('enabled && run()', [['run()', 1]], [])).toMatchObject([
    { operator: 'ShortCircuitFalse', after: 'false' },
  ]);
  expect(nodeDiff('first()\nsecond()', [['second()', 1]], [])).toMatchObject([
    { operator: 'SkipStatement', before: 'second()', statementBoundary: true },
  ]);
});
it.each([
  ['onOnly', 1, 0, 'false'],
  ['offOnly', 0, 1, 'true'],
])(
  'prefers a mapped %s branch over direct statement and count fallbacks',
  (_kind, on, off, after) => {
    const noise = 'touch(); if (unrelated) count();';
    const src = 'if (feature) deliver();';
    const entry = count =>
      mappedEntry('mapped.js', src, [
        ['feature', 1],
        ['deliver()', count],
      ]);
    const candidates = nodeDiff(
      noise,
      [
        ['touch()', 1],
        ['count()', 2],
      ],
      [['count()', 1]],
      undefined,
      root => {
        writeFileSync(path.join(root, 'mapped.js'), src);
        return { bundledOn: [entry(on)], bundledOff: [entry(off)] };
      },
    );
    expect(candidates).toMatchObject([
      {
        operator: 'FlipCondition',
        before: 'feature',
        after,
        targetRuntime: 'node',
      },
    ]);
  },
);
it.each(['browser', 'node'])(
  'keeps real %s mutations alongside oversized virtual sources',
  runtime =>
    temporary(rootDir => {
      const source = 'if (enabled) run();';
      writeFileSync(path.join(rootDir, 'entry.js'), source);
      const entry = mappedEntry('entry.js', source, [['run()', 1]]);
      entry.map.sources.push('x'.repeat(8192) + '.js');
      entry.map.sourcesContent.push('virtual()');
      const inScope = name => realPath(name).endsWith('.js');
      const on = path.join(rootDir, 'on');
      const off = path.join(rootDir, 'off');
      mkdirSync(on);
      mkdirSync(off);
      const mutations =
        runtime === 'browser'
          ? discoverBrowserMutants([entry], [], { rootDir, inScope })
          : discoverMutants(on, off, { rootDir, inScope, bundledOn: [entry] });
      expect(mutations).toMatchObject([
        {
          operator: 'FlipCondition',
          before: 'enabled',
          targetRuntime: runtime,
        },
      ]);
    }),
);

it.each([0, 1])(
  'merges direct and mapped predicates without duplicate IDs (OFF count %i)',
  off => {
    const src = 'if (a) one(); if (b) two(); if (c) three();';
    const counts = (calls, count) => calls.map(call => [call, count]);
    const direct = ['one()', 'two()'];
    const mapped = ['two()', 'three()'];
    const candidates = nodeDiff(
      src,
      counts(direct, 2),
      counts(direct, off),
      file => path.basename(file) === 'input.js',
      (root, file) => {
        const alias = path.join(root, 'linked.js');
        symlinkSync(file, alias);
        return {
          bundledOn: [mappedEntry(alias, src, counts(mapped, 2))],
          bundledOff: [mappedEntry(alias, src, counts(mapped, off))],
        };
      },
    );
    expect(candidates.map(m => m.before)).toEqual(['a', 'b', 'c']);
    expect(new Set(candidates.map(m => m.id)).size).toBe(3);
  },
);
it('attributes a browser point inside an ON-only source to the inner branch, not its enclosing conditional', () =>
  temporary(rootDir => {
    const text = 'if (outer) { if (inner) perform(); }';
    const file = path.join(rootDir, 'entry.js');
    writeFileSync(file, text);
    const offset = text.indexOf('perform') + 2;
    const entry = {
      text,
      map: {
        version: 3,
        sources: ['entry.js'],
        names: [],
        sourcesContent: [text],
        mappings: [[[0, 0, 0, offset]]],
      },
      rawScriptCoverage: {
        functions: [
          { ranges: [{ startOffset: 0, endOffset: text.length, count: 1 }] },
        ],
      },
    };
    expect(
      discoverBrowserMutants([entry], [], {
        rootDir,
        inScope: f => f === file,
      }),
    ).toMatchObject([
      {
        operator: 'FlipCondition',
        before: 'inner',
        after: 'false',
        targetRuntime: 'browser',
      },
    ]);
  }));

it.each([
  ['FlipCondition', 'if (yes) return 1; return 0', 'yes', 'false', 0],
  ['TernaryAlternateOnly', 'return yes ? 1 : 2', 'yes ? 1 : 2', '2', 2],
  [
    'TernaryConsequentOnly',
    'return (yes ? {n:1} : {}).n',
    'yes ? {n:1} : {}',
    '({n:1})',
    1,
  ],
  ['FallbackOnly', 'return 1 || 2', '1 || 2', '2', 2],
  ['ShortCircuitFalse', 'return yes && 1', 'yes && 1', 'false', false],
  [
    'RemoveAwait',
    'return await Promise.resolve(3)',
    'await Promise.resolve(3)',
    'Promise.resolve(3)',
    3,
  ],
  ['SkipStatement', 'let x = 1\nmissing()\nreturn x', 'missing()', 'void 0', 1],
])(
  'wraps %s as a valid expression without changing replacement semantics',
  async (operator, body, before, after, value) => {
    const source = `(async function (yes) { ${body} })(true)`;
    const start = source.lastIndexOf(before);
    const result = wrapMutation(source, {
      operator,
      start,
      end: start + before.length,
      before,
      after,
      statementBoundary: operator === 'SkipStatement',
    });
    expect(await runInNewContext(result)).toBe(value);
  },
);
it('sums partial hit batches and rejects malformed evidence', () =>
  temporary(root => {
    const file = path.join(root, 'hits');
    expect(readHitCount(file, 'id')).toBe(0);
    writeFileSync(file, '1\n256\n4\n');
    expect(readHitCount(file, 'id')).toBe(261);
    writeFileSync(file, '1\n4oops\n');
    expect(() => readHitCount(file, 'id')).toThrow(/Invalid hit delta/);
  }));

const behavior = { title: 'feature', must: 'yes', mustNot: 'no' };
const binding = { control: { type: 'replace' }, matrix: [{ name: 'variant' }] };
const mutants = [0, 1, 2].map(i => ({
  id: `m${i}`,
  filePath: 'subject.js',
  operator: 'FlipCondition',
  before: 'x',
  after: 'false',
  line: i + 1,
}));
function fake(overrides = {}) {
  return {
    getTargetLabel: () => 'contract',
    formatTargetFile: f => f,
    validateBinding() {},
    inspectTest: () => [],
    prepare: dir => ({ dir }),
    resetWorkspace() {},
    runGuarded: () => ({ detail: 'guard passed' }),
    applyMatrixVariant() {},
    createControl: (_ctx, { control: { type } }) => ({
      type,
      supportsOffGate: type === 'replace',
      supportsMutation: type !== 'none',
      setMode() {},
      runOff: () => ({ failed: 1 }),
    }),
    discoverMutants: () => mutants,
    runMutant: () => ({ loaded: true, hitCount: 1, failed: 1 }),
    ...overrides,
  };
}
const run = (overrides, b = binding) =>
  verifyBehavior('slot', behavior, b, fake(overrides), { concurrency: 2 });
it('runs six gates, preserves discovery order across workers, and reports execution evidence', async () => {
  let release;
  const secondFinished = new Promise(resolve => {
    release = resolve;
  });
  const slots = new Set();
  const finished = [];
  const result = await run({
    runTimingPerturbation(_ctx, _binding, baseline) {
      expect(baseline.detail).toBe('guard passed');
      return { detail: 'timing passed' };
    },
    async runMutant(slot, _b, _m, i) {
      slots.add(slot);
      if (i === 0) await secondFinished;
      if (i === 1) release();
      finished.push(i);
      return {
        loaded: true,
        hitCount: i === 2 ? 0 : 5,
        failed: i === 1 ? 0 : 1,
      };
    },
  });
  expect(result.gates.map(g => g.status)).toEqual(Array(6).fill('PASS'));
  expect(slots.size).toBe(2);
  expect(finished[0]).toBe(1);
  expect(result.mutants.map(m => [m.mutantId, m.status])).toEqual([
    ['m0', 'killed'],
    ['m1', 'survived'],
    ['m2', 'not_executed'],
  ]);
  expect(result.survivedMutants[0].code).toBe('MUTANT_SURVIVED');
  expect(result.notExecutedMutants[0].code).toBe('MUTANT_NOT_EXECUTED');
  expect(JSON.parse(formatJsonReport([result]))).toEqual({
    ok: true,
    results: [result],
  });
  expect(formatTextReport(result)).toContain('1/3 killed');
});
it.each([
  ['none', 'SKIP'],
  ['routeDiff', 'PASS'],
])('respects %s control capabilities', async (type, g4) => {
  const r = await run({}, { control: { type } });
  expect(r.gates.map(g => g.status)).toEqual([
    'PASS',
    'PASS',
    'SKIP',
    g4,
    'SKIP',
    'SKIP',
  ]);
});
it.each([
  [
    1,
    'INTERNAL_COUPLING',
    {
      inspectTest: () => [
        { code: 'INTERNAL_COUPLING', line: 1, rule: 'import' },
      ],
    },
  ],
  [
    2,
    'BASELINE_FAILED',
    {
      runGuarded() {
        throw new Error('baseline');
      },
    },
  ],
  [
    3,
    'CONTROL_OFF_PASSED',
    {
      createControl: () => ({
        supportsOffGate: true,
        setMode() {},
        runOff: () => ({ failed: 0 }),
      }),
    },
  ],
  [
    4,
    'MUTATION_RUN_FAILED',
    { runMutant: () => ({ loaded: false, failed: 1, hitCount: 1 }) },
  ],
  [
    4,
    'NO_MUTANT_KILLED',
    { runMutant: () => ({ loaded: true, failed: 1, hitCount: 0 }) },
  ],
  [
    5,
    'MATRIX_VARIANT_FAILED',
    {
      applyMatrixVariant() {
        throw new Error('bad config');
      },
    },
  ],
  [
    6,
    'TIMING_PERTURBATION_FAILED',
    {
      runTimingPerturbation() {
        throw new Error('slow run failed');
      },
    },
  ],
])('stops at Gate %i with %s', async (gate, code, overrides) => {
  const r = await run(overrides);
  expect(r.ok).toBe(false);
  expect(r.gates).toHaveLength(gate);
  expect(r.gates.at(-1).status).toBe('FAIL');
  expect(r.failure).toMatchObject({ code, gate: r.gates.at(-1).gate });
  expect(formatTextReport(r)).toContain(code);
  expect(JSON.parse(formatJsonReport([r])).ok).toBe(false);
});

it('reports an adapter timing skip', async () => {
  const result = await run({
    runTimingPerturbation: () => ({ skipped: true, detail: 'unused' }),
  });
  expect(result.gates.at(-1)).toMatchObject({
    gate: 'gate6-timing-perturbation',
    status: 'SKIP',
    detail: 'unused',
  });
});
