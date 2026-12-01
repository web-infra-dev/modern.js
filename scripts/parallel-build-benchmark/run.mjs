#!/usr/bin/env node
// Builds generated apps with a server environment, of increasing size, in single-process and
// two-process mode and reports wall time, module counts and the peak RSS of
// the whole process tree (Linux /proc sampling).
//
//   node run.mjs --template tests/integration/ssr/fixtures/base \
//     --sizes 50x20,50x50,100x50,200x50,400x50 --rounds 3 [--js-loader] \
//     [--out results.json] [--keep]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, arg, i, all) => {
    if (arg.startsWith('--')) {
      const next = all[i + 1];
      acc.push([arg.slice(2), next && !next.startsWith('--') ? next : 'true']);
    }
    return acc;
  }, []),
);
const template = path.resolve(args.template);
const sizes = (args.sizes ?? '50x20,50x50,100x50,200x50,400x50').split(',');
const rounds = Number(args.rounds ?? 3);
const jsLoader = args['js-loader'] === 'true';
const keep = args.keep === 'true';
const outFile = path.resolve(
  args.out ?? `benchmark-results${jsLoader ? '-jsloader' : ''}.json`,
);
const PAGE = 4096;

const procTreeRss = root => {
  const children = new Map();
  const rss = new Map();
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      continue;
    }
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ppid = Number(rest[1]);
    rss.set(Number(pid), Number(rest[21]) * PAGE);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(Number(pid));
  }
  let total = 0;
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rss.get(pid) ?? 0;
    stack.push(...(children.get(pid) ?? []));
  }
  return total;
};

const clean = appDir => {
  for (const rel of [
    'dist',
    'node_modules/.modern-js',
    'node_modules/.cache/modern-js',
    '.bench-stats.json',
  ]) {
    fs.rmSync(path.join(appDir, rel), { recursive: true, force: true });
  }
};

const build = (appDir, mode) =>
  new Promise(resolve => {
    clean(appDir);
    const started = process.hrtime.bigint();
    const child = spawn(
      process.execPath,
      [
        path.join(appDir, 'node_modules/@modern-js/app-tools/bin/modern.js'),
        'build',
      ],
      {
        cwd: appDir,
        env: {
          ...process.env,
          BENCH_PARALLEL_BUILD: mode === 'multi' ? 'true' : 'false',
          NODE_ENV: 'production',
          // Empty lets the framework split the thread pool; set BENCH_RAYON_THREADS
          // to give both processes a fixed pool instead.
          RAYON_NUM_THREADS: process.env.BENCH_RAYON_THREADS ?? '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    child.stdout.on('data', d => {
      output += d;
    });
    child.stderr.on('data', d => {
      output += d;
    });
    let peak = 0;
    const timer = setInterval(() => {
      peak = Math.max(peak, procTreeRss(child.pid));
    }, 100);
    child.on('close', code => {
      clearInterval(timer);
      const wall = Number(process.hrtime.bigint() - started) / 1e9;
      let modules = null;
      try {
        modules = JSON.parse(
          fs.readFileSync(path.join(appDir, '.bench-stats.json'), 'utf8'),
        );
      } catch {}
      resolve({
        mode,
        wall,
        peakRss: peak,
        code,
        modules,
        split: output.includes(
          'Compiling the server environment in a worker process',
        ),
        tail: code === 0 ? '' : output.slice(-800),
      });
    });
  });

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const results = [];
for (const size of sizes) {
  const [routes, components] = size.split('x').map(Number);
  const appDir = path.join(
    path.dirname(template),
    `.bench-parallel-${routes}x${components}${jsLoader ? '-jsloader' : ''}`,
  );
  const gen = spawn(
    process.execPath,
    [
      path.join(here, 'generate-app.mjs'),
      '--out',
      appDir,
      '--template',
      template,
      '--routes',
      String(routes),
      '--components',
      String(components),
      ...(jsLoader ? ['--js-loader'] : []),
    ],
    { stdio: 'inherit' },
  );
  await new Promise(resolve => gen.on('close', resolve));

  const runs = [];
  for (let round = 0; round < rounds; round += 1) {
    for (const mode of ['single', 'multi']) {
      const r = await build(appDir, mode);
      runs.push(r);
      console.log(
        `${size.padEnd(8)} ${mode.padEnd(6)} round ${round + 1}: ${r.wall.toFixed(1)}s peak ${(r.peakRss / 2 ** 20).toFixed(0)} MB code ${r.code} split ${r.split} modules ${JSON.stringify(r.modules)}`,
      );
      if (r.code !== 0) console.log(r.tail);
    }
  }
  const single = runs.filter(r => r.mode === 'single');
  const multi = runs.filter(r => r.mode === 'multi');
  const modules = single.find(r => r.modules)?.modules ?? {};
  results.push({
    size,
    routes,
    components,
    jsLoader,
    clientModules: modules.client ?? null,
    serverModules: modules.server ?? null,
    single: median(single.map(r => r.wall)),
    multi: median(multi.map(r => r.wall)),
    singlePeakMB: Math.max(...single.map(r => r.peakRss)) / 2 ** 20,
    multiPeakMB: Math.max(...multi.map(r => r.peakRss)) / 2 ** 20,
    failures: runs.filter(r => r.code !== 0).length,
    runs,
  });
  fs.writeFileSync(outFile, JSON.stringify(results, null, 1));
  if (!keep) fs.rmSync(appDir, { recursive: true, force: true });
}

const lines = [
  '| size (routes x components) | client modules | server modules | single s | multi s | time delta | single peak MB | multi peak MB | memory delta | failures |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
];
for (const r of results) {
  const dt = ((r.multi - r.single) / r.single) * 100;
  const dm = ((r.multiPeakMB - r.singlePeakMB) / r.singlePeakMB) * 100;
  lines.push(
    `| ${r.size}${r.jsLoader ? ' + JS loader' : ''} | ${r.clientModules ?? '?'} | ${r.serverModules ?? '?'} | ${r.single.toFixed(1)} | ${r.multi.toFixed(1)} | ${dt > 0 ? '+' : ''}${dt.toFixed(0)}% | ${r.singlePeakMB.toFixed(0)} | ${r.multiPeakMB.toFixed(0)} | ${dm > 0 ? '+' : ''}${dm.toFixed(0)}% | ${r.failures} |`,
  );
}
console.log(lines.join('\n'));
fs.writeFileSync(outFile.replace(/\.json$/, '.md'), `${lines.join('\n')}\n`);
