// File and process boundaries of the fixed BFF fixture, not a general tsconfig policy.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
export const configFiles = ['tsconfig.json', 'tsconfig.server.json'];
export const reportFile =
  'app/.agents/runs/modernjs-migrate-tsconfig/report.json';
export const compilerDir = root =>
  path.join(
    root,
    'node_modules/.pnpm/typescript@5.9.3/node_modules/typescript',
  );
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const compilerKeys = new Set([
  'paths',
  'baseUrl',
  'declaration',
  'jsx',
  'module',
  'moduleResolution',
  'noEmit',
  'strict',
  'skipLibCheck',
  'esModuleInterop',
  'target',
  'outDir',
  'rootDir',
  'lib',
  'types',
  'resolveJsonModule',
  'allowJs',
  'isolatedModules',
  'verbatimModuleSyntax',
]);
const configKeys = new Set([
  'extends',
  'compilerOptions',
  'include',
  'exclude',
  'files',
  '$schema',
]);
const parents = new Set([
  '@modern-js/tsconfig/base',
  '@modern-js/tsconfig/server',
  './tsconfig.json',
]);

function localPath(p) {
  if (
    typeof p !== 'string' ||
    !p ||
    p.startsWith('~') ||
    /[:\0]/.test(p) ||
    path.win32.isAbsolute(p)
  )
    return false;
  const normalized = path.posix.normalize(p.replaceAll('\\', '/'));
  return normalized !== '..' && !normalized.startsWith('../');
}
const pathList = v => Array.isArray(v) && v.every(localPath);

function permitted(c) {
  if (!record(c) || Object.keys(c).some(k => !configKeys.has(k))) return false;
  const opts = c.compilerOptions === undefined ? {} : c.compilerOptions;
  if (!record(opts) || Object.keys(opts).some(k => !compilerKeys.has(k)))
    return false;
  if (c.extends !== undefined && ![c.extends].flat().every(p => parents.has(p)))
    return false;
  return (
    [opts.baseUrl, opts.rootDir, opts.outDir].every(
      v => v === undefined || localPath(v),
    ) &&
    [c.include, c.exclude, c.files, opts.types].every(
      v => v === undefined || pathList(v),
    ) &&
    (opts.paths === undefined ||
      (record(opts.paths) && Object.values(opts.paths).every(pathList)))
  );
}

export function readConfigs(cwd, root) {
  const ts = require(compilerDir(root));
  const configs = configFiles.map(name => {
    const p = path.join(cwd, 'app', name);
    const file = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!file) return undefined;
    if (!file.isFile()) return null; // Reject replayed symlinks before reading any bytes.
    const { config, error } = ts.parseConfigFileTextToJson(
      name,
      fs.readFileSync(p, 'utf8'),
    );
    return error ? null : config;
  });
  return {
    configs,
    safe:
      permitted(configs[0]) &&
      (configs[1] === undefined || permitted(configs[1])),
  };
}

// The helper is immutable, but the two config files it consumes are model-controlled.
// Grant access to the app, not the checkout. The fixture and copied preset have no
// symlinks and the worker can only write the contents of the two regular config files.
export function runInApp(app, read, write, args) {
  return spawnSync(
    process.execPath,
    [
      '--permission',
      ...read.map(p => `--allow-fs-read=${fs.realpathSync(p)}`),
      ...write.map(p => `--allow-fs-write=${fs.realpathSync(p)}`),
      ...args,
    ],
    {
      cwd: app,
      encoding: 'utf8',
      timeout: 30000,
      // Do not inherit NODE_OPTIONS, loaders, or host credentials.
      env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
    },
  );
}

export function runMigration(cwd, root, script, allowed = []) {
  if (!readConfigs(cwd, root).safe)
    return 'Denied: invalid or out-of-scope tsconfig';
  const app = fs.realpathSync(path.join(cwd, 'app'));
  const entry = fs.realpathSync(path.join(cwd, script));
  const result = runInApp(app, [app, entry], [app], [entry, '.', '--json']);
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `Migration helper failed (exit ${result.status}): ${result.stderr}`,
    );
  for (const p of ['app/tsconfig.server.json', reportFile]) {
    if (
      !allowed.includes(p) &&
      fs.lstatSync(path.join(cwd, p), { throwIfNoEntry: false })?.isFile()
    )
      allowed.push(p);
  }
  return result.stdout.replaceAll(app, '<workspace>/app');
}

export function readTrialFile(cwd, p) {
  const source = fs.readFileSync(path.join(cwd, p), 'utf8');
  // Normalize only the machine-specific path, not manual items or findings.
  if (p !== reportFile) return source;
  const report = JSON.parse(source);
  report.projectDir = '<workspace>/app';
  return JSON.stringify(report, null, 2) + '\n';
}
