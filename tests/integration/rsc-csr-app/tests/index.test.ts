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
const poll = { timeout: 15_000 };

interface HomeFrame {
  title: string;
  text: string;
  background: string;
  border: string;
}

declare global {
  interface Window {
    firstHomeFrame: HomeFrame;
  }
}

async function visitFirstHomeFrame(page: Page, url: string) {
  await page.setCacheEnabled(false);
  // Install before navigation: sampling after network idle can hide an unstyled first frame.
  await page.evaluateOnNewDocument(() => {
    // ResizeObserver runs after animation callbacks and layout, before paint.
    // An rAF poll can miss a main mounted by a later callback in the same frame.
    const layout = new ResizeObserver(() => {
      const main = document.querySelector('main');
      if (
        !main?.checkVisibility({
          checkVisibilityCSS: true,
          checkOpacity: true,
        }) ||
        !main.innerText.trim()
      ) {
        return;
      }
      const style = getComputedStyle(main);
      window.firstHomeFrame = {
        title: document.title,
        text: main.innerText,
        background: style.backgroundColor,
        border: style.borderTop,
      };
      layout.disconnect();
      mount.disconnect();
    });
    const mount = new MutationObserver(() => {
      const main = document.querySelector('main');
      if (main) layout.observe(main);
    });
    mount.observe(document, { childList: true, subtree: true });
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const frame = await page.waitForFunction(() => window.firstHomeFrame);
  return frame.jsonValue();
}

function visibleCount(page: Page, selector: string) {
  return page.$eval(selector, el =>
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      ? el.textContent?.trim()
      : null,
  );
}

for (const mode of ['dev', 'build']) {
  describe(`CSR with RSC in ${mode}`, () => {
    let app: unknown;
    let url: string;
    let browser: Browser;
    let page: Page;

    beforeAll(async () => {
      const port = await getPort();
      url = `http://localhost:${port}/`;
      if (mode === 'dev') {
        app = await launchApp(appDir, port);
      } else {
        await modernBuild(appDir);
        app = await modernServe(appDir, port);
      }
      browser = await puppeteer.launch(launchOptions as LaunchOptions);
    });

    beforeEach(async () => {
      page = await browser.newPage();
    });

    afterEach(async () => {
      await page?.close();
    });

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        if (app) await killApp(app);
      }
    });

    it('shows the server and client content on a direct visit', async () => {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('main', { visible: true });
      const visibleHomepage = () =>
        page.$$eval('main *', elements => {
          const visible = elements.filter(el =>
            el.checkVisibility({
              checkOpacity: true,
              checkVisibilityCSS: true,
            }),
          );
          // innerText on an ancestor still includes descendants with opacity: 0.
          const text = visible.flatMap(el =>
            Array.from(el.childNodes)
              .filter(node => node.nodeType === Node.TEXT_NODE)
              .map(node => node.textContent?.trim())
              .filter(Boolean),
          );
          return {
            text,
            loading: text.some(line => /loading\.\.\./i.test(line!)),
            serverCount: visible.find(el => el.matches('output'))?.textContent,
            localButton: visible.some(el =>
              el.matches('button.client-increment'),
            ),
            formInput: visible.some(el => el.matches('form input')),
            submitButton: visible.some(el => el.matches('form button')),
          };
        });
      await expect.poll(visibleHomepage, poll).toMatchObject({
        text: expect.arrayContaining([
          'Client State',
          'Server State',
          'Suspended',
          'Dynamic Message Component',
          'countStateFromServer:',
        ]),
        loading: false,
        serverCount: expect.stringMatching(/^\d+$/),
        localButton: true,
        formInput: true,
        submitButton: true,
      });
    });

    it('uses the custom entry title when the homepage first appears', async () => {
      const store = 'Bookshop';
      const firstView = await visitFirstHomeFrame(
        page,
        `${url}?store=${store}`,
      );
      expect(firstView.title).toBe(store);
      expect(firstView.text).toMatch(/countStateFromServer: \d+/);
    });

    it('keeps local clicks independent of submitted server state', async () => {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      const local = () => visibleCount(page, '.client-count');
      const submitted = () => visibleCount(page, '.server-count');
      await page.waitForSelector('.client-increment', { visible: true });
      expect(await local()).toBe('0');
      expect(await submitted()).toBe('0');
      await page.click('.client-increment');
      await expect.poll(local, poll).toBe('1');
      expect(await submitted()).toBe('0');
      const reader = await browser.newPage();
      try {
        await reader.goto(url, { waitUntil: 'domcontentloaded' });
        await reader.waitForSelector('main output', { visible: true });
        expect(await visibleCount(reader, 'main output')).toBe('0');
      } finally {
        await reader.close();
      }

      let total = 0;
      // Submit the untouched default once before editing the field.
      for (const amount of [1, 3, 2]) {
        if (amount !== 1)
          await page.locator('form input[name="count"]').fill(String(amount));
        await page.click('form button');
        total += amount;
        await expect.poll(submitted, poll).toBe(String(total));
        expect(await local()).toBe('1');
        await page.waitForSelector('form button:enabled', { visible: true });
      }

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.client-count', { visible: true });
      expect(await visibleCount(page, 'main output')).toBe(String(total));
      expect(await local()).toBe('0');
    });

    it('paints the first visible homepage with its server component styles', async () => {
      const firstView = await visitFirstHomeFrame(page, url);
      const styles = {
        background: 'rgb(195, 255, 0)',
        border: '3px dashed rgb(255, 0, 0)',
      };
      expect(firstView).toMatchObject(styles);
      await expect
        .poll(() => page.$eval('main', el => el.innerText), poll)
        .toContain('Dynamic Message Component');
      await expect
        .poll(() => page.$eval('main', el => el.innerText), poll)
        .toContain('Suspended');
      expect(
        await page.$eval('main', el => {
          const style = getComputedStyle(el);
          return { background: style.backgroundColor, border: style.borderTop };
        }),
      ).toEqual(styles);
    });
  });
}
