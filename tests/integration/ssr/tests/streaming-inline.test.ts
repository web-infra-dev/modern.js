import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const source = path.resolve(__dirname, '../fixtures/streaming-inline');

// Only this suite launches the streaming-inline fixture. Each test gets a fresh page.
let app: ChildProcess | undefined;
let browser: Browser | undefined;
let port: number;
beforeAll(async () => {
  port = await getPort();
  app = await launchApp(source, port);
  browser = await puppeteer.launch(launchOptions as any);
});
afterAll(async () => {
  await browser?.close();
  if (app) await killApp(app);
});

test('reads the JSON request context after a custom streaming entry hands off the page', async () => {
  const page = await browser!.newPage();
  try {
    const visitor = randomUUID();
    await page.setExtraHTTPHeaders({ 'x-visitor': visitor });
    const response = await page.goto(`http://localhost:${port}/user/31`);
    expect(response?.status()).toBe(200);
    expect(
      await page.evaluate(
        (html, value) => {
          const scripts = Array.from(
            new DOMParser().parseFromString(html, 'text/html').scripts,
          );
          const withValue = scripts.filter(s => s.textContent?.includes(value));
          return withValue.map(script =>
            script.type === 'application/json'
              ? JSON.parse(script.textContent!).context?.request?.headers?.[
                  'x-visitor'
                ]
              : 'executable',
          );
        },
        await response!.text(),
        visitor,
      ),
    ).toEqual([visitor]);
    await page.waitForFunction(
      () => document.querySelector('#data')?.textContent === 'user31-18',
    );
    await expect
      .poll(
        async () => {
          await page.click('#show-visitor');
          return page.$eval('output', el => el.textContent);
        },
        { timeout: 15000 },
      )
      .toBe(visitor);
  } finally {
    await page.close();
  }
});

test('applies the prefetched route stylesheet to the custom streaming response', async () => {
  const visit = await browser!.newPage();
  const url = `http://localhost:${port}/about`;
  try {
    await visit.setJavaScriptEnabled(false);
    const response = await visit.goto(url);
    expect(response?.status()).toBe(200);
    expect(response!.headers()['x-custom-key']).toBe('123');
    expect(await visit.$eval('.about', el => el.textContent)).toContain(
      'About content',
    );
    const observed = await visit.evaluate(() => {
      const prefetch = new Set(
        Array.from(
          document.querySelectorAll<HTMLLinkElement>('link[rel="prefetch"]'),
          link => link.href,
        ),
      );
      const matched = Array.from(document.styleSheets).filter(
        sheet => sheet.href && prefetch.has(sheet.href),
      );
      const color = () =>
        getComputedStyle(document.querySelector('.about')!).color;
      const styled = color();
      for (const sheet of matched) sheet.disabled = true;
      return { styled, afterDisablingPrefetchedStyles: color() };
    });
    expect(observed.styled).toBe('rgb(0, 0, 255)');
    expect(observed.afterDisablingPrefetchedStyles).not.toBe(observed.styled);
    const reporter = await visit.evaluate(
      () =>
        Array.from(
          document.querySelectorAll('script[type="application/json"]'),
          s => JSON.parse(s.textContent!),
        ).find(value => value?.context?.request?.pathname === '/about')?.context
          .reporter,
    );
    expect(reporter).toEqual({ sessionId: 'inline-session' });
  } finally {
    await visit.close();
  }
});

test.each(['crawler', 'explicit header'])(
  'delivers completed data to the document and client for %s',
  async trigger => {
    const visit = await browser!.newPage();
    const name = 'R&D "small" < medium';
    const requests: string[] = [];
    visit.on('request', req => {
      if (new URL(req.url()).searchParams.has('__loader'))
        requests.push(req.url());
    });
    try {
      const ua = await browser.userAgent();
      if (trigger === 'crawler')
        await visit.setUserAgent('Mozilla/5.0 HeadlessChrome/152.0.0.0');
      else {
        await visit.setUserAgent(ua.replace('HeadlessChrome/', 'Chrome/'));
        await visit.setExtraHTTPHeaders({ 'x-should-stream-all': 'true' });
      }
      const res = await visit.goto(`http://localhost:${port}/user/caption`);
      expect(res?.status()).toBe(200);
      const initial = await visit.evaluate(
        (html, value) => {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const content = doc.querySelector('#data');
          // Count completion messages for this business field, independent of the callback name.
          const completions = Array.from(
            doc.querySelectorAll('script[data-fn-args]'),
          ).filter(script => {
            const args = JSON.parse(script.getAttribute('data-fn-args')!);
            return args[1] === 'data' && args[2]?.name === value;
          });
          return {
            text: content?.textContent,
            loading: !!doc.querySelector('#loading'),
            hidden: !!content?.closest('[hidden]'),
            completions: completions.length,
          };
        },
        await res!.text(),
        name,
      );
      expect(initial).toEqual({
        text: name + '-18',
        loading: false,
        hidden: false,
        completions: 1,
      });
      await expect
        .poll(
          async () => {
            await visit.click('#confirm-user');
            return visit.$eval('#confirmed-user', el => el.textContent);
          },
          { timeout: 15000 },
        )
        .toBe(name);
      expect(requests).toEqual([]);
    } finally {
      await visit.close();
    }
  },
);
