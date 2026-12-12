import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { defaultRules, matches } from './rules.mjs';

const { parseSync, types } = createRequire(import.meta.url)('@babel/core');

const parse = (code, path) =>
  parseSync(code, {
    filename: path,
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
    parserOpts: {
      plugins: [
        'decorators-legacy',
        'typescript',
        ...(/\.[jt]sx?$/.test(path) && !path.endsWith('.ts') ? ['jsx'] : []),
      ],
    },
  });
const touches = (ranges, start, end = start) =>
  ranges.some(([a, b]) => a <= end && start <= b);

export function prebundled(text) {
  const names = new Set();
  types.traverseFast(parse(text, 'constant.ts'), n => {
    if (
      n.type !== 'ObjectProperty' ||
      n.key.name !== 'dependencies' ||
      n.value.type !== 'ArrayExpression'
    )
      return;
    for (const item of n.value.elements) {
      const name =
        item?.value ??
        item?.properties?.find(p => p.key?.name === 'name')?.value?.value;
      if (typeof name === 'string') names.add(name);
    }
  });
  return names;
}

const literal = n => (n?.type === 'StringLiteral' ? n.value : undefined);
const required = n =>
  n?.type === 'CallExpression' && n.callee.name === 'require'
    ? literal(n.arguments[0])
    : undefined;
const property = n => (n?.computed ? literal(n.property) : n?.property?.name);
// Keep blob line numbers for literal commands in executable positions.
export function commandLiterals(text, path, config = defaultRules) {
  const result = [];
  if (matches(path, config.paths.packageFiles)) {
    try {
      JSON.parse(text);
    } catch {
      return result;
    }
    const object = parse(`(${text})`, 'manifest.js').program.body[0].expression;
    const scripts = object.properties?.find(
      p => p.key.value === 'scripts',
    )?.value;
    for (const p of scripts?.properties ?? [])
      if (literal(p.value))
        result.push({ cmd: p.value.value, line: p.value.loc.start.line });
  } else {
    const string = n =>
      literal(n) ??
      (n?.type === 'TemplateLiteral' && !n.expressions.length
        ? n.quasis[0].value.cooked
        : undefined);
    types.traverseFast(parse(text, path), n => {
      let value;
      if (
        n.type === 'CallExpression' &&
        config.detectors.commandRunners.includes(
          n.callee.name ?? property(n.callee),
        )
      )
        value = n.arguments[0];
      if (
        n.type === 'TaggedTemplateExpression' &&
        config.detectors.commandTags.includes(n.tag.name)
      )
        value = n.quasi;
      const cmd = string(value);
      if (cmd) result.push({ cmd, line: value.loc.start.line });
    });
  }
  return result;
}
export function inspectCode(text, path, ranges, config = defaultRules) {
  const detectors = config.detectors;
  const fsModule = name => detectors.fsModules.includes(name);
  const childModule = name => detectors.childModules.includes(name);
  const writeOp = name =>
    detectors.fsWritePrefixes.some(prefix => name?.startsWith(prefix));
  const dangerComment = new RegExp(detectors.dangerCommentsRegex);
  const ast = parse(text, path),
    assertions = new Set(),
    skips = [],
    dangers = [],
    imports = [],
    symbols = [],
    typeSymbols = [];
  const fsNames = new Set(detectors.fsModules),
    methods = new Set(),
    childNames = new Set(),
    childCalls = new Set(),
    assertionCalls = [];
  const changed = n => touches(ranges, n.loc.start.line, n.loc.end.line);
  types.traverseFast(ast, n => {
    const source = literal(n.source) ?? required(n.init);
    if (childModule(source)) {
      if (n.id?.name) childNames.add(n.id.name);
      for (const s of n.specifiers ?? [])
        (s.type === 'ImportSpecifier' ? childCalls : childNames).add(
          s.local.name,
        );
      for (const p of n.id?.properties ?? []) childCalls.add(p.value.name);
    }
    if (!fsModule(source)) return;
    for (const s of n.specifiers ?? []) {
      if (s.type !== 'ImportSpecifier' || s.imported.name === 'promises')
        fsNames.add(s.local.name);
      if (writeOp(s.imported?.name)) methods.add(s.local.name);
    }
    if (n.id?.name) fsNames.add(n.id.name);
    for (const p of n.id?.properties ?? [])
      if (writeOp(p.key?.name)) methods.add(p.value.name);
  });
  function fromFs(n) {
    return (
      fsNames.has(n?.name) ||
      fsModule(required(n)) ||
      (property(n) === 'promises' && fromFs(n.object))
    );
  }
  types.traverseFast(ast, n => {
    if (
      n.type === 'ImportDeclaration' &&
      n.importKind !== 'type' &&
      (!n.specifiers.length || n.specifiers.some(s => s.importKind !== 'type'))
    )
      imports.push(literal(n.source));
    const module = required(n);
    if (module) imports.push(module);
    if (!changed(n)) return;
    if (
      n.type === 'CallExpression' &&
      n.callee.name === detectors.assertionCall &&
      touches(ranges, n.callee.loc.start.line)
    ) {
      assertions.add(n.callee.loc.start.line);
      assertionCalls.push(text.slice(n.start, n.end).replace(/\s+/g, ''));
    }
    if (['MemberExpression', 'OptionalMemberExpression'].includes(n.type)) {
      const key = property(n);
      if (detectors.skipMarkers.includes(key) && changed(n.property))
        skips.push(key);
      if (writeOp(key) && fromFs(n.object)) dangers.push(`fs.${key}`);
    }
    if (detectors.dangerNodeTypes.includes(n.type))
      dangers.push(n.type === 'TSAnyKeyword' ? 'any' : n.type);
    if (n.type === 'StringLiteral' && childModule(n.value))
      dangers.push('child_process');
    if (
      ['CallExpression', 'NewExpression', 'OptionalCallExpression'].includes(
        n.type,
      )
    ) {
      const name = n.callee.name ?? property(n.callee);
      if (detectors.dangerCalls.includes(name) || methods.has(name))
        dangers.push(name);
      if (
        childNames.has(n.callee.object?.name) ||
        childModule(required(n.callee.object)) ||
        childCalls.has(name)
      )
        dangers.push(`child_process.${name}`);
    }
  });
  for (const c of ast.comments ?? [])
    if (changed(c) && dangerComment.test(c.value)) dangers.push(c.value.trim());
  for (const top of ast.program.body) {
    const n = top.declaration ?? top;
    for (const sym of n.declarations ?? [n]) {
      if (!sym.id?.name || !changed(sym)) continue;
      const symbol = { name: sym.id.name, line: sym.id.loc.start.line };
      if (
        n.declare ||
        types.isTSTypeAliasDeclaration(sym) ||
        types.isTSInterfaceDeclaration(sym) ||
        types.isTSDeclareFunction(sym)
      )
        typeSymbols.push({ ...symbol, typeOnly: true });
      else symbols.push(symbol);
    }
  }
  return {
    assertions: assertions.size,
    assertionCalls,
    skips,
    dangers,
    imports,
    symbols: [...symbols, ...typeSymbols],
  };
}

