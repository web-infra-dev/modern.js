import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../../utils/modernTestUtils';
import {
  clickUntilText,
  newCleanPage,
  sameDocument,
  waitForPath,
  waitForText,
} from '../../test-utils';

const projectDir = path.resolve(__dirname, '..');

describe('app-ssr-html-lang', () => {
  let app: Awaited<ReturnType<typeof launchApp>>;
  let browser: Browser;
  let origin: string;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(projectDir, port);
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
  });

  const waitForLang = (page: Page, lang: string) =>
    page.waitForFunction(
      expected => document.documentElement.getAttribute('lang') === expected,
      {},
      lang,
    );

  test('renders html lang in the SSR response and updates it on language switch', async () => {
    const page = await newCleanPage(browser, origin);

    try {
      let response = await page.goto(`${origin}/en`, {
        waitUntil: ['networkidle0'],
      });
      expect(await response?.text()).toMatch(/<html[^>]*\blang="en"/);
      await waitForText(page, '#key', 'Hello World');
      await waitForLang(page, 'en');

      response = await page.goto(`${origin}/zh`, {
        waitUntil: ['networkidle0'],
      });
      expect(await response?.text()).toMatch(/<html[^>]*\blang="zh"/);
      await waitForText(page, '#key', '你好，世界');
      await waitForLang(page, 'zh');

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#key', 'Hello World');
        }),
      ).toBe(true);
      await waitForPath(page, '/en');
      await waitForLang(page, 'en');
      expect(page.url()).toBe(`${origin}/en`);
    } finally {
      await page.close();
    }
  });
});
