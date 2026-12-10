import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import getPort from 'get-port';
import treeKill from 'tree-kill';
import { testRequire } from './packages.mjs';

export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function eventually(
  label,
  predicate,
  { timeout = 90000, onPoll } = {},
) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    onPoll?.();
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await pause(100);
  }
  throw new Error(
    `Timed out: ${label}${last ? `\n${last.stack || last}` : ''}`,
  );
}

export function extractBridgeFrames(html) {
  return [
    ...html.matchAll(
      /window\.__MF_BRIDGE_SSR__\.accept\.apply\(window\.__MF_BRIDGE_SSR__,(\[[\s\S]*?\])\)<\/script>/g,
    ),
  ].map(match => JSON.parse(match[1])[1]);
}

export function spawnModern({
  appTools,
  root,
  app,
  command = 'dev',
  extraEnv = {},
  prefix = `${app}:${command}`,
  onExit,
}) {
  const child = spawn(
    process.execPath,
    [path.join(appTools, 'bin/modern.js'), command],
    {
      cwd: path.join(root, app),
      env: {
        ...process.env,
        NODE_ENV: command === 'dev' ? 'development' : 'production',
        MODERN_MF_AUTO_CORS: '1',
        NO_COLOR: '1',
        MODERN_SERVER_LOG_LEVEL: 'warn',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const record = { name: app, app, command, child, log: '' };
  const onData = chunk => {
    record.log += chunk;
    if (process.env.MF_LAB_VERBOSE)
      process.stdout.write(`[${prefix}] ${chunk}`);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', error => {
    record.error = error;
    onExit?.(error);
  });
  child.on('exit', code => {
    onExit?.(null, code, record);
  });
  return record;
}

export async function launchDevBrowser(root) {
  return testRequire('puppeteer').launch({
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    userDataDir: path.join(root, 'browser-profile'),
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
}

export async function closeHttpServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

export async function allocateDevPorts({
  gateway = false,
  nested = false,
} = {}) {
  const assigned = JSON.parse(process.env.MF_LAB_PORTS || '{}');
  const broker = assigned.broker || process.env.JO_PORT_BROKER;
  if (broker && Number(broker) !== 16322)
    throw new Error(
      'The federation development broker currently requires port 16322',
    );
  const ports = {};
  const names = [
    'host',
    'provider',
    ...(gateway ? ['manifest'] : []),
    ...(nested ? ['middle'] : []),
  ];
  for (const name of names) {
    const allocated =
      assigned[name] || process.env[`JO_PORT_${name.toUpperCase()}`];
    const port = allocated
      ? Number(allocated)
      : await getPort({ exclude: Object.values(ports) });
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      Object.values(ports).includes(port)
    )
      throw new Error(`Invalid or duplicate development port ${name}: ${port}`);
    ports[name] = port;
  }
  ports.manifest ||= ports.provider;
  return ports;
}

export async function scenarioDirectory(prefix) {
  const parent = process.env.MF_LAB_ARTIFACT_DIR || tmpdir();
  await mkdir(parent, { recursive: true });
  return mkdtemp(path.join(parent, prefix));
}

export async function cleanupScenarioWorkspace(root) {
  await Promise.all(
    ['host', 'provider', 'middle', 'browser-profile'].map(name =>
      rm(path.join(root, name), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      }),
    ),
  );
  if (!process.env.MF_LAB_ARTIFACT_DIR) {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

export async function stopProcesses(records) {
  await Promise.all(
    records.map(async ({ child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      await new Promise(resolve =>
        treeKill(child.pid, 'SIGTERM', () => resolve()),
      );
      let timer;
      const stopped = await Promise.race([
        exited.then(() => true),
        new Promise(resolve => {
          timer = setTimeout(() => resolve(false), 5000);
        }),
      ]);
      clearTimeout(timer);
      if (!stopped) {
        await new Promise(resolve =>
          treeKill(child.pid, 'SIGKILL', () => resolve()),
        );
        await exited;
      }
    }),
  );
}
