import fs from 'node:fs';
import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
const expectedTitle = 'portal | Example site';

test('serves the renamed main entry at the root URL', async () => {
  const port = await getPort();
  const app = await launchApp(appDir, port);
  let browser: Browser | undefined;
  try {
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    const response = await page.goto(`http://localhost:${port}/`);
    expect(response?.status()).toBe(200);
    const heading = await page.waitForSelector('h1', { visible: true });
    expect(await heading?.evaluate(el => el.innerText)).toBe('Portal home');
    expect(await page.title()).toBe(expectedTitle);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([browser?.close(), killApp(app)]);
  }
});

test('emits the main HTML under its new name instead of the default', async () => {
  const dist = path.join(appDir, 'dist');
  fs.rmSync(dist, { recursive: true, force: true });
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr).toBe(0);

  const html = fs.readFileSync(
    path.join(dist, 'html/portal/index.html'),
    'utf8',
  );
  expect(fs.existsSync(path.join(dist, 'html/index/index.html'))).toBe(false);

  const browser = await puppeteer.launch(launchOptions as LaunchOptions);
  try {
    const page = await browser.newPage();
    const title = await page.evaluate(
      source => new DOMParser().parseFromString(source, 'text/html').title,
      html,
    );
    expect(title).toBe(expectedTitle);
  } finally {
    await browser.close();
  }
});
