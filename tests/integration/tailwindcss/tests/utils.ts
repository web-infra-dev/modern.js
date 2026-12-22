import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

export async function withDevPage(
  fixture: string,
  checkPage: (page: Page) => Promise<void>,
) {
  const port = await getPort();
  const app = await launchApp(
    path.resolve(__dirname, '../fixtures', fixture),
    port,
  );
  let browser: Browser | undefined;
  try {
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
    const page = await browser.newPage();
    await page.goto(`http://localhost:${port}`);
    await checkPage(page);
  } finally {
    try {
      await browser?.close();
    } finally {
      await killApp(app);
    }
  }
}

export async function expectThemeSwatches(page: Page) {
  for (const [label, color] of [
    ['bg-primary', 'rgb(0, 0, 255)'],
    ['bg-secondary', 'rgb(255, 255, 0)'],
  ]) {
    const caption = await page.waitForSelector(`::-p-text(${label})`, {
      visible: true,
    });
    const appearance = await caption?.evaluate(el => {
      const swatch = el.closest('figure')?.querySelector('[role="img"]');
      if (!swatch) return null;
      const { width, height } = swatch.getBoundingClientRect();
      const style = getComputedStyle(swatch);
      return {
        visible: width > 0 && height > 0 && style.visibility === 'visible',
        background: style.backgroundColor,
      };
    });
    expect(appearance, label).toEqual({ visible: true, background: color });
  }
}
