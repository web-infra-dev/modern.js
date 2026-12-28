import { rm } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');

rstest.setConfig({ testTimeout: 120_000 });

test('renders the component and its style selected by custom import templates', async () => {
  await rm(path.join(appDir, 'dist'), { recursive: true, force: true });
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr || build.stdout).toBe(0);

  const port = await getPort();
  const app = await modernServe(appDir, port);
  try {
    const browser = await puppeteer.launch({
      ...launchOptions,
      headless: true,
    });
    try {
      const page = await browser.newPage();
      const response = await page.goto(`http://127.0.0.1:${port}`, {
        waitUntil: 'load',
      });
      expect(response?.status()).toBe(200);
      const notice = '[role="status"]';
      await page.waitForSelector(notice, { visible: true });

      expect(
        await page.$eval(notice, element => ({
          message: element.textContent,
          borderWidth: getComputedStyle(element).borderLeftWidth,
        })),
      ).toEqual({ message: 'Account saved', borderWidth: '7px' });

      // The page uses the same class, but does not import the badge component.
      expect(
        await page.$eval(
          '.profile-badge',
          element => getComputedStyle(element).fontStyle,
        ),
      ).toBe('normal');
    } finally {
      await browser.close();
    }
  } finally {
    await killApp(app);
  }
});
