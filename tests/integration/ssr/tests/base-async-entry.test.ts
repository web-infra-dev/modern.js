import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const source = path.resolve(__dirname, '../fixtures/base-async-entry');

test('delivers the styled SSR page and its split startup scripts in the first document', async () => {
  const fixture = await createIsolatedTestApp(source);
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const port = await getPort();
    app = await launchApp(fixture.appDir, port);
    const origin = `http://localhost:${port}`;
    browser = await puppeteer.launch(launchOptions as any);
    const initial = await browser.newPage();
    await initial.setJavaScriptEnabled(false);
    const response = await initial.goto(origin);
    expect(response?.status()).toBe(200);
    expect(await initial.$eval('body', body => body.innerText)).toMatch(
      /Root layout\s*hello/,
    );
    const resources = await initial.evaluate(() => {
      const styles = Array.from(document.styleSheets).filter(
        sheet =>
          sheet.href &&
          new URL(sheet.href).pathname.startsWith('/split-styles/') &&
          document.head.contains(sheet.ownerNode),
      );
      const background = () => getComputedStyle(document.body).backgroundColor;
      const styled = background();
      // Prove it is the split stylesheet, not an unrelated inline/entry style.
      for (const sheet of styles) sheet.disabled = true;
      return {
        styled,
        withoutSplitStyles: background(),
        bodyScripts: Array.from(
          document.body.querySelectorAll<HTMLScriptElement>('script[src]'),
          s => s.src,
        ),
      };
    });
    expect(resources.styled).toBe('rgb(240, 240, 240)');
    expect(resources.withoutSplitStyles).not.toBe(resources.styled);
    await initial.close();

    const active = await browser.newPage();
    await active.coverage.startJSCoverage();
    await active.goto(origin);
    await expect
      .poll(
        async () => {
          await active.click('button');
          return active.$eval('button', el => el.textContent);
        },
        { timeout: 15000 },
      )
      .toBe('welcome');
    const executed = (await active.coverage.stopJSCoverage()).filter(
      script =>
        script.url.startsWith(`${origin}/split-scripts/`) &&
        script.ranges.length > 0,
    );
    expect(executed.length).toBeGreaterThan(0);
    for (const { url } of executed)
      expect(resources.bodyScripts).toContain(url);
  } finally {
    await browser?.close();
    if (app) await killApp(app);
    await fixture.cleanup();
  }
});
