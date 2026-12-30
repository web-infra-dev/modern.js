import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import puppeteer, { type LaunchOptions, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';

function readHead(page: Page, html?: string) {
  return page.evaluate(source => {
    // A detached <html> keeps normal <noscript> semantics without running scripts.
    const root =
      source === undefined
        ? document.documentElement
        : document.createElement('html');
    if (source !== undefined) root.innerHTML = source;
    return {
      titles: Array.from(
        root.querySelectorAll('head title'),
        el => el.textContent,
      ),
      descriptions: Array.from(
        root.querySelectorAll<HTMLMetaElement>('head meta[name="description"]'),
        el => el.content,
      ),
    };
  }, html);
}

async function withPage<T>(read: (page: Page) => Promise<T>) {
  const browser = await puppeteer.launch(launchOptions as LaunchOptions);
  try {
    return await read(await browser.newPage());
  } finally {
    await browser.close();
  }
}

export async function devHomepage(appDir: string) {
  const port = await getPort();
  const app = await launchApp(appDir, port);
  try {
    return await withPage(async page => {
      const response = await page.goto(`http://localhost:${port}/`);
      expect(response?.status()).toBe(200);
      expect(response?.headers()['content-type']).toMatch(
        /^text\/html(?:\s*;|$)/i,
      );
      const delivered = await readHead(page, await response!.text());
      expect(await readHead(page)).toEqual(delivered);
      return delivered;
    });
  } finally {
    await killApp(app);
  }
}

export async function builtHomepage(appDir: string, root = 'dist') {
  rmSync(path.join(appDir, 'dist'), { recursive: true, force: true });
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr).toBe(0);
  const html = readFileSync(
    path.join(appDir, root, 'html/index/index.html'),
    'utf8',
  );
  return withPage(page => readHead(page, html));
}
