import { posix } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { git } from './git.mjs';
import { commandLiterals, jsFile, prebundled } from './source.mjs';

export const allowlist = 'scripts/test-governance/integration-allowlist.json';
const prebundle = 'scripts/prebundle/src/constant.ts';
const contractFields = [
  'exports',
  'main',
  'module',
  'types',
  'bin',
  'files',
  'scripts',
];
const depGroups = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
  'devDependencies',
];
const unionKeys = (a, b) =>
  new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
export function allowlistDelta(a, b) {
  const old = a ? JSON.parse(a) : [],
    next = b ? JSON.parse(b) : [];
  if (
    ![old, next].every(
      v =>
        Array.isArray(v) &&
        v.every(k => typeof k === 'string') &&
        new Set(v).size === v.length,
    )
  )
    throw new Error('集成目录清单格式错误');
  const removed = old.filter(k => !next.includes(k));
  return {
    removed,
    only: Boolean(
      a &&
      b &&
      removed.length &&
      equal(
        old.filter(k => next.includes(k)),
        next,
      ),
    ),
  };
}
export function controlPath(path, onlyRemoval) {
  return (
    /^\.github\/workflows\/|^\.github\/renovate\.json5$|^\.release\/|^packages\/.*\/compiled\/|^(?:pnpm-workspace\.yaml|nx\.json|(?:rstack|rstest)\.config\.[^/]+|tsconfig[^/]*\.json|\.npmrc|\.changeset\/config\.json|biome\.json|\.prettierrc|\.prettierignore)$/.test(
      path,
    ) ||
    (path.startsWith('scripts/') &&
      !path.endsWith('.md') &&
      !(path === allowlist && onlyRemoval))
  );
}

function rootContractChanges(before, after) {
  const fields = [...unionKeys(before, after)].filter(
    key => key !== 'devDependencies' && !equal(before[key], after[key]),
  );
  const previous = before.devDependencies ?? {};
  const next = after.devDependencies ?? {};
  const versionRange = /^(?:workspace:)?[~^<>=\s]*v?\d[\w.\s+|~^<>=-]*$/;
  const versionOnly = [...unionKeys(previous, next)].every(
    name =>
      previous[name] === next[name] ||
      [previous[name], next[name]].every(
        v => typeof v === 'string' && versionRange.test(v),
      ),
  );
  if (
    !versionOnly ||
    !equal(Object.keys(previous).sort(), Object.keys(next).sort()) ||
    Object.hasOwn(before, 'devDependencies') !==
      Object.hasOwn(after, 'devDependencies')
  )
    fields.push('devDependencies');
  return fields;
}

export function manifestDelta(base, head, files) {
  const preset = new Set([
    ...prebundled(base.read(prebundle)),
    ...prebundled(head.read(prebundle)),
  ]);
  const isCore = name =>
    preset.has(name) ||
    /^(?:webpack|rspress|react|react-dom|rstest|storybook|typescript|terser|@tailwindcss\/node)$|^@(?:rsbuild|rspack|rspress|rslib|swc|rstest|rsdoctor|storybook)\//.test(
      name,
    );
  const targets = new Set(),
    targetDirs = new Set(),
    contracts = [],
    missing = [],
    invalid = [];
  for (const { path } of files.filter(
    f => posix.basename(f.path) === 'package.json',
  )) {
    const dir = posix.dirname(path);
    let a, b;
    try {
      a = base.manifest(dir) ?? {};
      b = head.manifest(dir) ?? {};
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      invalid.push(path);
      continue;
    }
    if (path === 'package.json') {
      const keys = rootContractChanges(a, b);
      if (keys.length) contracts.push(`${path}：${keys.join('、')}`);
    } else if (base.published(dir) || head.published(dir)) {
      const changed = contractFields.filter(k =>
        k === 'exports'
          ? JSON.stringify(a[k]) !== JSON.stringify(b[k])
          : !equal(a[k], b[k]),
      );
      if (changed.length) contracts.push(`${path}：${changed.join('、')}`);
    }
    for (const key of Object.keys(a.scripts ?? {}))
      if (!Object.hasOwn(b.scripts ?? {}, key))
        missing.push({ dir, pkg: a.name, key });
    for (const group of depGroups)
      for (const name of unionKeys(a[group], b[group])) {
        if (equal(a[group]?.[name], b[group]?.[name])) continue;
        targetDirs.add(dir);
        targets.add(name);
      }
  }
  const checkDrift = targets.size > 0 && ![...targets].some(isCore);
  const implicitPackage = dir =>
    (base.published(dir) || head.published(dir)) &&
    equal(base.manifest(dir)?.dependencies, head.manifest(dir)?.dependencies);
  return {
    targets,
    targetDirs,
    isCore,
    checkDrift,
    contracts,
    missing,
    implicitPackage,
    invalid,
  };
}

