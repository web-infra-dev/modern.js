import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import path, { join } from 'path';
import puppeteer, {
  type Browser,
  type HTTPRequest,
  type HTTPResponse,
  type Page,
} from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures');

describe('Traditional SSR', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let appPort: number;
  let page: Page;
  let browser: Browser;
  let serverOutput = '';

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(join(fixtureDir, 'base'));
    appPort = await getPort();
    app = await launchApp(fixture.appDir, appPort, {
      onStdout: (message: string) => {
        serverOutput += message;
      },
    });

    browser = await puppeteer.launch(launchOptions as any);
    page = await browser.newPage();
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup();
  });

  test('exposes only selected request headers to the browser context', async () => {
    const visit = await browser.newPage();
    const privateValue = randomUUID();
    const loaderValue = randomUUID();
    try {
      await visit.setExtraHTTPHeaders({
        'x-private-probe': privateValue,
        'x-loader-test': loaderValue,
      });
      const response = await visit.goto(
        `http://localhost:${appPort}/abort?no-cache=1`,
      );
      expect(response?.status()).toBe(200);
      expect(await response!.text()).not.toContain(privateValue);
      expect(await visit.$eval('#loader-result', el => el.textContent)).toBe(
        `loader-result:GET:${loaderValue}:false`,
      );
      await expect
        .poll(
          async () => {
            await visit.click('button');
            const text = await visit.$eval('output', el => el.textContent);
            return text && JSON.parse(text);
          },
          { timeout: 15000 },
        )
        .toEqual({ host: `localhost:${appPort}` });
    } finally {
      await visit.close();
    }
  });

  test.each(['GET', 'POST'])(
    '%s SSR preserves loader headers and GET method',
    async method => {
      const response = await fetch(
        `http://localhost:${appPort}/abort?no-cache=1`,
        { method, headers: { 'x-loader-test': 'preserved' } },
      );
      expect(response.status).toBe(200);
      const result = await page.evaluate(
        html =>
          new DOMParser()
            .parseFromString(html, 'text/html')
            .querySelector('#loader-result')?.textContent,
        await response.text(),
      );
      expect(result).toBe('loader-result:GET:preserved:false');
    },
  );

  test('aborts the loader signal when the SSR client disconnects', async () => {
    const id = randomUUID();
    const request = get(
      `http://localhost:${appPort}/abort?no-cache=1&id=${id}`,
      response => response.resume(),
    );
    const closed = new Promise<void>(resolve => request.once('close', resolve));
    // Destroying an unfinished HTTP request emits ECONNRESET.
    const errors: Error[] = [];
    request.on('error', error => errors.push(error));

    try {
      await expect
        .poll(() => serverOutput, { timeout: 5000 })
        .toContain(`loader-started:${id}:false`);
      request.destroy();
      await closed;
      await expect
        .poll(() => serverOutput, { timeout: 5000 })
        .toContain(`loader-aborted:${id}:true`);
      expect(
        errors.every(error => 'code' in error && error.code === 'ECONNRESET'),
      ).toBe(true);
    } finally {
      request.destroy();
      await closed;
    }
  });

  test('renders dynamic loader data on direct visits and in-document navigation', async () => {
    const direct = await browser.newPage();
    try {
      const response = await direct.goto(
        `http://localhost:${appPort}/user/23`,
        { waitUntil: 'networkidle0' },
      );
      expect(response?.status()).toBe(200);
      expect(
        await direct.evaluate(
          html =>
            new DOMParser()
              .parseFromString(html, 'text/html')
              .querySelector('#data')?.textContent,
          await response!.text(),
        ),
      ).toBe('user23-18');
      expect(await direct.$eval('#data', el => el.textContent)).toBe(
        'user23-18',
      );
    } finally {
      await direct.close();
    }
    const navigation = await browser.newPage();
    try {
      await navigation.goto(`http://localhost:${appPort}/`, {
        waitUntil: 'networkidle0',
      });
      const start = await navigation.evaluateHandle(() => document);
      await navigation.click('#user-btn');
      await navigation.waitForSelector('#data', { visible: true });
      expect(new URL(navigation.url()).pathname).toBe('/user/1');
      expect(await navigation.$eval('#data', el => el.textContent)).toBe(
        'user1-18',
      );
      expect(await start.evaluate(doc => doc === document)).toBe(true);
    } finally {
      await navigation.close();
    }
  });

  test('delivers loader errors to route boundaries and redirects before rendering', async () => {
    const origin = `http://localhost:${appPort}`;
    const failed = await fetch(`${origin}/error?no-cache=1`);
    expect(failed.status).toBe(500);
    expect(
      await page.evaluate(
        html => {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          return doc.querySelector('.error')?.textContent;
        },
        await failed.text(),
      ),
    ).toBe('error occurs');
    const navigation = await browser.newPage();
    try {
      await navigation.goto(origin, { waitUntil: 'networkidle0' });
      const original = await navigation.evaluateHandle(() => document);
      await navigation.click('#error-btn');
      await navigation.waitForSelector('.error', { visible: true });
      expect(await navigation.$eval('.error', el => el.textContent)).toBe(
        'error occurs',
      );
      expect(new URL(navigation.url()).pathname).toBe('/error');
      expect(await original.evaluate(doc => doc === document)).toBe(true);
    } finally {
      await navigation.close();
    }
    const redirect = await fetch(`${origin}/redirect`, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    expect(new URL(redirect.headers.get('location')!, origin).href).toBe(
      origin + '/',
    );
    const destination = await browser.newPage();
    try {
      await destination.setJavaScriptEnabled(false);
      const response = await destination.goto(origin + '/redirect');
      expect(response?.status()).toBe(200);
      expect(destination.url()).toBe(origin + '/');
      const text = await destination.$eval('body', body => body.innerText);
      expect(text).toContain('Root layout');
      expect(text).not.toContain('Redirect page');
    } finally {
      await destination.close();
    }
  });

  test('reuses fresh documents without caching bypassed or opted-out renders', async () => {
    const visit = async (route: string) => {
      const response = await fetch(`http://localhost:${appPort}${route}`);
      expect(response.status).toBe(200);
      const count = await page.evaluate(
        html =>
          new DOMParser()
            .parseFromString(html, 'text/html')
            .querySelector('footer')?.textContent,
        await response.text(),
      );
      expect(count).toMatch(/^count:\d+$/);
      return { count, status: response.headers.get('x-render-cache') };
    };
    const route = `/user/cache-${randomUUID()}`;
    const cold = await visit(route);
    expect(cold.status).toBe('miss');
    const hit = await visit(route);
    expect(hit).toEqual({ count: cold.count, status: 'hit' });
    expect((await visit(route + '?no-cache=1')).count).not.toBe(cold.count);
    expect(await visit(route)).toEqual(hit);
    const first = await visit('/no-ssr-cache');
    const second = await visit('/no-ssr-cache');
    expect(second.count).not.toBe(first.count);
  });

  async function expectVisibleRegions(visit: Page, ids: string[]) {
    const hidden = await visit.evaluate(
      ids =>
        ids.filter(id => {
          const element = document.getElementById(id);
          const options = { opacityProperty: true, visibilityProperty: true };
          if (
            !element?.checkVisibility(options) ||
            !element.offsetWidth ||
            !element.offsetHeight
          ) {
            return true;
          }
          // innerText includes text inside fully transparent descendants.
          const walker = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
          );
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (
              node.textContent?.trim() &&
              !node.parentElement?.checkVisibility(options)
            ) {
              return true;
            }
          }
          return false;
        }),
      ids,
    );
    expect(hidden, 'Regions hidden from the reader').toEqual([]);
  }

  // Replay the exact document without hydration. Another navigation can warm
  // the server's lazy component and return different Suspense fallbacks.
  async function initialRegions(response: HTTPResponse, ids: string[]) {
    const first = await browser.newPage();
    try {
      await first.setJavaScriptEnabled(false);
      const html = await response.text();
      await first.setContent(
        html.replace('<head>', `<head><base href="${response.url()}">`),
      );
      await expectVisibleRegions(first, ids);
      return await first.evaluate(() => {
        const text = (id: string) => document.getElementById(id)?.innerText;
        return {
          call: text('call'),
          fast: text('fast'),
          slow: text('slow'),
          broken: text('broken'),
          lazy: text('lazy'),
        };
      });
    } finally {
      await first.close();
    }
  }

  test('preserves the first render and recovers deferred regions with one request', async () => {
    const visit = await browser.newPage();
    const errors: string[] = [];
    const loads: HTTPRequest[] = [];
    visit.on('pageerror', error => errors.push(String(error)));
    visit.on('request', request => {
      if (new URL(request.url()).searchParams.has('__loader')) {
        loads.push(request);
      }
    });
    try {
      const url = `http://localhost:${appPort}/deferred?no-cache=1`;
      const regions = ['call', 'fast', 'slow', 'broken'];
      // Capture both server-rendered nodes before hydration can replace them.
      await visit.evaluateOnNewDocument(() => {
        const observer = new MutationObserver(() => {
          const call = document.getElementById('call');
          const fast = document.getElementById('fast');
          if (!call || !fast) return;
          observer.disconnect();
          Object.assign(window, { firstCall: call, firstFast: fast });
        });
        observer.observe(document, { childList: true, subtree: true });
      });
      const response = await visit.goto(url, { waitUntil: 'networkidle0' });
      expect(response?.status()).toBe(200);
      const initial = await initialRegions(response!, regions);
      expect(initial.call).toMatch(/^call \d+$/);
      expect(initial.fast).toBe(`fast from ${initial.call}`);
      expect(initial.slow).toBe('loading');
      expect(initial.broken).toBe('loading');

      await visit.waitForFunction(
        () =>
          document.getElementById('slow')?.innerText !== 'loading' &&
          document.getElementById('broken')?.innerText !== 'loading',
      );
      await expectVisibleRegions(visit, regions);
      const current = await visit.evaluate(() => ({
        retainedCall:
          Reflect.get(window, 'firstCall') === document.getElementById('call'),
        retainedFast:
          Reflect.get(window, 'firstFast') === document.getElementById('fast'),
        call: document.getElementById('call')?.innerText,
        fast: document.getElementById('fast')?.innerText,
        slow: document.getElementById('slow')?.innerText,
        broken: document.getElementById('broken')?.innerText,
      }));
      expect(loads).toHaveLength(1);
      const body = await loads[0].response()?.text();
      expect(current.slow).toMatch(/^slow from call \d+$/);
      expect(current).toEqual({
        retainedCall: true,
        retainedFast: true,
        call: initial.call,
        fast: initial.fast,
        slow: body?.match(/slow from call \d+/)?.[0],
        broken: 'error',
      });
      expect(errors).toEqual([]);
    } finally {
      await visit.close();
    }
  });

  test('reports one extra fallback when a lazy component and deferred data both suspend', async () => {
    const visit = await browser.newPage();
    const errors: string[] = [];
    visit.on('pageerror', error => errors.push(String(error)));
    try {
      const url = `http://localhost:${appPort}/deferred-lazy?no-cache=1`;
      const regions = ['slow', 'lazy'];
      const response = await visit.goto(url, { waitUntil: 'networkidle0' });
      expect(response?.status()).toBe(200);
      const initial = await initialRegions(response!, regions);
      expect(initial.slow).toBe('loading');
      expect(initial.lazy).toBe('loading');
      await visit.waitForFunction(
        () =>
          document.getElementById('slow')?.innerText !== 'loading' &&
          document.getElementById('lazy')?.innerText !== 'loading',
      );
      await expectVisibleRegions(visit, regions);
      const current = await visit.evaluate(() => ({
        slow: document.getElementById('slow')?.innerText,
        lazy: document.getElementById('lazy')?.innerText,
        content: document.getElementById('lazy')?.closest('main')?.innerText,
      }));
      expect(current.slow).toBe('slow loaded');
      expect(current.lazy).toBe('lazy loaded');
      expect(current.content).not.toMatch(/^loading$/m);
      expect(errors).toEqual([
        expect.stringContaining(
          'renderToString" which does not support Suspense',
        ),
      ]);
    } finally {
      await visit.close();
    }
  });
});
