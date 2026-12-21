import { createServer, type ServerResponse } from 'node:http';
import path, { join } from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures');

const ordinaryUserAgent = 'Mozilla/5.0 Chrome/148.0.0.0';

async function startUserDataService() {
  const held = new Map<string, (response: ServerResponse) => void>();
  const server = createServer((request, response) => {
    const complete = held.get(request.url ?? '');
    if (complete) {
      complete(response);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No user data port');

  return {
    origin: `http://127.0.0.1:${address.port}`,
    hold(id: number) {
      let arrive!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>(resolve => {
        arrive = resolve;
      });
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      held.set(`/users/${id}`, response => {
        arrive();
        void released.then(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ name: `Catalog user ${id}`, age: id }));
        });
      });
      return { arrived, release };
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

describe('Streaming SSR', () => {
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>> | undefined;
  let appPort: number;
  let userData: Awaited<ReturnType<typeof startUserDataService>>;
  let browser: Browser;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(join(fixtureDir, 'streaming'));
    userData = await startUserDataService();
    appPort = await getPort();
    app = await launchApp(
      fixture.appDir,
      appPort,
      {},
      {
        TEST_DEFERRED_USER_ORIGIN: userData.origin,
      },
    );
    browser = await puppeteer.launch(launchOptions);
  });

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        if (app) await killApp(app);
      } finally {
        try {
          await userData?.close();
        } finally {
          await fixture?.cleanup();
        }
      }
    }
  });

  test('applies the streamed route stylesheet even when the same URL is prefetched', async () => {
    const reader = await browser.newPage();
    try {
      await reader.setJavaScriptEnabled(false);
      const response = await reader.goto(`http://localhost:${appPort}/about`);
      expect(response?.status()).toBe(200);
      expect(response?.headers()['x-custom-key']).toBe('123');
      const content = await reader.waitForSelector('.about div', {
        visible: true,
      });
      expect(await content?.evaluate(el => el.textContent)).toBe(
        'About content',
      );
      expect(await content?.evaluate(el => getComputedStyle(el).color)).toBe(
        'rgb(0, 0, 255)',
      );
      const matchingAssetWasPrefetched = await reader.$eval('.about', el => {
        const stylesheet = [...document.styleSheets].find(
          sheet =>
            sheet.href &&
            [...sheet.cssRules].some(
              rule =>
                rule instanceof CSSStyleRule &&
                el.matches(rule.selectorText) &&
                rule.style.color === 'blue',
            ),
        );
        return Boolean(
          stylesheet &&
          [
            ...document.querySelectorAll<HTMLLinkElement>(
              'link[rel="prefetch"]',
            ),
          ].some(link => link.href === stylesheet.href),
        );
      });
      expect(matchingAssetWasPrefetched).toBe(true);
    } finally {
      await reader.close();
    }
  });

  test('shows the streamed fallback while data is held and resolves this visit', async () => {
    const viewer = await browser.newPage();
    const pending = userData.hold(42);
    const origin = `http://localhost:${appPort}`;
    try {
      await viewer.setUserAgent(ordinaryUserAgent);
      const refetches: string[] = [];
      viewer.on('request', request => {
        if (
          !request.isNavigationRequest() &&
          new URL(request.url()).pathname === '/user/42'
        ) {
          refetches.push(request.url());
        }
      });
      const navigation = viewer.goto(`${origin}/user/42`);
      await Promise.race([
        pending.arrived,
        navigation.then(() => {
          throw new Error(
            'Document completed before the upstream request arrived',
          );
        }),
      ]);
      await viewer.waitForSelector('#loading', { visible: true });
      expect(await viewer.$eval('#loading', el => el.textContent)).toContain(
        'loading user data',
      );
      expect(await viewer.$('#data')).toBeNull();

      pending.release();
      const response = await navigation;
      expect(response?.status()).toBe(200);
      const documentView = await viewer.evaluate(
        html => {
          const original = new DOMParser().parseFromString(html, 'text/html');
          return {
            fallback: original.querySelector('#loading')?.textContent,
            data: original.querySelector('#data')?.textContent,
          };
        },
        await response!.text(),
      );
      expect(documentView.fallback).toContain('loading user data');
      expect(documentView.data).toBe('Catalog user 42-42');
      await viewer.waitForSelector('#data', { visible: true });
      expect(await viewer.$eval('#data', el => el.textContent)).toBe(
        'Catalog user 42-42',
      );
      expect(await viewer.$('#loading')).toBeNull();
      await viewer.locator('aria/Select user').click();
      await viewer.waitForFunction(
        () =>
          document.querySelector('output')?.textContent === 'Catalog user 42',
      );
      expect(refetches).toEqual([]);

      const homeContext = await browser.createBrowserContext();
      try {
        const home = await homeContext.newPage();
        expect((await home.goto(origin))?.status()).toBe(200);
        await home.evaluate(() => {
          document.body.dataset.visit = 'original';
        });
        await home.locator('#user-btn[aria-disabled="false"]').click();
        await home.waitForFunction(
          () => document.querySelector('#data')?.textContent === 'user1-18',
        );
        expect(home.url()).toBe(`${origin}/user/1`);
        expect(await home.$('#loading')).toBeNull();
        expect(await home.evaluate(() => document.body.dataset.visit)).toBe(
          'original',
        );
      } finally {
        await homeContext.close();
      }
    } finally {
      pending.release();
      await viewer.close();
    }
  });

  test.each([
    {
      name: 'a crawler',
      id: 43,
      userAgent: 'Mozilla/5.0 HeadlessChrome/152.0.0.0',
      explicit: false,
    },
    {
      name: 'an explicit all-ready request',
      id: 44,
      userAgent: ordinaryUserAgent,
      explicit: true,
    },
  ])(
    'waits for the resolved body before sending the document for $name',
    async ({ id, userAgent, explicit }) => {
      const viewer = await browser.newPage();
      const held = userData.hold(id);
      const probe = userData.hold(id + 10);
      const origin = `http://localhost:${appPort}`;
      const url = `${origin}/user/${id}`;
      let probePage: Page | undefined;
      let responseStarted = false;
      const additionalRequests: string[] = [];
      try {
        await viewer.setUserAgent(userAgent);
        if (explicit)
          await viewer.setExtraHTTPHeaders({ 'x-should-stream-all': 'true' });
        viewer.on('response', response => {
          if (
            response.url() === url &&
            response.request().isNavigationRequest()
          ) {
            responseStarted = true;
          }
        });
        viewer.on('request', request => {
          if (
            !request.isNavigationRequest() &&
            new URL(request.url()).pathname === `/user/${id}`
          ) {
            additionalRequests.push(request.url());
          }
        });
        const navigation = viewer.goto(url);
        void navigation.catch(() => {});
        await held.arrived;

        // A separate ordinary request can already receive its shell while both
        // upstream replies are held. Progress is established without sleeping.
        probePage = await browser.newPage();
        await probePage.setUserAgent(ordinaryUserAgent);
        const probeNavigation = probePage.goto(`${origin}/user/${id + 10}`);
        void probeNavigation.catch(() => {});
        await probe.arrived;
        await probePage.waitForSelector('#loading', { visible: true });
        const sentBeforeUpstreamFinished = responseStarted;
        probe.release();
        held.release();
        await probeNavigation;
        await probePage.close();
        probePage = undefined;
        await viewer.bringToFront();

        const response = await navigation;
        expect(response?.status()).toBe(200);
        const documentView = await viewer.evaluate(
          html => {
            const original = new DOMParser().parseFromString(html, 'text/html');
            return {
              data: original.querySelector('#data')?.textContent,
              hasLoading: Boolean(original.querySelector('#loading')),
            };
          },
          await response!.text(),
        );
        expect(sentBeforeUpstreamFinished).toBe(false);
        expect(documentView).toEqual({
          data: `Catalog user ${id}-${id}`,
          hasLoading: false,
        });
        await viewer.waitForSelector('#data', { visible: true });
        expect(await viewer.$eval('#data', el => el.textContent)).toBe(
          `Catalog user ${id}-${id}`,
        );
        await viewer.locator('aria/Select user').click();
        await viewer.waitForFunction(
          name => document.querySelector('output')?.textContent === name,
          {},
          `Catalog user ${id}`,
        );
        expect(additionalRequests).toEqual([]);
      } finally {
        probe.release();
        held.release();
        await Promise.all([viewer.close(), probePage?.close()]);
      }
    },
  );

  test('error thrown in loader', async () => {
    const viewer = await browser.newPage();
    try {
      const response = await viewer.goto(`http://localhost:${appPort}/error`, {
        waitUntil: 'networkidle0',
      });
      expect(await response!.text()).toMatch(
        /Something went wrong!.*error occurs/,
      );
    } finally {
      await viewer.close();
    }
  });

  test.each([
    { mode: 'root', id: 61 },
    { mode: 'nested', id: 62 },
    { mode: 'complete', id: 0 },
  ])(
    'hydrates the appropriate layout with $mode data',
    async ({ mode, id }) => {
      const viewer = await browser.newPage();
      const url = `http://localhost:${appPort}/hydration?pending-layout=${mode}`;
      const pending = id ? userData.hold(id) : undefined;
      const loaderRequests: string[] = [];
      const isLoaderVisit = (request: import('puppeteer').HTTPRequest) =>
        !request.isNavigationRequest() &&
        new URL(request.url()).pathname === '/hydration';
      viewer.on('request', request => {
        if (isLoaderVisit(request)) loaderRequests.push(request.url());
      });
      try {
        await viewer.setUserAgent(ordinaryUserAgent);
        const firstLoad = pending
          ? viewer.waitForRequest(isLoaderVisit, { timeout: 12000 })
          : undefined;
        void firstLoad?.catch(() => {});
        expect((await viewer.goto(url))?.status()).toBe(200);
        if (pending) {
          await firstLoad;
          await pending.arrived;
          const placeholder = `#${mode}-hydration-loading`;
          // The hydrated loading component updates the message while it waits.
          // Finding the server-rendered placeholder alone would not prove it ran.
          await viewer.waitForFunction(
            (selector, message) =>
              document.querySelector(selector)?.textContent === message,
            {},
            placeholder,
            `Retrieving ${mode} data`,
          );
          await viewer.waitForSelector(placeholder, { visible: true });
          expect(await viewer.$('#hydration-page')).toBeNull();
          if (mode === 'nested') {
            expect(await viewer.$('#root-hydration-loading')).toBeNull();
            const root = await viewer.waitForSelector('#stream-root-title', {
              visible: true,
            });
            expect(await root?.evaluate(el => el.textContent)).toBe(
              'Root layout',
            );
          }
          pending.release();
        }
        await viewer.locator('aria/Show hydration details').click();
        const details = await viewer.waitForSelector('#hydration-page output', {
          visible: true,
        });
        expect(await details?.evaluate(el => el.textContent)).toBe(
          'Details are ready',
        );
        expect(
          await viewer.$eval('#stream-root-title', el => el.textContent),
        ).toBe(mode === 'root' ? 'Catalog user 61' : 'Root layout');
        expect(
          await viewer.$eval('#stream-nested-title', el => el.textContent),
        ).toBe(mode === 'nested' ? 'Catalog user 62' : 'Hydrated layout');
        expect(
          await viewer.$('#root-hydration-loading, #nested-hydration-loading'),
        ).toBeNull();
        if (!pending) {
          expect(loaderRequests).toEqual([]);
        }
      } finally {
        pending?.release();
        await viewer.close();
      }
    },
  );
});
