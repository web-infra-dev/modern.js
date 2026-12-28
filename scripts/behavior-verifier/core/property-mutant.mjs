import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { omitPropertyExpression } from './mutation-runtime.mjs';

const require = createRequire(
  new URL('../../../package.json', import.meta.url),
);
export const observeKey = 'behaviorVerifier.spread';

// Insert wrappers without replacing any original tokens. Nested spreads are
// independent sites. Copy once before observing so getters run only once.
export function instrumentSpreads(source, file) {
  if (!source.includes('...')) return;
  const { parseSync, types } = require('@babel/core');
  const ast = parseSync(source, {
    babelrc: false,
    configFile: false,
    sourceType: 'unambiguous',
    parserOpts: { plugins: ['jsx'], allowReturnOutsideFunction: true },
  });
  const edits = [];
  types.traverseFast(ast, node => {
    if (!types.isObjectExpression(node)) return;
    for (const item of node.properties) {
      if (!types.isSpreadElement(item)) continue;
      const { start, end, loc } = item.argument;
      const site = JSON.stringify([file, start, end, loc.start.line]);
      edits.push(
        [start, `globalThis[Symbol.for("${observeKey}")](${site},{...(`],
        [end, ')})'],
      );
    }
  });
  if (!edits.length) return;
  let code = '';
  let cursor = 0;
  const offsets = [];
  for (const [at, insert] of edits.sort((a, b) => a[0] - b[0])) {
    code += source.slice(cursor, at);
    offsets.push([code.length, insert.length]);
    code += insert;
    cursor = at;
  }
  code += source.slice(cursor);
  return {
    code,
    originalOffset(offset) {
      let original = offset;
      for (const [at, length] of offsets) {
        if (at >= offset) break;
        original -= Math.min(length, offset - at);
      }
      return original;
    },
  };
}

export function spreadRecorder(log) {
  const seen = new Set();
  return (site, copy) => {
    const row = JSON.stringify([site, Object.keys(copy).sort()]);
    if (!seen.has(row)) {
      seen.add(row);
      appendFileSync(log, row + '\n');
    }
    return copy;
  };
}

function readSites(dir) {
  const sites = new Map();
  for (const name of readdirSync(dir).filter(n => n.endsWith('.spreads'))) {
    for (const row of readFileSync(path.join(dir, name), 'utf8')
      .split('\n')
      .filter(Boolean)) {
      const [[file, start, end, line], keys] = JSON.parse(row);
      const id = JSON.stringify([file, start, end]);
      const site = sites.get(id) ?? { file, start, end, line, keys: new Set() };
      for (const key of keys) site.keys.add(key);
      sites.set(id, site);
    }
  }
  return sites;
}

export function discoverOmissions(onDir, offDir, { rootDir, inScope }) {
  const off = readSites(offDir);
  const result = [];
  for (const [id, site] of readSites(onDir)) {
    const other = off.get(id);
    const { file: filePath, start, end, line, keys } = site;
    if (!other || !inScope(filePath)) continue;
    for (const property of keys) {
      if (other.keys.has(property)) continue;
      const before = readFileSync(filePath, 'utf8').slice(start, end);
      result.push({
        id: `${path.relative(rootDir, filePath)}:${start}-${end}:omitProperty=${property}`,
        operator: 'omitProperty',
        targetRuntime: 'node',
        filePath,
        start,
        end,
        line,
        before,
        after: omitPropertyExpression(before, property),
        property,
      });
    }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}
