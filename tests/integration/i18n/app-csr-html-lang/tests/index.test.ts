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

describe('app-csr-html-lang', () => {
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

  test('sets html lang for direct localized visits and updates it when switching language', async () => {
    const page = await newCleanPage(browser, origin);
    try {
      await page.goto(`${origin}/lang/en`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#key', 'Hello World');
      await waitForLang(page, 'en');

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(
            page,
            'button:not([disabled])',
            '#key',
            '你好，世界',
          );
        }),
      ).toBe(true);
      await waitForPath(page, '/lang/zh');
      await waitForLang(page, 'zh');
      expect(page.url()).toBe(`${origin}/lang/zh`);
    } finally {
      await page.close();
    }

    const directPage = await newCleanPage(browser, origin);
    try {
      await directPage.goto(`${origin}/lang/zh`, {
        waitUntil: ['networkidle0'],
      });
      await waitForText(directPage, '#key', '你好，世界');
      await waitForLang(directPage, 'zh');
    } finally {
      await directPage.close();
    }
  });
});
