import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  modernBuild,
  modernServe,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures/streaming-lazy');

test.each(['dev', 'serve'])(
  '%s delivers styles for the rendered route and loads its lazy descendants',
  async mode => {
    const fixture = await createIsolatedTestApp(fixtureDir);
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    try {
      const port = await getPort();
      const origin = `http://localhost:${port}`;
      if (mode === 'serve') {
        const result = await modernBuild(fixture.appDir);
        expect(result.code, result.stderr || result.stdout).toBe(0);
        app = await modernServe(fixture.appDir, port);
      } else app = await launchApp(fixture.appDir, port);
      browser = await puppeteer.launch(launchOptions as any);
      const first = await browser.newPage();
      await first.setJavaScriptEnabled(false);
      const response = await first.goto(origin + '/about');
      expect(response?.status()).toBe(200);
      const initial = await first.evaluate(() => {
        const read = (selector: string) => {
          const el = document.querySelector<HTMLElement>(selector);
          return (
            el && { text: el.innerText, color: getComputedStyle(el).color }
          );
        };
        return {
          route: read('.about'),
          child: read('.b-deep'),
          lazy: read('.c-deep'),
          styles: Array.from(
            document.querySelectorAll<HTMLLinkElement>(
              'link[rel="stylesheet"]',
            ),
            x => new URL(x.href).pathname.slice(1),
          ),
          inline: Array.from(document.scripts)
            .filter(s => !s.src)
            .map(s => s.textContent ?? ''),
        };
      });
      expect(initial.route).toEqual({
        text: expect.stringContaining('About content'),
        color: 'rgb(0, 0, 255)',
      });
      expect(initial.child).toEqual({
        text: expect.stringContaining('B content'),
        color: 'rgb(0, 128, 0)',
      });
      if (mode === 'serve')
        expect(initial.lazy).toEqual({
          text: 'C content',
          color: 'rgb(255, 0, 0)',
        });
      await first.close();

      const page = await browser.newPage();
      await page.setCacheEnabled(false);
      await page.goto(origin, { waitUntil: 'networkidle0' });
      const original = await page.evaluateHandle(() => document);
      const [routeScript] = await Promise.all([
        page.waitForResponse(
          async r =>
            r.ok() &&
            new URL(r.url()).pathname.endsWith('.js') &&
            (await r.text()).includes('About content'),
        ),
        page.hover('#about-btn'),
      ]);
      const script = new URL(routeScript.url()).pathname.slice(1);
      expect(initial.styles.length).toBeGreaterThan(0);
      expect(
        initial.inline.some(
          s =>
            s.includes(script) && initial.styles.some(css => s.includes(css)),
        ),
      ).toBe(false);
      await page.click('#about-btn');
      await page.waitForFunction(() => {
        const child = document.querySelector('.c-deep');
        return (
          child?.textContent === 'C content' &&
          getComputedStyle(child).color === 'rgb(255, 0, 0)'
        );
      });
      expect(new URL(page.url()).pathname).toBe('/about');
      expect(await original.evaluate(doc => doc === document)).toBe(true);
    } finally {
      await browser?.close();
      if (app) await killApp(app);
      await fixture.cleanup();
    }
  },
);
