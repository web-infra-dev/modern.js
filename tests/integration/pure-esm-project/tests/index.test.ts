import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const sourceAppDir = path.resolve(__dirname, '..');

async function expectApiInfo(origin: string, search = '', addRes = 3) {
  const route = `/api/info${search}`;
  const response = await fetch(`${origin}${route}`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(response.status, `GET ${route}`).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^application\/json\b/i);
  expect(await response.json(), `GET ${route}`).toEqual({
    company: 'bytedance',
    addRes,
    url: route,
    user: 'modern.js',
  });
}

async function expectStreamingVisit(
  browser: Browser,
  origin: string,
  dataServer: ReturnType<typeof createServer>,
  name: string,
) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent({
      userAgent: (await browser.userAgent()).replace(
        'HeadlessChrome/',
        'Chrome/',
      ),
    });
    const url = new URL('/', origin);
    url.searchParams.set('name', name);
    url.searchParams.set('hold', '');
    const upstream = once(dataServer, 'request', {
      signal: AbortSignal.timeout(15_000),
    }) as Promise<[IncomingMessage, ServerResponse]>;
    const navigation = page.goto(url.href, {
      waitUntil: 'load',
      timeout: 30_000,
    });
    void navigation.catch(() => {});
    const [request, pending] = await upstream;
    let documentMarker: string | undefined;
    try {
      expect(new URL(request.url!, origin).searchParams.get('name')).toBe(name);
      try {
        await page.waitForSelector('#loading', {
          visible: true,
          timeout: 8_000,
        });
        expect(
          await page.$eval('#item', node => (node as HTMLElement).innerText),
        ).toContain('User info:');
        expect(await page.$('#data')).toBeNull();
        documentMarker = await page.$eval('html', element => {
          const marker = crypto.randomUUID();
          element.dataset.visit = marker;
          return marker;
        });
      } catch (error) {
        // Run the same completion checks in all-ready mode before reporting a missing early shell.
        if (!(error instanceof Error) || error.name !== 'TimeoutError')
          throw error;
      }
    } finally {
      pending.setHeader('Content-Type', 'application/json');
      pending.end(JSON.stringify({ name, age: 24 }));
    }
    const response = await navigation;
    expect(response?.status()).toBe(200);
    const html = (await response!.text()).replace(/<!--.*?-->/gs, '');
    expect(html).toContain(`name: ${name}, age: 24`);
    await page.waitForSelector('#data', { visible: true, timeout: 12_000 });
    expect(await page.$eval('#data', node => node.textContent)).toBe(
      `name: ${name}, age: 24`,
    );
    expect(page.url()).toBe(url.href);
    if (documentMarker) {
      expect(html).toContain('<div id="item">User info:');
      expect(html).toContain('<div id="loading">loading user data ...</div>');
      expect(await page.$eval('html', element => element.dataset.visit)).toBe(
        documentMarker,
      );
    }
    return Boolean(documentMarker);
  } finally {
    await page.close();
  }
}

