import path from 'node:path';
import puppeteer, { type HTTPResponse } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/streaming-lazy');

test.each(['styles', 'interaction'])(
  'renders the cold lazy-compiled route with its nested styles and working control: %s',
  async check => {
    const app = await createIsolatedTestApp(fixture);
    let server: Awaited<ReturnType<typeof launchApp>> | undefined;
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
    try {
      const port = await getPort();
      server = await launchApp(app.appDir, port);
      const origin = `http://localhost:${port}`;
      browser = await puppeteer.launch(launchOptions);
      const page = await browser.newPage();
      try {
        if (check === 'styles') {
          await page.setJavaScriptEnabled(false);
          expect((await page.goto(`${origin}/about`))?.status()).toBe(200);
          for (const [selector, expected, color] of [
            ['.about > div:first-child', 'About content', 'rgb(0, 0, 255)'],
            ['.about .b-deep > div:first-child', 'B content', 'rgb(0, 128, 0)'],
          ]) {
            const text = await page.waitForSelector(selector, {
              visible: true,
              timeout: 5000,
            });
            expect(await text?.evaluate(el => el.textContent)).toBe(expected);
            expect(await text?.evaluate(el => getComputedStyle(el).color)).toBe(
              color,
            );
          }
        } else {
          const scripts: HTTPResponse[] = [];
          page.on('response', response => {
            if (
              new URL(response.url()).origin === origin &&
              response.request().resourceType() === 'script'
            )
              scripts.push(response);
          });
          expect((await page.goto(`${origin}/about`))?.status()).toBe(200);
          await page.locator('aria/Show about details').click();
          const details = await page.waitForSelector('.b-deep output', {
            visible: true,
          });
          expect(await details?.evaluate(el => el.textContent)).toBe(
            'About details are ready',
          );
          const deliveredScripts = await Promise.all(
            scripts
              .filter(response => response.ok())
              .map(response => response.text()),
          );
          expect(
            deliveredScripts.some(source =>
              source.includes('About details are ready'),
            ),
          ).toBe(true);
        }
      } finally {
        await page.close();
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          if (server) await killApp(server);
        } finally {
          await app.cleanup();
        }
      }
    }
  },
);
