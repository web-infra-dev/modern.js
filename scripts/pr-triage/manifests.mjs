import { posix } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { git } from './git.mjs';
import { commandLiterals, prebundled } from './source.mjs';

import { defaultRules, matches } from './rules.mjs';
export const allowlist = defaultRules.paths.integrationAllowlist;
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
export function controlPath(path, onlyRemoval, config = defaultRules) {
  const { paths } = config;
  return (
    matches(path, paths.controls) &&
    !matches(path, paths.controlExcludes) &&
    !(onlyRemoval && matches(path, paths.integrationAllowlist))
  );
}

export function fieldChanged(key, before, after) {
  return key === 'exports'
    ? JSON.stringify(before[key]) !== JSON.stringify(after[key])
    : !equal(before[key], after[key]);
}

function rootContractChanges(before, after, config) {
  const group = config.packages.rootVersionGroup;
  const fields = [...unionKeys(before, after)].filter(
    key => key !== group && fieldChanged(key, before, after),
  );
  const previous = before[group] ?? {};
  const next = after[group] ?? {};
  const versionRange = new RegExp(config.detectors.rootVersionRegex);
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
    Object.hasOwn(before, group) !== Object.hasOwn(after, group)
  )
    fields.push(group);
  return fields;
}

export function manifestDelta(base, head, files, config = defaultRules) {
  const prebundle = config.paths.prebundleConstant;
  const { contractFields, depGroups, coreDependencies } = config.packages;
  const preset = new Set([
    ...prebundled(base.read(prebundle)),
    ...prebundled(head.read(prebundle)),
  ]);
  const isCore = name => preset.has(name) || matches(name, coreDependencies);
  const targets = new Set(),
    targetDirs = new Set(),
    contracts = [],
    missing = [],
    invalid = [];
  for (const { path } of files.filter(f =>
    matches(f.path, config.paths.packageFiles),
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
    if (dir === '.') {
      const keys = rootContractChanges(a, b, config);
      if (keys.length) contracts.push(`${path}：${keys.join('、')}`);
    } else if (base.published(dir) || head.published(dir)) {
      const changed = contractFields.filter(k => fieldChanged(k, a, b));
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
    equal(
      base.manifest(dir)?.[config.packages.implicitGroup],
      head.manifest(dir)?.[config.packages.implicitGroup],
    );
  return {
    targets,
    targetDirs,
    isCore,
    checkDrift,
    contracts,
    missing,
    implicitPackage,
    implicitGroup: config.packages.implicitGroup,
    invalid,
  };
}

export function scriptCalls(line, file, missing, config = defaultRules) {
  const calls = [];
  const commands = [[]];
  const cwd = matches(file, config.paths.packageFiles)
    ? posix.dirname(file)
    : '.';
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
    const runner =
      Object.hasOwn(config.detectors.packageCommands, bin) &&
      config.detectors.packageCommands[bin];
    if (
      !runner ||
      !(runner.package.includes(mode) || runner.directory.includes(mode))
    )
      continue;
    if (!selector) continue;
    for (const item of missing) {
      if (item.key !== (run === 'run' ? key : run)) continue;
      if (
        runner.directory.includes(mode)
          ? posix.join(cwd, selector).replace(/\/$/, '') === item.dir
          : selector === item.pkg
      )
        calls.push(item);
    }
  }
  return calls;
}

export function brokenScripts(head, missing, config = defaultRules) {
  if (!missing.length) return [];
  let candidates;
  try {
    candidates = git(
      'grep',
      '-Ilz',
      '-E',
      `(${Object.keys(config.detectors.packageCommands).join('|')})[[:space:]]`,
      head.rev,
      '--',
      ...config.paths.commandRoots,
      ...Array.from(head.paths.keys()).filter(p =>
        matches(p, config.paths.packageFiles),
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
    if (matches(file, config.paths.commandExcludes)) continue;
    const text = head.read(file);
    const collect = (cmd, line) => {
      for (const item of scriptCalls(cmd, file, missing, config))
        alerts.push({ code: 'broken-script', file, line, ...item });
    };
    if (
      matches(file, config.paths.packageFiles) ||
      matches(file, config.paths.sourceFiles)
    ) {
      for (const { cmd, line } of commandLiterals(text, file, config))
        collect(cmd, line);
      continue;
    }
    let runIndent = -1;
    for (const [i, line] of text.split('\n').entries()) {
      let content = line;
      if (matches(file, config.paths.workflows)) {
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
