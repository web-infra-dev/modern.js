import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 1000 * 60 * 2, hookTimeout: 1000 * 60 * 2 });

const appDir = path.resolve(__dirname, '..');
let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await puppeteer.launch(launchOptions);
  page = await browser.newPage();
});
afterAll(async () => {
  await browser?.close();
});

test('marks inline and external scripts in the dev SSR response with the configured nonce', async () => {
  const port = await getPort();
  const app = await launchApp(appDir, port);
  try {
    const response = await page.goto(`http://127.0.0.1:${port}`);
    expect(response?.status()).toBe(200);

    // Parse the response so hydration cannot add or remove scripts under test.
    const { hasServerButton, scripts } = await page.evaluate(
      html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const scripts = Array.from(doc.scripts)
          .filter(script => {
            const type = script.type.trim().toLowerCase();
            // Classic and module scripts execute. Other types are data blocks.
            return (
              !type ||
              type === 'module' ||
              /^(application|text)\/(x-)?(java|ecma)script$/.test(type) ||
              /^text\/(javascript1\.[0-5]|jscript|livescript)$/.test(type)
            );
          })
          .map(script => ({
            src: script.getAttribute('src'),
            nonce: script.nonce,
          }));
        return {
          hasServerButton: Boolean(doc.querySelector('button')),
          scripts,
        };
      },
      await response!.text(),
    );
    expect(hasServerButton).toBe(true);
    expect(scripts.some(script => script.src === null)).toBe(true);
    expect(scripts.some(script => script.src)).toBe(true);
    for (const script of scripts) {
      expect(script).toMatchObject({ nonce: 'test-nonce' });
    }
  } finally {
    if (app) await killApp(app);
  }
});

test('keeps the server-rendered button interactive under a nonce-only CSP in production', async () => {
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr || build.stdout).toBe(0);
  const port = await getPort();
  const app = await modernServe(appDir, port);
  try {
    const response = await page.goto(`http://127.0.0.1:${port}`);
    expect(response?.status()).toBe(200);
    expect(response!.headers()['content-security-policy']).toBe(
      "script-src 'nonce-test-nonce'",
    );
    const initialState = await page.evaluate(
      html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return doc.querySelector('button')?.getAttribute('aria-pressed');
      },
      await response!.text(),
    );
    expect(initialState).toBe('false');

    // The server-rendered button can appear before hydration attaches its handler.
    let clicked = false;
    await expect
      .poll(
        async () => {
          const pressed = await page.$eval('button', button =>
            button.getAttribute('aria-pressed'),
          );
          if (pressed === 'false') {
            await page.click('button[aria-pressed="false"]');
            clicked = true;
          }
          return clicked && pressed === 'true';
        },
        { timeout: 12000, interval: 250 },
      )
      .toBe(true);
    await page.click('button[aria-pressed="true"]');
    await page.waitForSelector('button[aria-pressed="false"]', {
      timeout: 5000,
    });
  } finally {
    if (app) await killApp(app);
  }
});
