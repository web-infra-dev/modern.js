import { execFile, fork } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const usage = `node scripts/behavior-verifier/verify-concurrency.mjs [--workers N] [--rounds N]
Run the Framework suite with retry disabled. Defaults to 3 rounds and the
configured pool size. Logs and a JSON report are saved in a temporary directory.`;

function positive(value, option) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`--${option} requires a positive integer`);
  }
  return Number(value);
}

// Sample the whole process tree, including servers and browsers. A task that
// exits between samples will be undercounted. ps on Windows has no such fields.
function monitor(pid) {
  if (process.platform === 'win32') return () => ({});
  let peakKiB = 0;
  let cpuSeconds = 0;
  let previous = new Map();
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    execFile('ps', ['-axo', 'pid=,ppid=,rss=,time='], (error, output) => {
      pending = false;
      if (error) return;
      const children = new Map();
      const tasks = new Map();
      for (const line of output.trim().split('\n')) {
        const [id, parent, rss, time] = line.trim().split(/\s+/);
        if (!time) continue;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(id);
        const cpu = time.split(':').reduce((sum, n) => sum * 60 + Number(n), 0);
        tasks.set(id, { rss: Number(rss), cpu });
      }
      let sum = 0;
      const current = new Map();
      const queue = [String(pid)];
      for (const id of queue) {
        const task = tasks.get(id);
        if (!task) continue;
        sum += task.rss;
        if (Number.isFinite(task.cpu)) {
          cpuSeconds += Math.max(0, task.cpu - (previous.get(id) ?? 0));
          current.set(id, task.cpu);
        }
        queue.push(...(children.get(id) ?? []));
      }
      previous = current;
      peakKiB = Math.max(peakKiB, sum);
    });
  }, 1000);
  return () => {
    clearInterval(timer);
    return peakKiB
      ? {
          peakMiB: Math.round(peakKiB / 1024),
          cpuSeconds: Math.round(cpuSeconds * 100) / 100,
        }
      : {};
  };
}

async function runRound(dir, round, workers) {
  const log = join(dir, `round-${round}.log`);
  const fd = openSync(log, 'w');
  const start = performance.now();
  let child;
  try {
    child = fork(
      new URL('./modern/concurrency-round.mjs', import.meta.url),
      workers ? [String(workers)] : [],
      {
        cwd: new URL('../../tests/', import.meta.url),
        stdio: ['ignore', fd, fd, 'ipc'],
        env: { ...process.env, MODERN_SERVER_LOG_LEVEL: 'info' },
      },
    );
  } finally {
    closeSync(fd);
  }
  const stop = monitor(child.pid);
  let report;
  child.on('message', result => {
    report = result;
  });
  const { code, signal } = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  }).catch(error => {
    stop();
    throw error;
  });
  const problems = report?.problems ?? ['Missing Rstest report'];
  if (code !== 0) problems.push(`Runner exited with ${signal ?? code}`);
  return {
    round,
    log,
    ms: Math.round(performance.now() - start),
    ...stop(),
    failures: [],
    ...report,
    problems,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      workers: { type: 'string' },
      rounds: { type: 'string', default: '3' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const rounds = positive(values.rounds, 'rounds');
  const workers =
    values.workers === undefined
      ? undefined
      : positive(values.workers, 'workers');
  const dir = mkdtempSync(join(tmpdir(), 'modern-concurrency-'));
  const reports = [];
  const counts = new Map();
  let inventory;
  console.log(`Gate 7: ${dir}`);
  for (let index = 1; index <= rounds; index++) {
    console.log(`Starting round ${index}/${rounds}`);
    const report = await runRound(dir, index, workers);
    if (report.cases) {
      const names = JSON.stringify(report.cases);
      inventory ??= names;
      if (inventory !== names)
        report.problems.push('Collected tests changed between rounds');
    }
    for (const failure of report.failures) {
      counts.set(failure.name, (counts.get(failure.name) ?? 0) + 1);
      console.error(failure.name, failure.error ?? failure.status);
    }
    for (const problem of report.problems) console.error(problem);
    report.ok = !report.problems.length && !report.failures.length;
    reports.push(report);
    if (!report.ok) process.exitCode = 1;
    console.log(
      `${report.ok ? 'PASS' : 'FAIL'} ${report.tests?.passed ?? 0}/${report.tests?.total ?? 0} tests in ${report.ms}ms, peak RSS ${report.peakMiB ?? 'n/a'} MiB`,
    );
    writeFileSync(
      join(dir, 'report.json'),
      JSON.stringify(
        {
          ok: reports.length === rounds && reports.every(r => r.ok),
          rounds,
          failures: Object.fromEntries(counts),
          reports,
        },
        null,
        2,
      ),
    );
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
