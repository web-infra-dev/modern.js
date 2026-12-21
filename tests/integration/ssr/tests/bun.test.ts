import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const bun = process.env.BUN_BIN || 'bun';

type ServerProcess = {
  child: ChildProcess;
  closed: Promise<unknown>;
  output: () => string;
};

async function runBun(appDir: string, args: string[]) {
  const child = spawn(bun, args, {
    cwd: appDir,
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      NODE_ENV: 'production',
      MODERNJS_DEPLOY: 'node',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  child.stderr.on('data', chunk => {
    output += chunk;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const timeout = AbortSignal.timeout(60_000);
  let onTimeout = () => {};
  const expired = new Promise<never>((_, reject) => {
    onTimeout = () =>
      reject(new Error(`Bun command timed out after 60s:\n${output}`));
    timeout.addEventListener('abort', onTimeout, { once: true });
  });
  try {
    const code = await Promise.race([closed, expired]);
    expect(code, output).toBe(0);
  } finally {
    timeout.removeEventListener('abort', onTimeout);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await killApp(child, true);
    }
    await closed.catch(() => {});
  }
}

async function startServer(
  command: string,
  args: string[],
  cwd: string,
  nodeEnv = 'production',
  waitForOutput?: RegExp,
  readyPath = '/user/1',
): Promise<{ host: string; server: ServerProcess }> {
  const port = await getPort();
  const host = `http://127.0.0.1:${port}`;
  const child = spawn(command, args, {
    cwd,
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      NODE_ENV: nodeEnv,
      MODERNJS_DEPLOY: 'node',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  child.stderr.on('data', chunk => {
    output += chunk;
  });
  const closed = new Promise(resolve => {
    child.once('error', error => {
      output += String(error);
      resolve(error);
    });
    child.once('close', resolve);
  });
  const server = { child, closed, output: () => output };
  try {
    await Promise.race([
      closed.then(() => {
        throw new Error(`Server exited before readiness:\n${output}`);
      }),
      expect
        .poll(
          async () => {
            if (!/> Local:|Server is listening/.test(output)) return 0;
            if (waitForOutput) return waitForOutput.test(output) ? 200 : 0;
            try {
              return (await fetch(`${host}${readyPath}`)).status;
            } catch {
              return 0;
            }
          },
          { timeout: 45_000 },
        )
        .toBe(200),
    ]);
  } catch (error) {
    await stopServer(server);
    throw error;
  }
  return { host, server };
}

async function stopServer(server?: ServerProcess) {
  if (!server) return;
  if (server.child.exitCode === null && server.child.signalCode === null) {
    await killApp(server.child, true);
  }
  await server.closed;
}

async function expectSSR(host: string) {
  const response = await fetch(`${host}/user/1`);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('Root layout');
  expect(html).toContain('<div id="data">user1<!-- -->-<!-- -->18</div>');

  const loader = await fetch(`${host}/abort?no-cache=1`, {
    headers: { 'x-loader-test': 'preserved' },
  });
  expect(loader.status).toBe(200);
  expect(await loader.text()).toContain('loader-result:GET:preserved:false');
}

async function startCliAot(appDir: string, readyPath = '/user/1') {
  // AOT needs a file entry, so use the same local bin resolved by the scripts.
  const modernBin = path.join(
    appDir,
    'node_modules/@modern-js/app-tools/bin/modern.js',
  );
  return startServer(
    bun,
    ['--aot', '--aot-allow-code-from-disk', modernBin, 'serve'],
    appDir,
    'production',
    undefined,
    readyPath,
  );
}

async function createStandaloneDeployment(appDir: string) {
  const deployDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'modern-bun-aot-'),
  );
  try {
    await fs.copy(path.join(appDir, '.output'), deployDirectory);
    return deployDirectory;
  } catch (error) {
    await fs.remove(deployDirectory);
    throw error;
  }
}

async function startStandaloneAot(
  deployDirectory: string,
  readyPath = '/user/1',
) {
  // The negative control proves that Bun analyzes this entry in AOT mode.
  // Together with the allow-disk assertion, this is a startup-smoke check,
  // not evidence of full code generation or compiled-code execution.
  const diagnostics = await startServer(
    bun,
    ['--aot', path.join(deployDirectory, 'index.js')],
    deployDirectory,
    'production',
    /TS100064/,
  );
  try {
    expect(diagnostics.server.output()).toContain('TS100064');
  } finally {
    await stopServer(diagnostics.server);
  }
  return startServer(
    bun,
    [
      '--aot',
      '--aot-allow-code-from-disk',
      path.join(deployDirectory, 'index.js'),
    ],
    deployDirectory,
    'production',
    undefined,
    readyPath,
  );
}

function expectAotStartupSmoke(server: ServerProcess) {
  expect(server.output()).not.toContain('TS100050');
  expect(server.output()).not.toContain('TS100064');
}

async function expectStreamingSSR(host: string) {
  const response = await fetch(`${host}/user/1`, {
    headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36' },
    signal: AbortSignal.timeout(10_000),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-custom-key')).toBe('123');

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let html = '';
  let fallbackIndex = -1;
  let finalIndex = -1;
  let fallbackChunk = -1;
  let finalChunk = -1;
  let chunkIndex = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    html += decoder.decode(value, { stream: true });
    if (fallbackIndex === -1) {
      fallbackIndex = html.indexOf('loading user data');
      if (fallbackIndex !== -1) fallbackChunk = chunkIndex;
    }
    if (finalIndex === -1) {
      finalIndex = html.indexOf(
        'name&quot;:&quot;user1&quot;,&quot;age&quot;:18',
      );
      if (finalIndex !== -1) finalChunk = chunkIndex;
    }
    chunkIndex++;
  }
  html += decoder.decode();
  expect(fallbackIndex).toBeGreaterThanOrEqual(0);
  expect(finalIndex).toBeGreaterThan(fallbackIndex);
  expect(fallbackChunk).toBeGreaterThanOrEqual(0);
  expect(finalChunk).toBeGreaterThan(fallbackChunk);
}

async function expectBffAndSSR(host: string) {
  const api = await fetch(`${host}/api/context`);
  expect(api.status).toBe(200);
  expect(api.headers.get('x-id')).toBe('1');
  expect(await api.json()).toEqual({ message: 'Hello Modern.js' });

  const page = await fetch(`${host}/one?name=bun`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<div id="item">Hello bun</div>');
}

describe.sequential('Bun SSR', () => {
  let appDir: string;
  let cleanupApp: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const version = spawnSync(bun, ['--version'], { encoding: 'utf8' });
    expect(version.status, version.stderr).toBe(0);
    const [major = 0, minor = 0] = version.stdout.trim().split('.').map(Number);
    expect(
      major > 1 || (major === 1 && minor >= 5),
      `Bun >= 1.5.0 is required, received ${version.stdout.trim()}`,
    ).toBe(true);
    const isolated = await createIsolatedTestApp(
      path.resolve(__dirname, '../fixtures/base'),
    );
    appDir = isolated.appDir;
    cleanupApp = isolated.cleanup;
  });

  afterAll(async () => {
    await cleanupApp?.();
  });

  test('runs SSR on Bun and smoke-tests CLI and standalone AOT startup', async () => {
    let devServer: ServerProcess | undefined;
    let prodServer: ServerProcess | undefined;
    let cliAotServer: ServerProcess | undefined;
    let aotServer: ServerProcess | undefined;
    let browser: Browser | undefined;
    let deployDirectory: string | undefined;
    try {
      const dev = await startServer(
        bun,
        ['--bun', 'run', 'dev'],
        appDir,
        'development',
      );
      devServer = dev.server;
      await expectSSR(dev.host);
      browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      const ssr = await browser.newPage();
      await ssr.setJavaScriptEnabled(false);
      expect((await ssr.goto(`${dev.host}/user/1`))?.status()).toBe(200);
      expect(await ssr.$eval('#data', element => element.textContent)).toBe(
        'user1-18',
      );
      await ssr.close();
      await stopServer(devServer);
      devServer = undefined;

      await runBun(appDir, ['--bun', 'run', 'build']);
      const production = await startServer(
        bun,
        ['--bun', 'run', 'serve'],
        appDir,
      );
      prodServer = production.server;
      await expectSSR(production.host);
      await stopServer(prodServer);
      prodServer = undefined;

      const cliAot = await startCliAot(appDir);
      cliAotServer = cliAot.server;
      await expectSSR(cliAot.host);
      expectAotStartupSmoke(cliAotServer);
      await stopServer(cliAotServer);
      cliAotServer = undefined;

      await runBun(appDir, ['--bun', 'x', 'modern', 'deploy', '--skip-build']);
      deployDirectory = await createStandaloneDeployment(appDir);
      const aot = await startStandaloneAot(deployDirectory);
      aotServer = aot.server;
      await expectSSR(aot.host);

      const page = await browser.newPage();
      await page.goto(aot.host, { waitUntil: 'networkidle0' });
      const [data] = await Promise.all([
        page.waitForResponse(response => {
          const url = new URL(response.url());
          return (
            url.origin === aot.host &&
            url.pathname === '/user/1' &&
            response.request().resourceType() === 'fetch'
          );
        }),
        page.click('#user-btn'),
      ]);
      expect(data.status()).toBe(200);
      expect(data.headers()['content-type']).toBeDefined();
      expect(data.headers()['content-type']).not.toMatch(/text\/html/i);
      await page.waitForFunction(
        () => document.querySelector('#data')?.textContent === 'user1-18',
      );
      await page.close();
      expectAotStartupSmoke(aotServer);
    } finally {
      await browser?.close();
      await Promise.all(
        [devServer, prodServer, cliAotServer, aotServer].map(server =>
          stopServer(server),
        ),
      );
      if (deployDirectory) await fs.remove(deployDirectory);
    }
  }, 90_000);
});

describe.sequential('Bun streaming SSR', () => {
  let appDir: string;
  let cleanupApp: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const isolated = await createIsolatedTestApp(
      path.resolve(__dirname, '../fixtures/streaming'),
    );
    appDir = isolated.appDir;
    cleanupApp = isolated.cleanup;
  });

  afterAll(async () => {
    await cleanupApp?.();
  });

  test('streams deferred SSR content on Bun and AOT entrypoints', async () => {
    let devServer: ServerProcess | undefined;
    let cliAotServer: ServerProcess | undefined;
    let aotServer: ServerProcess | undefined;
    let deployDirectory: string | undefined;
    try {
      const dev = await startServer(
        bun,
        ['--bun', 'run', 'dev'],
        appDir,
        'development',
      );
      devServer = dev.server;
      await expectStreamingSSR(dev.host);
      await stopServer(devServer);
      devServer = undefined;

      await runBun(appDir, ['--bun', 'run', 'build']);
      const cliAot = await startCliAot(appDir);
      cliAotServer = cliAot.server;
      await expectStreamingSSR(cliAot.host);
      expectAotStartupSmoke(cliAotServer);
      await stopServer(cliAotServer);
      cliAotServer = undefined;

      await runBun(appDir, ['--bun', 'x', 'modern', 'deploy', '--skip-build']);
      deployDirectory = await createStandaloneDeployment(appDir);
      const aot = await startStandaloneAot(deployDirectory);
      aotServer = aot.server;
      await expectStreamingSSR(aot.host);
      expectAotStartupSmoke(aotServer);
    } finally {
      await Promise.all(
        [devServer, cliAotServer, aotServer].map(server => stopServer(server)),
      );
      if (deployDirectory) await fs.remove(deployDirectory);
    }
  }, 90_000);
});

describe.sequential('Bun BFF and SSR', () => {
  let appDir: string;
  let cleanupApp: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const isolated = await createIsolatedTestApp(
      path.resolve(__dirname, '../../deploy'),
    );
    appDir = isolated.appDir;
    cleanupApp = isolated.cleanup;
  });

  afterAll(async () => {
    await cleanupApp?.();
  });

  test('serves BFF JSON and SSR data on Bun and AOT entrypoints', async () => {
    // This fixture's pnpm shim assumes the full monorepo layout. Invoke the
    // linked package bin directly so verifier-owned shallow copies also work.
    const modernBin = path.join(
      appDir,
      'node_modules/@modern-js/app-tools/bin/modern.js',
    );
    let prodServer: ServerProcess | undefined;
    let cliAotServer: ServerProcess | undefined;
    let aotServer: ServerProcess | undefined;
    let deployDirectory: string | undefined;
    try {
      await runBun(appDir, [modernBin, 'build']);
      const production = await startServer(
        bun,
        [modernBin, 'serve'],
        appDir,
        'production',
        undefined,
        '/one',
      );
      prodServer = production.server;
      await expectBffAndSSR(production.host);
      await stopServer(prodServer);
      prodServer = undefined;

      const cliAot = await startCliAot(appDir, '/one');
      cliAotServer = cliAot.server;
      await expectBffAndSSR(cliAot.host);
      expectAotStartupSmoke(cliAotServer);
      await stopServer(cliAotServer);
      cliAotServer = undefined;

      await runBun(appDir, [modernBin, 'deploy', '--skip-build']);
      deployDirectory = await createStandaloneDeployment(appDir);
      const aot = await startStandaloneAot(deployDirectory, '/one');
      aotServer = aot.server;
      await expectBffAndSSR(aot.host);
      expectAotStartupSmoke(aotServer);
    } finally {
      await Promise.all(
        [prodServer, cliAotServer, aotServer].map(server => stopServer(server)),
      );
      if (deployDirectory) await fs.remove(deployDirectory);
    }
  }, 90_000);
});
