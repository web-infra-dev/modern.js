import path from 'node:path';
import puppeteer, {
  type Browser,
  type LaunchOptions,
  type Page,
} from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
const clientRoot = '/client-component-root';
const serverRoot = '/server-component-root';
const poll = { timeout: 15_000 };

function visibleText(page: Page, selector: string) {
  return page.$eval(selector, el =>
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      ? (el as HTMLElement).innerText.trim()
      : null,
  );
}

for (const mode of ['dev', 'build']) {
  describe(`RSC streaming SSR in ${mode}`, () => {
    let app: unknown;
    let origin: string;
    beforeAll(async () => {
      const port = await getPort();
      origin = `http://localhost:${port}`;
      if (mode === 'dev') {
        app = await launchApp(appDir, port);
      } else {
        await modernBuild(appDir);
        app = await modernServe(appDir, port);
      }
    });
    afterAll(async () => {
      if (app) await killApp(app);
    });

    it('applies document headers and status only to the requesting entry and request', async () => {
      const entries = [clientRoot, serverRoot];
      const read = async (path: string) => {
        const response = await fetch(origin + path, { redirect: 'manual' });
        await response.text();
        return [response.status, response.headers.get('x-test')];
      };
      for (const entry of entries) {
        for (const [type, expected] of [
          ['headers', [200, 'test-value']],
          ['status', [418, null]],
        ] as const) {
          expect(await read(`${entry}?type=${type}`)).toEqual(expected);
          for (const ordinary of entries) {
            expect(await read(ordinary)).toEqual([200, null]);
          }
        }
      }
    });

    describe('in the browser', () => {
      let browser: Browser;
      let page: Page;
      beforeAll(async () => {
        browser = await puppeteer.launch(launchOptions as LaunchOptions);
      });
      beforeEach(async () => {
        page = await browser.newPage();
      });
      afterEach(async () => {
        await page?.close();
      });
      afterAll(async () => {
        await browser?.close();
      });

      it('serves the client root content and links without JavaScript', async () => {
        await page.setJavaScriptEnabled(false);
        expect((await page.goto(origin + clientRoot))?.status()).toBe(200);
        expect(await visibleText(page, 'main .description')).toBe(
          'Get started by editing src/App.tsx',
        );
        expect(await visibleText(page, 'body')).not.toMatch(
          /Client State|Server State/,
        );
        const links = await page.$$eval('main a', elements =>
          elements
            .filter(el =>
              el.checkVisibility({
                checkOpacity: true,
                checkVisibilityCSS: true,
              }),
            )
            .map(el => [
              (el as HTMLAnchorElement).innerText.trim(),
              (el as HTMLAnchorElement).href,
            ]),
        );
        expect(links).toEqual(
          expect.arrayContaining([
            ['Quick Start', 'https://modernjs.dev/docs/start'],
            ['Handbook', 'https://modernjs.dev/docs/guides'],
            ['API Reference', 'https://modernjs.dev/docs/apis'],
          ]),
        );
      });

      it('serves the counter shell and reveals both deferred messages', async () => {
        const url = origin + serverRoot;
        await page.setJavaScriptEnabled(false);
        expect((await page.goto(url))?.status()).toBe(200);
        expect(await visibleText(page, 'main .client-increment')).toBe(
          'Increment',
        );
        const amount = await page.$eval('main form input[name="count"]', el =>
          el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            ? (el as HTMLInputElement).value
            : null,
        );
        expect(amount).toBe('1');
        expect(await visibleText(page, 'main form button')).toBe('Increment');
        expect(await visibleText(page, 'main output')).toMatch(/^\d+$/);
        expect(await visibleText(page, 'body')).not.toContain(
          'Get started by editing',
        );
        await page.setJavaScriptEnabled(true);
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        // Both boundaries must have settled in the same visible render.
        await expect
          .poll(
            () =>
              page.$$eval('main *', elements => {
                const text = elements
                  .filter(el =>
                    el.checkVisibility({
                      checkOpacity: true,
                      checkVisibilityCSS: true,
                    }),
                  )
                  .flatMap(el =>
                    Array.from(el.childNodes)
                      .filter(node => node.nodeType === Node.TEXT_NODE)
                      .map(node => node.textContent?.trim()),
                  );
                return { text, loading: text.includes('Loading...') };
              }),
            poll,
          )
          .toEqual({
            text: expect.arrayContaining([
              'Suspended',
              'Dynamic Message Component',
            ]),
            loading: false,
          });
      });

      it("shows each visitor's user agent before and after hydration", async () => {
        const browserAgent = await browser.userAgent();
        for (const profile of ['Desktop', 'Tablet']) {
          const identity = `${browserAgent} TestProfile/${profile}`;
          await page.setUserAgent(identity);
          await page.setJavaScriptEnabled(false);
          expect((await page.goto(origin + clientRoot))?.status()).toBe(200);
          expect(await visibleText(page, '.user-agent')).toBe(identity);
          await page.setJavaScriptEnabled(true);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.user-agent[data-hydrated="true"]');
          expect(await visibleText(page, '.user-agent')).toBe(identity);
        }
      });

      it('keeps local clicks separate from persisted server actions', async () => {
        const url = origin + serverRoot;
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        const local = () => visibleText(page, '.client-count');
        const formResult = () => visibleText(page, '.server-count');
        const snapshot = await visibleText(page, 'main output');
        expect(snapshot).toMatch(/^\d+$/);
        const baseline = Number(snapshot);
        expect(await local()).toBe('0');
        expect(await formResult()).toBe('0');
        const freshCount = async () => {
          const reader = await browser.newPage();
          try {
            await reader.setJavaScriptEnabled(false);
            expect((await reader.goto(url))?.status()).toBe(200);
            return await visibleText(reader, 'main output');
          } finally {
            await reader.close();
          }
        };
        await page.locator('.client-increment').click();
        await expect.poll(local, poll).toBe('1');
        // A second hydrated tab shares browser storage, not component state.
        const otherTab = await browser.newPage();
        try {
          expect((await otherTab.goto(url))?.status()).toBe(200);
          await otherTab.waitForSelector('.client-increment:enabled', {
            visible: true,
          });
          expect(await visibleText(otherTab, '.client-count')).toBe('0');
          expect(await visibleText(otherTab, 'main output')).toBe(
            String(baseline),
          );
        } finally {
          await otherTab.close();
        }
        expect(await formResult()).toBe('0');

        await page.click('aria/Increment on server');
        await expect.poll(freshCount, poll).toBe(String(baseline + 1));
        expect(await local()).toBe('1');
        await page.locator('form input[name="count"]').fill('3');
        await page.click('form button');
        await expect.poll(formResult, poll).toBe(String(baseline + 4));
        expect(await freshCount()).toBe(String(baseline + 4));
        expect(await local()).toBe('1');
      });

      it('follows each document redirect to the other entry', async () => {
        await page.setJavaScriptEnabled(false);
        for (const [source, target] of [
          [clientRoot, serverRoot],
          [serverRoot, clientRoot],
        ]) {
          for (const [type, status, extraHeader] of [
            ['redirect', 307, null],
            ['redirect-with-headers', 301, 'test'],
          ] as const) {
            const url = `${origin}${source}?type=${type}`;
            const first = await fetch(url, { redirect: 'manual' });
            await first.text();
            expect(first.status).toBe(status);
            expect(new URL(first.headers.get('location') ?? '', url).href).toBe(
              origin + target,
            );
            expect(first.headers.get('x-redirect-test')).toBe(extraHeader);
            const landing = await page.goto(url);
            expect(landing?.status()).toBe(200);
            expect(page.url()).toBe(origin + target);
            if (target === clientRoot) {
              expect(await visibleText(page, 'main .description')).toBe(
                'Get started by editing src/App.tsx',
              );
            } else {
              expect(await visibleText(page, 'main .client-increment')).toBe(
                'Increment',
              );
              expect(await visibleText(page, 'main output')).toMatch(/^\d+$/);
            }
          }
        }
      });

      it('styles the counter region without relying on production hydration', async () => {
        if (mode === 'build') await page.setJavaScriptEnabled(false);
        expect((await page.goto(origin + serverRoot))?.status()).toBe(200);
        expect(await visibleText(page, 'main .client-increment')).toBe(
          'Increment',
        );
        expect(await visibleText(page, 'main output')).toMatch(/^\d+$/);
        await expect
          .poll(
            () =>
              page.$eval('.client-increment', button => {
                const region = button.closest('main');
                if (!region) return null;
                const { width, height } = region.getBoundingClientRect();
                if (width <= 0 || height <= 0) return null;
                const style = getComputedStyle(region);
                return [style.backgroundColor, style.borderTop];
              }),
            poll,
          )
          .toEqual(['rgb(195, 255, 0)', '3px dashed rgb(255, 0, 0)']);
      });
    });
  });
}