export function introduced(before, after, key = value => value) {
  const counts = new Map();
  for (const item of before) {
    const v = key(item);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return after.filter(item => {
    const v = key(item);
    const n = counts.get(v) ?? 0;
    counts.set(v, n - 1);
    return n <= 0;
  });
}

export function publicEntries(manifest, rel) {
  const matches = target => {
    if (typeof target === 'string')
      return posix.matchesGlob(rel, target.replace(/^\.\//, ''));
    return Object.values(target ?? {}).some(matches);
  };
  const entries = [];
  const exp = manifest.exports;
  if (Object.keys(exp ?? {}).some(k => k.startsWith('.'))) {
    for (const [key, value] of Object.entries(exp))
      if (matches(value)) entries.push(key);
  } else if (matches(exp)) entries.push('.');
  if (matches(manifest.main)) entries.push('.');
  return [...new Set(entries)];
}

// Mark executable/ambiguous lines in the entire blob, not just in the patch.
// Markdown inline code and balanced fences are display text. A multiline JS
// construct stays active across hunk boundaries.
function activeLines(text, keywords) {
  let fence = '',
    braces = 0,
    tag = false,
    quote = '',
    executableFence = false,
    esm = false,
    front = false;
  return text.split('\n').map((raw, i) => {
    const line = raw.trim();
    if (i === 0 && line === '---') front = true;
    if (front) {
      if (i > 0 && line === '---') front = false;
      return true;
    }
    if (fence) {
      if (line.startsWith(fence) && [...line].every(c => c === fence[0]))
        fence = '';
      return executableFence;
    }
    if (!braces && !tag && !esm) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
      if (open) {
        fence = open[1];
        executableFence = (raw.slice(open[0].length).match(/\w+/g) ?? []).some(
          word => keywords.includes(word),
        );
        return executableFence;
      }
    }
    const code = raw.replace(/(`+)(.*?)\1/g, '').replace(/\\[{}<>]/g, '');
    const wasActive = braces > 0 || tag || esm;
    if (/^\s*(?:import|export)\b/.test(code)) esm = true;
    const jsx = /<\/?[A-Za-z][\w.:-]*\b|<>|<\/>/.test(code);
    for (let j = 0; j < code.length; j++) {
      const c = code[j];
      if (quote) {
        if (c === '\\') j++;
        else if (c === quote) quote = '';
        continue;
      }
      if ((tag || braces || esm) && ['"', "'", '`'].includes(c)) {
        quote = c;
        continue;
      }
      if (c === '<' && /^<\/?(?:[A-Za-z]|>)/.test(code.slice(j))) tag = true;
      if (c === '>' && !braces) tag = false;
      if (c === '{' || (esm && (c === '(' || c === '['))) braces++;
      if (c === '}' || (esm && (c === ')' || c === ']')))
        braces = Math.max(0, braces - 1);
    }
    const active = wasActive || esm || jsx || /[{}]/.test(code);
    if (
      esm &&
      !braces &&
      (/;\s*$/.test(code) || /^\s*$/.test(code) || /['"]\s*$/.test(code))
    )
      esm = false;
    return active;
  });
}
export function proseOnly(before, after, ranges, config = defaultRules) {
  const unchanged = [];
  for (const [text, side] of [
    [before, 'before'],
    [after, 'after'],
  ]) {
    const rest = [],
      lines = text.split('\n');
    for (const [i, active] of activeLines(
      text,
      config.detectors.mdxFenceKeywords,
    ).entries()) {
      if (touches(ranges[side], i + 1)) {
        if (active) return false;
      } else if (active) rest.push(lines[i]);
    }
    unchanged.push(rest);
  }
  return JSON.stringify(unchanged[0]) === JSON.stringify(unchanged[1]);
}

// Babel's syntax fields preserve literal values and omit comments, locations and raw formatting.
function fingerprint(node) {
  return JSON.stringify(node, (_key, value) => {
    const fields = types.NODE_FIELDS[value?.type];
    if (!fields) return value;
    return Object.fromEntries(
      ['type', ...Object.keys(fields)].map(key => [key, value[key]]),
    );
  });
}

// Retain the full span so whole-file counts and hunk evidence share one parse.
export function astMatches(text, path, rule) {
  const ast = parse(text, path);
  const hits = [];
  function record(node, symbol, syntax = node) {
    hits.push({
      start: node.loc.start.line,
      end: node.loc.end.line,
      symbol,
      fingerprint: fingerprint(syntax),
    });
  }
  function calleeName(node) {
    if (node?.name) return node.name;
    const parent = node?.object && calleeName(node.object);
    const key = property(node);
    return parent && key ? `${parent}.${key}` : key;
  }
  types.traverseFast(ast, node => {
    if (rule.nodeTypes?.includes(node.type)) record(node, node.type);
    if (
      node.type === 'CallExpression' ||
      node.type === 'OptionalCallExpression'
    ) {
      const full = calleeName(node.callee);
      const name = node.callee.name ?? property(node.callee);
      const hit = rule.calls?.find(call => call === full || call === name);
      if (hit) record(node.callee, hit, node);
    }
    const source =
      node.source ??
      (required(node) || node.callee?.type === 'Import'
        ? node.arguments[0]
        : undefined);
    const id = literal(source);
    if (id && rule.imports && matches(id, rule.imports)) record(source, id);
  });
  if (rule.commentsRegex !== undefined) {
    const pattern = new RegExp(rule.commentsRegex, 'g');
    for (const comment of ast.comments ?? []) {
      for (const hit of comment.value.matchAll(pattern)) {
        const start =
          comment.loc.start.line +
          comment.value.slice(0, hit.index).split('\n').length -
          1;
        const end = start + hit[0].split('\n').length - 1;
        hits.push({ start, end, symbol: hit[0], fingerprint: hit[0] });
      }
    }
  }
  return hits;
}