export function scriptCalls(line, file, missing) {
  const matches = [];
  const commands = [[]];
  const cwd =
    posix.basename(file) === 'package.json' ? posix.dirname(file) : '.';
  // Keep quoted words together. In particular, echoing a command is not a call.
  for (const [word] of line.matchAll(
    /"(?:\\.|[^"\\])*"|'[^']*'|&&|\|\||[;&|]|[^\s"';&|]+/g,
  )) {
    if (word.startsWith('#')) break;
    if (/^[;&|]+$/.test(word)) commands.push([]);
    else commands.at(-1).push(word.replace(/^(['"])(.*)\1$/, '$2'));
  }
  for (const words of commands) {
    while (/^(?:\w+=|(?:exec|then|do|if|env)$)/.test(words[0])) words.shift();
    const [bin, mode, selector, run, key] = words;
    if (
      !(bin === 'pnpm' && ['--filter', '--dir', '-C'].includes(mode)) &&
      !(bin === 'yarn' && mode === 'workspace')
    )
      continue;
    if (!selector) continue;
    for (const item of missing) {
      if (item.key !== (run === 'run' ? key : run)) continue;
      if (
        mode === '-C' || mode === '--dir'
          ? posix.join(cwd, selector).replace(/\/$/, '') === item.dir
          : selector === item.pkg
      )
        matches.push(item);
    }
  }
  return matches;
}

export function brokenScripts(head, missing) {
  if (!missing.length) return [];
  let candidates;
  try {
    candidates = git(
      'grep',
      '-Ilz',
      '-E',
      '(pnpm|yarn)[[:space:]]',
      head.rev,
      '--',
      '.github/workflows',
      'scripts',
      ...Array.from(head.paths.keys()).filter(
        p => posix.basename(p) === 'package.json',
      ),
    )
      .split('\0')
      .filter(Boolean)
      .map(s => s.slice(head.rev.length + 1));
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  const alerts = [];
  for (const file of candidates) {
    if (file.endsWith('.md')) continue;
    const text = head.read(file);
    const collect = (cmd, line) => {
      for (const item of scriptCalls(cmd, file, missing))
        alerts.push({ code: 'broken-script', file, line, ...item });
    };
    if (posix.basename(file) === 'package.json' || jsFile.test(file)) {
      for (const { cmd, line } of commandLiterals(text, file))
        collect(cmd, line);
      continue;
    }
    let runIndent = -1;
    for (const [i, line] of text.split('\n').entries()) {
      let content = line;
      if (file.startsWith('.github/workflows/')) {
        const indent = line.length - line.trimStart().length,
          run = /^(\s*(?:-\s*)?)run:\s*(.*)$/.exec(line);
        if (run) {
          runIndent = /^[|>]/.test(run[2]) ? run[1].length : -1;
          content = run[2];
        } else if (line.trim() && indent <= runIndent) runIndent = -1;
        if (!run && runIndent < 0) continue;
      }
      collect(content.trim().replace(/^(['"])(.*)\1$/, '$2'), i + 1);
    }
  }
  return alerts;
}