for (const stage of ['dev', 'prod'] as const) {
  describe(`pure ESM in ${stage}`, () => {
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let origin: string;
    const dataServer = createServer();

    beforeAll(async () => {
      fixture = await createIsolatedTestApp(sourceAppDir);
      if (stage === 'dev') {
        for (const file of ['module-resolution.ts', 'ts-syntax.ts']) {
          await fs.copyFile(
            path.join(__dirname, 'fixtures', file),
            path.join(fixture.appDir, 'api/lambda', file),
          );
        }
      }
      const listening = once(dataServer, 'listening');
      dataServer.listen(0, '127.0.0.1');
      await listening;
      const address = dataServer.address();
      if (!address || typeof address === 'string')
        throw new Error('Expected a TCP data server');
      const env = {
        TEST_PURE_ESM_DATA_URL: `http://127.0.0.1:${address.port}`,
      };
      const port = await getPort();
      origin = `http://127.0.0.1:${port}`;
      if (stage === 'dev') {
        app = await launchApp(fixture.appDir, port, {}, env);
      } else {
        const build = await modernBuild(fixture.appDir);
        expect(build.code, build.stderr || build.stdout).toBe(0);
        app = await modernServe(fixture.appDir, port, {
          env: { ...env, NODE_ENV: 'production', PORT: String(port) },
        });
      }
    });

    const expectReady = async () => {
      await expect
        .poll(
          async () => {
            try {
              return (
                await fetch(`${origin}/user`, {
                  method: 'HEAD',
                  signal: AbortSignal.timeout(1_000),
                })
              ).ok;
            } catch {
              return false;
            }
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    };

    const getBrowser = async () => {
      browser ??= await puppeteer.launch({ ...launchOptions, headless: true });
      return browser;
    };

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        if (app) await killApp(app, true);
        dataServer.closeAllConnections();
        if (dataServer.listening)
          await new Promise<void>(resolve => dataServer.close(() => resolve()));
        await fixture?.cleanup();
      }
    });

    test('streams the homepage shell before its request data', async () => {
      await expectReady();
      const browser = await getBrowser();
      const names = ['first-visitor', 'second-visitor'];
      const streamed: string[] = [];
      for (const name of names) {
        if (await expectStreamingVisit(browser, origin, dataServer, name)) {
          streamed.push(name);
        }
      }
      expect(
        streamed,
        `${stage} must deliver the visible shell while loader data is still held`,
      ).toEqual(names);
    });

    test('navigates to the homepage with its loader data in the same document', async () => {
      await expectReady();
      const browser = await getBrowser();
      const page = await browser.newPage();
      try {
        await page.setUserAgent({
          userAgent: (await browser.userAgent()).replace(
            'HeadlessChrome/',
            'Chrome/',
          ),
        });
        const entry = await page.goto(`${origin}/user`, {
          waitUntil: 'load',
          timeout: 30_000,
        });
        expect(entry?.status()).toBe(200);
        const link = await page.waitForSelector(
          '[data-ready="true"] #home-btn',
          {
            visible: true,
            timeout: 15_000,
          },
        );
        const marker = await page.$eval('html', element => {
          const value = crypto.randomUUID();
          element.dataset.visit = value;
          return value;
        });
        const destination = new URL('/?name=modernjs', origin);
        // Observe the destination response whether the click fetches data or
        // loads a document, so both paths can first demonstrate a valid landing.
        const [response] = await Promise.all([
          page.waitForResponse(
            candidate => {
              const url = new URL(candidate.url());
              return (
                url.origin === destination.origin &&
                url.pathname === destination.pathname &&
                url.searchParams.get('name') === 'modernjs'
              );
            },
            { timeout: 15_000 },
          ),
          link!.click(),
        ]);
        expect(response.status()).toBe(200);
        const data = await page.waitForSelector('#data', {
          visible: true,
          timeout: 15_000,
        });
        expect(await data!.evaluate(element => element.textContent)).toBe(
          'name: modernjs, age: 18',
        );
        expect(page.url()).toBe(destination.href);
        expect(
          await page.$eval('html', element => element.dataset.visit),
          `${stage} must keep the original document after clicking the link`,
        ).toBe(marker);
        expect(response.request().resourceType()).not.toBe('document');
        const contentType = response.headers()['content-type'];
        expect(contentType).toBeTruthy();
        expect(contentType).not.toMatch(/text\/html/i);
      } finally {
        await page.close();
      }
    });

    test('serves request-specific BFF JSON from ESM and aliased dependencies', async () => {
      await expectReady();
      await expectApiInfo(origin);
      await expectApiInfo(origin, '?increment=7', 8);
    });

    if (stage === 'dev') {
      test('resolves extensionless imports and aliased JS specifiers from data URLs', async () => {
        await expectReady();
        await expectApiInfo(origin);
        const response = await fetch(`${origin}/api/module-resolution`, {
          signal: AbortSignal.timeout(5_000),
        });
        expect(response.status, 'GET /api/module-resolution').toBe(200);
        expect(response.headers.get('content-type')).toMatch(
          /^application\/json\b/i,
        );
        expect(await response.json()).toEqual({
          relative: 'modern.js',
          aliasFromData: 'developer',
        });
      });

      test('returns request-specific TypeScript values from a static service import', async () => {
        await expectReady();
        // Check an unrelated BFF handler before the target so a broken import
        // cannot be mistaken for a failed development server.
        await expectApiInfo(origin);

        for (const [query, result] of [
          ['', '1-svc-modern.js'],
          ['?color=red', '0-svc-modern.js'],
          ['?name=visitor', '1-visitor-modern.js'],
        ]) {
          const route = `/api/ts-syntax${query}`;
          const response = await fetch(`${origin}${route}`, {
            signal: AbortSignal.timeout(5_000),
          });
          expect(response.status, `GET ${route}`).toBe(200);
          expect(response.headers.get('content-type')).toMatch(
            /^application\/json\b/i,
          );
          expect(await response.json(), `GET ${route}`).toEqual({ result });
        }
      });
    }
  });
}
