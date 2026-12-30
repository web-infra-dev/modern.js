import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

test('serves the public HTML page and applies the CDN prefix only to templated download links', async () => {
  const appDir = path.resolve(__dirname, '..');
  const build = await modernBuild(appDir);
  expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);

  const port = await getPort();
  const origin = `http://127.0.0.1:${port}`;
  const app = await modernServe(appDir, port);
  let browser: Browser | undefined;
  try {
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    const url = `${origin}/demo.html`;
    const response = await page.goto(url);
    expect(response?.status()).toBe(200);
    expect(response?.url()).toBe(url);

    const links = await page.$$eval('a[href]', anchors =>
      Object.fromEntries(anchors.map(a => [a.textContent.trim(), a.href])),
    );
    expect(links).toMatchObject({
      Guide: 'https://cdn.example.test/assets/upload/guide.pdf',
      Example: 'https://cdn.example.test/assets/upload/example.zip',
      Checksums: 'https://cdn.example.test/assets/upload/checksums.txt',
      'Local guide': `${origin}/upload/guide.pdf`,
    });
  } finally {
    try {
      await browser?.close();
    } finally {
      if (app) await killApp(app);
    }
  }
});
