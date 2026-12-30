import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

async function stopTestProcesses(child, timedOut) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (timedOut) child.kill('SIGKILL');
    return;
  }
  // Give coverage-preload time to flush V8 data before escalating.
  try {
    process.kill(-child.pid, 'SIGTERM');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      await delay(50);
      process.kill(-child.pid, 0);
    }
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}

export async function runTest(
  testRoot,
  testFile,
  env = {},
  testNamePattern,
  bail = false,
  config,
  signal,
) {
  signal?.throwIfAborted();
  const resultFile = path.join(testRoot, `rstest-result-${randomUUID()}.json`);
  const args = ['run', testFile, '--retry', '0'];
  if (config) args.push('--config', config, '--config-loader', 'jiti');
  if (testNamePattern) args.push('--testNamePattern', testNamePattern);
  if (bail) args.push('--bail', '1');
  const child = spawn(path.join(repo, 'node_modules/.bin/rstest'), args, {
    signal,
    detached: process.platform !== 'win32',
    cwd: testRoot,
    env: {
      ...process.env,
      LAYER3_MUTATION_SPEC: undefined,
      BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS: undefined,
      BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS: undefined,
      BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS: undefined,
      BEHAVIOR_BROWSER_USED_FILE: undefined,
      BEHAVIOR_NODE_BUNDLE_CAPTURE: undefined,
      BEHAVIOR_PERTURB_LATENCY_MS: undefined,
      BEHAVIOR_PERTURB_STAGGER_MS: undefined,
      BEHAVIOR_PERTURB_CPU_RATE: undefined,
      ...env,
      BEHAVIOR_RSTEST_RESULT: resultFile,
      NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
  const closed = new Promise(resolve => child.once('close', resolve));
  let timer;
  let timedOut = false;
  let status;
  try {
    status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`rstest timed out after 120000 ms: ${testFile}`));
      }, 120_000);
    });
  } finally {
    clearTimeout(timer);
    // Descendants can hold the pipes open after rstest exits. Signal them first.
    await stopTestProcesses(child, timedOut || signal?.aborted);
    // A descendant outside our process group may still hold an inherited FD.
    const drainTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, 2000);
    try {
      await closed;
    } finally {
      clearTimeout(drainTimer);
    }
  }
  const output = stdout + stderr;
  assert.ok(
    existsSync(resultFile),
    `Missing rstest result (exit ${status})\n${output}`,
  );
  const {
    passed,
    failed: failedTests,
    total,
    filesFailed,
    evidence,
  } = JSON.parse(readFileSync(resultFile, 'utf8'));
  rmSync(resultFile);
  // A hook can fail a file after collection without failing a test. A load
  // error with no collected tests cannot kill a mutant.
  const failed =
    failedTests || (total > 0 && filesFailed > 0 ? filesFailed : 0);
  assert.ok(
    (status === 0 && passed > 0) || (status === 1 && failed > 0),
    `Invalid execution evidence (exit ${status}, collected ${total}, passed ${passed}, failed ${failed})\n${output}`,
  );
  return { passed, failed, failedTests, output, evidence };
}
