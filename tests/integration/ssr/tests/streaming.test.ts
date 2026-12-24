import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import path, { join } from 'path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures');

describe('Streaming SSR', () => {
  const dataServer = createServer();
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let appPort: number;
  let browser: Browser;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(join(fixtureDir, 'streaming'));
    appPort = await getPort();
    const listening = once(dataServer, 'listening');
    dataServer.listen(0, '127.0.0.1');
    await listening;
    const address = dataServer.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected TCP data server');
    app = await launchApp(
      fixture.appDir,
      appPort,
      {},
      { STREAMING_TEST_DATA_URL: `http://127.0.0.1:${address.port}` },
    );

    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
    if (app) {
      await killApp(app);
    }
    dataServer.closeAllConnections();
    if (dataServer.listening)
      await new Promise<void>((resolve, reject) =>
        dataServer.close(error => (error ? reject(error) : resolve())),
      );
    await fixture?.cleanup();
  });

  test('shows pending UI before deferred data is released', async () => {
    const visit = await browser.newPage();
    try {
      await visit.setUserAgent(
        (await browser.userAgent()).replace('HeadlessChrome/', 'Chrome/'),
      );
      const upstream = once(dataServer, 'request', {
        signal: AbortSignal.timeout(15000),
      });
      const navigation = visit.goto(`http://localhost:${appPort}/user/held`);
      const [, data] = await upstream;
      try {
        await visit.waitForSelector('#loading', {
          visible: true,
          timeout: 8000,
        });
        expect(await visit.$('#data')).toBeNull();
      } finally {
        (data as ServerResponse).end(
          JSON.stringify({ name: 'released user', age: 24 }),
        );
        await navigation;
      }
      await visit.waitForSelector('#data', { visible: true });
      expect(await visit.$eval('#data', el => el.textContent)).toBe(
        'released user-24',
      );
      expect(await visit.$('#loading')).toBeNull();
    } finally {
      await visit.close();
    }
  });

  test('renders deferred results on navigation and reports rejected data in the document', async () => {
    const nav = await browser.newPage();
    try {
      await nav.goto(`http://localhost:${appPort}/`, {
        waitUntil: 'networkidle0',
      });
      const original = await nav.evaluateHandle(() => document);
      await nav.click('#user-btn');
      await nav.waitForSelector('#data', { visible: true });
      expect(await nav.$eval('#data', el => el.textContent)).toBe('user1-18');
      expect(new URL(nav.url()).pathname).toBe('/user/1');
      expect(await original.evaluate(doc => doc === document)).toBe(true);
      const failed = await fetch(`http://localhost:${appPort}/error`, {
        headers: { 'user-agent': 'HeadlessChrome/152.0.0.0' },
      });
      const text = await nav.evaluate(
        html => {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          return Array.from(doc.querySelectorAll('p')).map(
            el => el.textContent,
          );
        },
        await failed.text(),
      );
      expect(text).toContain('Something went wrong! error occurs');
    } finally {
      await nav.close();
    }
  });

  test.each(['root', 'nested', 'complete'] as const)(
    'hydrates the document using the matching layout fallback: %s',
    async missing => {
      const visit = await browser.newPage();
      const requests: string[] = [];
      const warnings: string[] = [];
      visit.on('console', msg => {
        if (msg.text().includes('No `HydrateFallback`'))
          warnings.push(msg.text());
      });
      const routeId = missing === 'root' ? 'layout' : 'hydration/layout';
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      try {
        await visit.setRequestInterception(true);
        visit.on('request', req => {
          const id = new URL(req.url()).searchParams.get('__loader');
          if (id) requests.push(id);
          if (missing !== 'complete' && req.isNavigationRequest()) {
            // Only the document lacks the data. A subsequent loader request can resolve it.
            void req.continue({
              headers: { ...req.headers(), 'x-missing-layout': missing },
            });
          } else if (missing !== 'complete' && id === routeId) {
            void released.then(() => req.continue());
          } else void req.continue();
        });
        const response = await visit.goto(
          `http://localhost:${appPort}/hydration`,
          { waitUntil: 'domcontentloaded' },
        );
        expect(response?.status()).toBe(200);
        const initial = await visit.evaluate(
          html => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            return {
              root: !!doc.querySelector('#root-hydration-loading'),
              nested: !!doc.querySelector('#nested-hydration-loading'),
              page: !!doc.querySelector('#hydration-page'),
            };
          },
          await response!.text(),
        );
        expect(initial).toEqual({
          root: missing === 'root',
          nested: missing === 'nested',
          page: missing === 'complete',
        });
        if (missing !== 'complete') {
          await expect
            .poll(() => requests.includes(routeId), { timeout: 15000 })
            .toBe(true);
          await visit.waitForSelector(`#${missing}-hydration-loading`, {
            visible: true,
          });
          expect(await visit.$('#hydration-page')).toBeNull();
          if (missing === 'nested')
            expect(await visit.$eval('body', body => body.innerText)).toContain(
              'Root layout',
            );
        }
        release();
        await visit.waitForSelector('#hydration-page button', {
          visible: true,
        });
        await expect
          .poll(
            async () => {
              await visit.click('#hydration-page button');
              return visit.$eval(
                '#hydration-page button',
                el => el.textContent,
              );
            },
            { timeout: 15000 },
          )
          .toBe('Confirmed');
        expect(
          await visit.$eval('#hydration-layout', el => el.textContent),
        ).toContain('Hydrated layout');
        expect(
          await visit.$('#root-hydration-loading, #nested-hydration-loading'),
        ).toBeNull();
        expect(requests).toEqual(missing === 'complete' ? [] : [routeId]);
        expect(warnings).toEqual([]);
      } finally {
        release();
        await visit.close();
      }
    },
  );
});
