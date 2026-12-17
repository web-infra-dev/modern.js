import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

test.each(['stream', 'string'])(
  '%s SSR displays styled text without JavaScript and leaves plain text alone',
  async mode => {
    const appDir = path.resolve(__dirname, '../fixtures', mode);
    const port = await getPort();
    const app = await launchApp(appDir, port);
    let browser: Browser | undefined;

    try {
      browser = await puppeteer.launch({ ...launchOptions, headless: true });
      const page = await browser.newPage();
      // Client rendering must not be able to fill in missing SSR styles.
      await page.setJavaScriptEnabled(false);
      const response = await page.goto(`http://127.0.0.1:${port}/`);
      expect(response?.status()).toBe(200);

      const messages = await page.$$eval('main p', paragraphs =>
        paragraphs.map(paragraph => ({
          text: paragraph.innerText,
          visible: paragraph.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          }),
          color: getComputedStyle(paragraph).color,
        })),
      );
      expect(messages).toEqual([
        {
          text: 'styled-components is working',
          visible: true,
          color: 'rgb(255, 0, 0)',
        },
        { text: 'Plain text', visible: true, color: 'rgb(0, 0, 0)' },
      ]);
    } finally {
      try {
        await browser?.close();
      } finally {
        await killApp(app);
      }
    }
  },
);
