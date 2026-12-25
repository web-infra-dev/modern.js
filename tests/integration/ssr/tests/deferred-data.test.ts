import type { ChildProcess } from 'node:child_process';
import dns from 'node:dns';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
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

  const open = async (pathname: string) => {
    const page: Page = await browser!.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(`http://localhost:${port}${pathname}`, {
      waitUntil: ['networkidle0'],
    });
    const text = (id: string) =>
      page.$eval(`#${id}`, element => element.textContent);
    return { page, errors, text };
  };

  test('hydrates the regions of late and failed deferred values without reporting errors', async () => {
    const { page, errors, text } = await open('/deferred?no-cache=1');
    await page.waitForFunction(
      () => document.getElementById('slow')?.textContent !== 'loading',
    );
    const serverCall = Number((await text('call'))!.replace('call ', ''));
    expect(await text('fast')).toBe(`fast from call ${serverCall}`);
    expect(await text('slow')).toMatch(/^slow from call \d+$/);
    expect(await text('broken')).toBe('error');
    expect(errors).toEqual([]);
    await page.close();
  });

  test('still reports a boundary left at its fallback for another reason', async () => {
    const { page, errors, text } = await open('/deferred-lazy?no-cache=1');
    await page.waitForFunction(
      () =>
        document.getElementById('slow')?.textContent === 'slow loaded' &&
        document.getElementById('lazy')?.textContent === 'lazy loaded',
    );
    expect(await text('slow')).toBe('slow loaded');
    // one deferred value is pending, so one of the two #419 errors is expected
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Minified React error #419');
    await page.close();
  });

  test('does not put a page with late deferred data into the SSR cache', async () => {
    const first = await fetch(`http://localhost:${port}/deferred`);
    expect(first.headers.get('x-render-cache')).toBe('miss');
    expect(await first.text()).toContain('"deferredPending":');

    const second = await fetch(`http://localhost:${port}/deferred`);
    expect(second.headers.get('x-render-cache')).toBe('miss');
    expect(await second.text()).toContain('"deferredPending":');
  });
});
