import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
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
  test('string SSR renders deferred data that settles within deferredDataTimeout', async () => {
    const html = await (
      await fetch(`http://localhost:${appPort}/deferred?no-cache=1`)
    ).text();
    expect(html).toContain('<p id="fast">fast from call');
    expect(html).toContain('<p id="slow">loading</p>');
    expect(html).toContain('<p id="broken">loading</p>');
    // `/` is escaped by the serializer
    expect(html).toContain(
      '"deferredPending":{"deferred\\u002Fpage":["slow","broken"]}',
    );
    expect(html).not.toContain('slow from call');
  });

  test('the browser loads only the pending deferred data for its region', async () => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(`http://localhost:${appPort}/deferred?no-cache=1`, {
      waitUntil: ['networkidle0'],
    });
    await page.waitForFunction(
      () => document.getElementById('slow')?.textContent !== 'loading',
    );
    const text = (id: string) =>
      page.$eval(`#${id}`, element => element.textContent);
    const serverCall = Number((await text('call'))!.replace('call ', ''));
    expect(await text('fast')).toBe(`fast from call ${serverCall}`);
    // loaded by the extra loader request (which may run in a separate server bundle
    // instance, so its call counter is not comparable with the SSR one)
    expect(await text('slow')).toMatch(/^slow from call \d+$/);
    expect(await text('broken')).toBe('error');
    expect(errors.join('\n')).toBe('');
  });

  test('a boundary left at its fallback for another reason is still reported', async () => {
    const lazyPage = await browser.newPage();
    const errors: string[] = [];
    lazyPage.on('pageerror', error => errors.push(String(error)));
    await lazyPage.goto(
      `http://localhost:${appPort}/deferred-lazy?no-cache=1`,
      { waitUntil: ['networkidle0'] },
    );
    await lazyPage.waitForFunction(
      () =>
        document.getElementById('slow')?.textContent === 'slow loaded' &&
        document.getElementById('lazy')?.textContent === 'lazy loaded',
    );
    // one deferred value is pending, so one of the two fallback errors is expected
    expect(errors).toHaveLength(1);
    await lazyPage.close();
  });
});
