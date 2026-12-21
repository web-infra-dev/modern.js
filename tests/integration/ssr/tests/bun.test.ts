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

const bun = process.env.BUN_BIN!;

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
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  expect(code, output).toBe(0);
}

async function startServer(
  command: string,
  args: string[],
  cwd: string,
  nodeEnv = 'production',
  waitForOutput?: RegExp,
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
              return (await fetch(`${host}/user/1`)).status;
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

  test('runs SSR on Bun and smoke-tests standalone AOT startup', async () => {
    let devServer: ServerProcess | undefined;
    let prodServer: ServerProcess | undefined;
    let aotDiagnosticServer: ServerProcess | undefined;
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

      await runBun(appDir, ['--bun', 'x', 'modern', 'deploy', '--skip-build']);
      deployDirectory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'modern-bun-aot-'),
      );
      await fs.copy(path.join(appDir, '.output'), deployDirectory);
      // This negative control proves that Bun analyzes the entry in AOT mode.
      // Together with the allow-disk assertion below, it checks the AOT startup
      // and flag path only, not full code generation or compiled-code execution.
      const diagnostics = await startServer(
        bun,
        ['--aot', path.join(deployDirectory, 'index.js')],
        deployDirectory,
        'production',
        /TS100064/,
      );
      aotDiagnosticServer = diagnostics.server;
      expect(aotDiagnosticServer.output()).toContain('TS100064');
      await stopServer(aotDiagnosticServer);
      aotDiagnosticServer = undefined;

      const aot = await startServer(
        bun,
        [
          '--aot',
          '--aot-allow-code-from-disk',
          path.join(deployDirectory, 'index.js'),
        ],
        deployDirectory,
      );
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
      expect(aotServer.output()).not.toContain('TS100064');
    } finally {
      await browser?.close();
      await Promise.all(
        [devServer, prodServer, aotDiagnosticServer, aotServer].map(server =>
          stopServer(server),
        ),
      );
      if (deployDirectory) await fs.remove(deployDirectory);
    }
  }, 90_000);
});
