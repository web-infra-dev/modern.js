import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import dns from 'node:dns';
import path from 'node:path';
import puppeteer, {
  type Browser,
  type HTTPRequest,
  type Page,
} from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

dns.setDefaultResultOrder('ipv4first');
const fixtureDir = path.resolve(__dirname, '../fixtures');

async function readDocument(page: Page, html: string) {
  return page.evaluate(source => {
    const doc = new DOMParser().parseFromString(source, 'text/html');
    const text = (id: string) => doc.getElementById(id)?.textContent;
    return {
      call: text('call'),
      fast: text('fast'),
      slow: text('slow'),
      broken: text('broken'),
      lazy: text('lazy'),
      footer: doc.querySelector('footer')?.textContent,
    };
  }, html);
}

// `base.test.ts` covers the dev server. In production React reports the boundaries that
// string SSR left at their fallback only as "Minified React error #419".
describe('string SSR deferred loader data in a production build', () => {
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  let port: number;

  beforeAll(async () => {
    const isolated = await createIsolatedTestApp(path.join(fixtureDir, 'base'));
    cleanup = isolated.cleanup;
    const build = await modernBuild(isolated.appDir);
    expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
    port = await getPort();
    app = await modernServe(isolated.appDir, port, { stdout: false });
    expect(app).toBeTruthy();
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        if (app) {
          await killApp(app);
        }
      } finally {
        await cleanup?.();
      }
    }
  });

  test('hydrates the regions of late and failed deferred values without reporting errors', async () => {
    const page = await browser!.newPage();
    const errors: string[] = [];
    const loads: HTTPRequest[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('request', request => {
      if (new URL(request.url()).searchParams.has('__loader')) {
        loads.push(request);
      }
    });
    try {
      // Capture the first fast region as the HTML parser adds it, before hydration.
      await page.evaluateOnNewDocument(() => {
        const observer = new MutationObserver(() => {
          const fast = document.getElementById('fast');
          if (!fast) return;
          observer.disconnect();
          Object.assign(window, { firstFast: fast });
        });
        observer.observe(document, { childList: true, subtree: true });
      });
      const response = await page.goto(
        `http://localhost:${port}/deferred?no-cache=1`,
        {
          waitUntil: 'networkidle0',
        },
      );
      expect(response?.status()).toBe(200);
      const initial = await readDocument(page, await response!.text());
      expect(initial.call).toMatch(/^call \d+$/);
      expect(initial.fast).toBe(`fast from ${initial.call}`);
      expect(initial.slow).toBe('loading');
      expect(initial.broken).toBe('loading');

      await page.waitForFunction(
        () =>
          document
            .getElementById('slow')
            ?.textContent?.startsWith('slow from call ') &&
          document.getElementById('broken')?.textContent === 'error',
      );
      expect(
        await page.evaluate(
          () =>
            Reflect.get(window, 'firstFast') ===
            document.getElementById('fast'),
        ),
      ).toBe(true);
      expect(await page.$eval('#call', el => el.textContent)).toBe(
        initial.call,
      );
      expect(await page.$eval('#fast', el => el.textContent)).toBe(
        initial.fast,
      );
      expect(loads).toHaveLength(1);
      const slow = await page.$eval('#slow', el => el.textContent);
      expect(slow).toMatch(/^slow from call \d+$/);
      const body = await loads[0].response()?.text();
      expect(body?.match(/slow from call \d+/)?.[0]).toBe(slow);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('reports one extra fallback when a lazy component and deferred data both suspend', async () => {
    const page = await browser!.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    try {
      const response = await page.goto(
        `http://localhost:${port}/deferred-lazy?no-cache=1`,
        {
          waitUntil: 'networkidle0',
        },
      );
      expect(response?.status()).toBe(200);
      const initial = await readDocument(page, await response!.text());
      expect(initial.slow).toBe('loading');
      expect(initial.lazy).toBe('loading');

      await page.waitForFunction(
        () =>
          document.getElementById('slow')?.textContent === 'slow loaded' &&
          document.getElementById('lazy')?.textContent === 'lazy loaded',
      );
      // Production React cannot identify which boundary produced each error.
      expect(errors).toEqual([
        expect.stringMatching(/Minified React error #419\b/),
      ]);
    } finally {
      await page.close();
    }
  });

  test('does not put a page with late deferred data into the SSR cache', async () => {
    const page = await browser!.newPage();
    const visit = async (route: string) => {
      const response = await fetch(`http://localhost:${port}${route}`);
      expect(response.status).toBe(200);
      return {
        status: response.headers.get('x-render-cache'),
        ...(await readDocument(page, await response.text())),
      };
    };
    try {
      const ordinary = `/user/cache-${randomUUID()}`;
      const cold = await visit(ordinary);
      expect(cold.status).toBe('miss');
      expect(cold.footer).toMatch(/^count:\d+$/);
      const hit = await visit(ordinary);
      expect(hit.status).toBe('hit');
      expect(hit.footer).toBe(cold.footer);

      const first = await visit('/deferred');
      const second = await visit('/deferred');
      for (const doc of [first, second]) {
        expect(doc.status).toBe('miss');
        expect(doc.call).toMatch(/^call \d+$/);
        expect(doc.fast).toBe(`fast from ${doc.call}`);
        expect(doc.slow).toBe('loading');
        expect(doc.broken).toBe('loading');
      }
      expect(second.call).not.toBe(first.call);
    } finally {
      await page.close();
    }
  });
});
