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

const source = path.resolve(__dirname, '../fixtures/ssr-useid');

test('useId keeps each server-rendered field addressable after hydration', async () => {
  const fixture = await createIsolatedTestApp(source);
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const port = await getPort();
    app = await launchApp(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    const page = await browser.newPage();
    const response = await page.goto(`http://localhost:${port}`);
    expect(response?.status()).toBe(200);
    const fields = await page.evaluate(
      html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        return Array.from(doc.querySelectorAll('main input'), input => ({
          id: (input as HTMLInputElement).id,
          name: (input as HTMLInputElement).name,
          label: (input as HTMLInputElement).labels?.[0]?.textContent,
        }));
      },
      await response!.text(),
    );
    expect(fields.map(field => field.name)).toEqual(['title', 'a', 'b', 'c']);
    expect(new Set(fields.map(field => field.id)).size).toBe(fields.length);
    for (const { id, name, label } of fields) {
      expect(id).toContain('modern-js-');
      expect(label).toBe(name);
      // The click handler uses the ID computed by the client, not the existing DOM attribute.
      await expect
        .poll(
          async () => {
            await page.click(`input[name="${name}"] + button`);
            return page.evaluate(() => ({
              id: document.activeElement?.id,
              name: document.activeElement?.getAttribute('name'),
            }));
          },
          { timeout: 15000 },
        )
        .toEqual({ id, name });
    }
  } finally {
    await browser?.close();
    if (app) await killApp(app);
    await fixture.cleanup();
  }
});
