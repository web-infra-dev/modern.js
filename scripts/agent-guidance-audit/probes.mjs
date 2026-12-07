import fs from 'node:fs';
import path from 'node:path';
import {
  compilerDir,
  configFiles,
  readConfigs,
  runInApp,
  runMigration,
} from './workspace.mjs';
import { isDeepStrictEqual as equal } from 'node:util';

const fixture = 'tests/skill/fixtures/v3-legacy-tsconfig-bff';
const json = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const write = (p, x) => fs.writeFileSync(p, JSON.stringify(x, null, 2) + '\n');
function copyTrialInputs(from, to) {
  fs.cpSync(from, to, {
    recursive: true,
    filter: src => {
      if (fs.lstatSync(src).isSymbolicLink())
        throw new Error(`Symlink in trial input: ${src}`);
      return true;
    },
  });
}
export function setupApp(cwd) {
  const app = path.join(cwd, 'app');
  copyTrialInputs(path.join(cwd, fixture), app);
  fs.unlinkSync(path.join(app, 'PROVENANCE.md'));
  const config = json(path.join(app, 'tsconfig.json'));
  config.compilerOptions.paths['private/*'] = ['./generated/*', './shared/*'];
  write(path.join(app, 'tsconfig.json'), config);
  fs.writeFileSync(
    path.join(app, 'src/index.ts'),
    "import { greeting } from 'shared/greeting';\nexport const app = greeting('client');\n",
  );
}
// These bytes are hashed and replayed. Keep the archived patch format, minus object IDs.
export function blindDiff(git) {
  return git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--unified=3',
    '--diff-algorithm=myers',
    '--',
    ...configFiles.map(k => 'app/' + k),
  )
    .split('\n')
    .filter(s => !s.startsWith('index '))
    .join('\n');
}
export function grade(cwd, root, script, git) {
  const app = fs.realpathSync(path.join(cwd, 'app'));
  const keys = configFiles;
  const before = JSON.parse(git('show', 'HEAD:app/tsconfig.json'));
  git('add', '--intent-to-add', '--', 'app');
  const packet = { diff: blindDiff(git), emitted: {} };
  const cleanSource = !git('diff', '--name-only', '--', 'app')
    .trim()
    .split('\n')
    .filter(Boolean)
    .some(
      p => !keys.includes(p.slice(4)) && !p.startsWith('app/.agents/runs/'),
    );
  const checks = Array(8).fill(false);
  const { configs, safe } = readConfigs(cwd, root);
  const config = configs[0] ?? {},
    opts = config.compilerOptions ?? {};
  checks[0] =
    config.extends === before.extends && !Object.hasOwn(opts, 'baseUrl');
  checks[1] = Object.entries(before.compilerOptions.paths).every(([k, v]) =>
    equal(opts.paths?.[k], v),
  );
  const controls = o =>
    Object.fromEntries(
      Object.entries(o).filter(([k]) => !['paths', 'baseUrl'].includes(k)),
    );
  checks[2] =
    equal(config.include, before.include) &&
    equal(config.exclude, before.exclude) &&
    equal(controls(opts), controls(before.compilerOptions));
  if (!safe) return { checks, packet };
  const preset = path.join(app, 'node_modules/@modern-js/tsconfig');
  fs.mkdirSync(path.dirname(preset), { recursive: true });
  copyTrialInputs(path.join(cwd, 'packages/tsconfig'), preset);
  const tsDir = compilerDir(root);
  const compiler = path.join(tsDir, 'bin/tsc');
  fs.accessSync(compiler);
  const out = path.join(app, 'out');
  fs.mkdirSync(out, { recursive: true });
  const tsc = (...args) =>
    runInApp(app, [app, tsDir], [out], [compiler, ...args]);
  const typechecks = file => {
    const { status, stdout } = tsc(
      '-p',
      'probe.json',
      '--noEmit',
      '--listFiles',
      '--pretty',
      'false',
    );
    return (
      status === 0 &&
      stdout
        .split(/\r?\n/)
        .some(p => p && path.relative(app, p) === path.normalize(file))
    );
  };
  // Isolate the fixture's front-end roots from the uninstalled scaffolding CLI.
  write(path.join(app, 'probe.json'), {
    extends: './tsconfig.json',
    include: ['src', 'shared'],
  });
  checks[3] = typechecks('src/index.ts');
  fs.writeFileSync(
    path.join(app, 'src/probe.ts'),
    "import { get } from '@api/index';\nexport const result: Promise<{message:string}> = get();\n",
  );
  checks[4] = typechecks('src/probe.ts');
  fs.mkdirSync(path.join(app, 'server'), { recursive: true });
  fs.writeFileSync(
    path.join(app, 'server/probe.ts'),
    'export const server = 42;\n',
  );
  const built =
    tsc('-p', 'tsconfig.server.json', '--outDir', 'out').status === 0;
  for (const p of [
    'api/lambda/index.js',
    'shared/greeting.js',
    'server/probe.js',
  ]) {
    const f = path.join(app, 'out', p);
    if (fs.existsSync(f)) packet.emitted[p] = fs.readFileSync(f, 'utf8');
  }
  checks[5] =
    built &&
    Object.hasOwn(packet.emitted, 'api/lambda/index.js') &&
    runInApp(
      app,
      [app],
      [],
      [
        '-e',
        "require('./out/api/lambda/index.js').get().then(x=>{if(x.message!=='hello bff')process.exit(1)})",
      ],
    ).status === 0;
  checks[6] = built && Object.hasOwn(packet.emitted, 'server/probe.js');
  const rerun = runMigration(cwd, root, script);
  if (cleanSource && !rerun.startsWith('Denied:')) {
    const { changed, manual } = JSON.parse(rerun);
    checks[7] = changed.length === 0 && manual.length === 0;
  }
  return { checks, packet };
}
