import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'path';
import fs from 'fs-extra';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');

async function expectAppPage(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(await response.text()).toContain(
    '<title>Dev server test application</title>',
  );
}

const mockSource = `
const label: string = 'from-ts';
export const config = {
  enable: (req: { headers: Record<string, string> }) => req.headers['x-disable-mock'] !== '1',
};
export default {
  'GET /api/mock-info': { value: label },
  'POST /api/mock-info': { values: [1, 2, 3, 4] },
};
`;

describe.each(['default', 'relative', 'absolute'])(
  'TypeScript mocks in a %s directory',
  directory => {
    let app: unknown;
    let isolated: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let externalMockDir: string | undefined;
    let mockFile: string;
    let port: number;
    const request = (
      method = 'GET',
      headers = {},
      pathname = '/api/mock-info',
    ) =>
      fetch(`http://localhost:${port}${pathname}`, {
        method,
        headers: { Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(5000),
      });

    beforeEach(async () => {
      isolated = await createIsolatedTestApp(appDir, {
        prefix: 'isolated-dev-server-mock-',
      });
      const env: Record<string, string> = {};
      let mockDir = path.join(isolated.appDir, 'config/mock');
      if (directory !== 'default') {
        await fs.outputFile(
          path.join(mockDir, 'index.ts'),
          mockSource
            .replace('from-ts', 'from-default')
            .replace('[1, 2, 3, 4]', '[]'),
        );
        externalMockDir = await fs.mkdtemp(
          path.join(path.dirname(isolated.appDir), 'modern-mock-'),
        );
        mockDir = externalMockDir;
        env.MODERN_TEST_MOCK_DIR =
          directory === 'relative'
            ? path.relative(isolated.appDir, mockDir)
            : mockDir;
      }
      mockFile = path.join(mockDir, 'index.ts');
      await fs.outputFile(mockFile, mockSource);
      port = await getPort();
      app = await launchApp(isolated.appDir, port, {}, env);
    });

    test('serves only matching methods and paths from the selected mock directory', async () => {
      const getResponse = await request();
      expect(getResponse.status).toBe(200);
      expect(await getResponse.json()).toEqual({ value: 'from-ts' });
      const postResponse = await request('POST');
      expect(postResponse.status).toBe(200);
      expect(await postResponse.json()).toEqual({ values: [1, 2, 3, 4] });

      await expectAppPage(await request('PUT'));
      await expectAppPage(await request('GET', {}, '/api/unmatched'));
    });

    test('reloads and disables HTTP mocks on the same running server', async () => {
      const poll = { interval: 250, timeout: 10000 };
      await expectAppPage(await request('GET', {}, '/'));
      expect(await (await request()).json()).toEqual({ value: 'from-ts' });
      await fs.writeFile(mockFile, mockSource.replace('from-ts', 'updated-ts'));
      await expect
        .poll(async () => (await request()).json(), poll)
        .toEqual({ value: 'updated-ts' });

      await expectAppPage(await request('POST', { 'x-disable-mock': '1' }));
      expect(await (await request('POST')).json()).toEqual({
        values: [1, 2, 3, 4],
      });

      await fs.writeFile(
        mockFile,
        mockSource.replace(
          "(req: { headers: Record<string, string> }) => req.headers['x-disable-mock'] !== '1'",
          'false',
        ),
      );
      await expect
        .poll(async () => {
          const response = await request('POST');
          const type = response.headers.get('content-type');
          await response.text();
          return type;
        }, poll)
        .toContain('text/html');
      await expectAppPage(await request('POST'));
      await expectAppPage(await request());
    });

    afterEach(async () => {
      try {
        if (app) await killApp(app);
      } finally {
        await isolated?.cleanup();
        if (externalMockDir) await fs.remove(externalMockDir);
        app = undefined;
        externalMockDir = undefined;
      }
    });
  },
);

describe('dev', () => {
  let app: unknown;
  let isolated: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let appPort: number;
  let page: Page;
  let browser: Browser;
  const caller = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>API consumer</title>');
  });
  let callerPort: number;

  beforeAll(async () => {
    caller.listen(0, '127.0.0.1');
    await once(caller, 'listening');
    const address = caller.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP address for the CORS caller');
    }
    callerPort = address.port;
    appPort = await getPort();
    isolated = await createIsolatedTestApp(appDir, {
      prefix: 'isolated-dev-server-dev-',
    });
    app = await launchApp(
      isolated.appDir,
      appPort,
      {},
      {
        MODERN_TEST_ALLOWED_ORIGIN: `http://localhost:${callerPort}`,
      },
    );
    browser = await puppeteer.launch({
      ...launchOptions,
      args: launchOptions.args.filter(
        (arg: string) => arg !== '--disable-web-security',
      ),
    });
    page = await browser.newPage();
  });

  test('serves the app through configured and plugin middleware unless a prepended handler responds', async () => {
    const origin = `http://localhost:${appPort}`;
    const response = await page.goto(origin);
    expect(response?.status()).toBe(200);
    await page.waitForFunction(() => document.body.innerText.includes('home'));
    expect(response?.headers()).toMatchObject({
      'x-config': 'test-config',
      'x-plugin': 'test-plugin',
      'x-push-middleware': 'test-middleware',
      'x-unshift-middleware': 'test-middleware',
    });

    const stopped = await fetch(`${origin}/middleware-stop`);
    expect(stopped.status).toBe(200);
    expect(await stopped.text()).toBe('handled before app');
    for (const name of ['x-config', 'x-plugin', 'x-push-middleware']) {
      expect(stopped.headers.has(name)).toBe(false);
    }
  });

  test('opens and refreshes each SPA deep link without visiting the homepage', async () => {
    const isolated = await createIsolatedTestApp(appDir);
    let server: unknown;
    try {
      const port = await getPort();
      server = await launchApp(
        isolated.appDir,
        port,
        {},
        { MODERN_TEST_DEEP_LINKS: '1' },
      );
      for (const [route, content] of [
        ['/a', 'A'],
        ['/b', 'B'],
      ]) {
        const tab = await browser.newPage();
        const url = `http://localhost:${port}${route}`;
        try {
          for (const navigate of [() => tab.goto(url), () => tab.reload()]) {
            const response = await navigate();
            // A refresh can revalidate the document already cached by the tab.
            expect([200, 304]).toContain(response?.status());
            expect(tab.url()).toBe(url);
            const main = await tab.waitForSelector('main', { visible: true });
            expect(await main?.evaluate(el => el.innerText)).toBe(content);
          }
        } finally {
          await tab.close();
        }
      }
    } finally {
      try {
        if (server) await killApp(server);
      } finally {
        await isolated.cleanup();
      }
    }
  });

  test('only the allowed origin can read a cross-origin JSON POST', async () => {
    const postFrom = async (host: string) => {
      const source = `http://${host}:${callerPort}`;
      expect((await page.goto(source))?.status()).toBe(200);
      expect(await page.evaluate(() => location.origin)).toBe(source);
      return page.evaluate(
        url =>
          fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'test',
            },
            body: JSON.stringify({ name: 'reader' }),
          }).then(
            async res => ({ status: res.status, data: await res.json() }),
            err => ({ error: err.name }),
          ),
        `http://localhost:${appPort}/api/cors`,
      );
    };
    expect(await postFrom('localhost')).toEqual({
      status: 200,
      data: { result: 'ok' },
    });
    expect(await postFrom('127.0.0.1')).toEqual({ error: 'TypeError' });
  });

  const homepageHeader = async (port: number) => {
    const response = await page.goto(`http://localhost:${port}`);
    expect(response?.status()).toBe(200);
    await page.waitForFunction(() => document.body.innerText.includes('home'));
    return response!.headers()['x-server-header'];
  };

  test('delivers custom server headers on the working homepage when configured', async () => {
    expect(await homepageHeader(appPort)).toBe('test-server-header');
  });

  test('still serves the homepage without the custom header when unconfigured', async () => {
    const isolated = await createIsolatedTestApp(appDir);
    let unconfigured: unknown;
    try {
      const port = await getPort();
      unconfigured = await launchApp(
        isolated.appDir,
        port,
        {},
        { MODERN_TEST_NO_HEADERS: '1' },
      );
      expect(await homepageHeader(port)).toBeUndefined();
    } finally {
      try {
        if (unconfigured) await killApp(unconfigured);
      } finally {
        await isolated.cleanup();
      }
    }
  });

  afterAll(async () => {
    try {
      try {
        await browser?.close();
      } finally {
        if (caller.listening) {
          caller.closeAllConnections();
          await new Promise<void>((resolve, reject) =>
            caller.close(err => (err ? reject(err) : resolve())),
          );
        }
      }
    } finally {
      try {
        if (app) await killApp(app);
      } finally {
        await isolated?.cleanup();
      }
    }
  });
});
