import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

// Inspect the document the server delivered, before scripts can change its DOM.
async function readDocument(page: Page, source: string, marker: string) {
  return page.evaluate(
    (html, value) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const scripts = Array.from(doc.scripts);
      const data = scripts
        .filter(script => script.type === 'application/json')
        .map(script => JSON.parse(script.textContent!));
      return {
        user: doc.querySelector('#data')?.textContent,
        error: doc.querySelector('.error')?.textContent,
        path: data.find(item => item?.context?.request)?.context.request
          .pathname,
        users: Object.values(
          data.find(item => item?.loaderData)?.loaderData ?? {},
        ),
        errors: Object.values(data.find(item => item?.errors)?.errors ?? {}),
        inExecutableScript: scripts.some(
          script =>
            (!script.type ||
              ['text/javascript', 'module', 'application/javascript'].includes(
                script.type,
              )) &&
            script.textContent?.includes(value),
        ),
      };
    },
    source,
    marker,
  );
}

describe('SSR JSON hydration data', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let origin: string;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(
      path.resolve(__dirname, '../fixtures/base-json'),
    );
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
  });
  afterAll(async () => {
    await browser?.close();
    if (app) await killApp(app);
    await fixture?.cleanup();
  });

  test('delivers both JSON payloads and hydrates the user shown in the HTML', async () => {
    const page = await browser!.newPage();
    const loaderRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).searchParams.has('__loader'))
        loaderRequests.push(request.url());
    });
    try {
      const response = await page.goto(`${origin}/user/42`);
      expect(response?.status()).toBe(200);
      const doc = await readDocument(page, await response!.text(), 'user42');
      expect(doc.user).toBe('user42-18');
      expect(doc.path).toBe('/user/42');
      expect(doc.users).toContainEqual({ name: 'user42', age: 18 });
      expect(doc.inExecutableScript).toBe(false);
      // Showing details is idempotent, even if the first click preceded hydration.
      await expect
        .poll(async () => {
          await page.click('button[type="button"]');
          return page.evaluate(
            () => document.querySelector('output')?.textContent,
          );
        })
        .toBe('user42 is 18');
      expect(loaderRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('delivers the loader error in JSON and renders its boundary on client navigation', async () => {
    const page = await browser!.newPage();
    try {
      const error = await fetch(`${origin}/error`);
      expect(error.status).toBe(500);
      const doc = await readDocument(page, await error.text(), 'error occurs');
      expect(doc.path).toBe('/error');
      expect(doc.error).toBe('error occurs');
      expect(doc.errors).toContainEqual(
        expect.objectContaining({ message: 'error occurs' }),
      );
      expect(doc.inExecutableScript).toBe(false);

      await page.goto(`${origin}/user/1`);
      const original = await page.evaluateHandle(() => document);
      await page.click('#error-btn');
      await page.waitForSelector('.error', { visible: true });
      expect(await page.$eval('.error', el => el.textContent)).toBe(
        'error occurs',
      );
      expect(await original.evaluate(doc => doc === document)).toBe(true);
      expect(new URL(page.url()).pathname).toBe('/error');
    } finally {
      await page.close();
    }
  });

  test('redirects the document request before rendering the source page', async () => {
    const redirect = await fetch(`${origin}/redirect`, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    const destination = new URL(redirect.headers.get('location')!, origin);
    expect(destination.href).toBe(`${origin}/`);
    const page = await browser!.newPage();
    try {
      await page.setJavaScriptEnabled(false);
      await page.goto(destination.href);
      expect(await page.$eval('body', body => body.innerText)).toContain(
        'Root layout',
      );
      expect(await page.$eval('body', body => body.innerText)).not.toContain(
        'Redirect page',
      );
    } finally {
      await page.close();
    }
  });
});
