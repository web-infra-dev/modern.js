import { rmSync } from 'node:fs';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  runModernCommandDev,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
let browser: Browser;
beforeAll(async () => {
  browser = await puppeteer.launch({ ...launchOptions, headless: true });
});
afterAll(async () => {
  await browser?.close();
});

async function visitBuild(
  config: string,
  check: (page: Page) => Promise<void>,
) {
  rmSync(path.join(appDir, 'dist'), { recursive: true, force: true });
  const args = ['-c', config];
  const build = await modernBuild(appDir, args);
  expect(build.code, build.stderr || build.stdout).toBe(0);

  const port = await getPort();
  const app = await runModernCommandDev(['serve', ...args], undefined, {
    cwd: appDir,
    env: { PORT: port, NODE_ENV: 'production' },
    modernServe: true,
  });
  try {
    const page = await browser.newPage();
    try {
      const response = await page.goto(`http://127.0.0.1:${port}/`);
      expect(response?.status()).toBe(200);
      await check(page);
    } finally {
      await page.close();
    }
  } finally {
    if (app) await killApp(app);
  }
}

test('shows the template title and mounts the app inside the template landmark', async () => {
  await visitBuild('modern.config.ts', async page => {
    const heading = await page.waitForSelector('h1', { visible: true });
    expect(
      await heading?.evaluate(el => ({
        title: document.title,
        mountedHeading: el.closest('main') && el.innerText,
      })),
    ).toEqual({ title: 'Hello World', mountedHeading: 'hello' });
  });
});

test('applies mobile metadata only when requested', async () => {
  for (const [config, optIn] of [
    ['modern.config.ts', false],
    ['modern.meta.config.ts', true],
  ] as const) {
    await visitBuild(config, async page => {
      const meta = await page.evaluate(() => {
        const tags = (selector: string) =>
          Array.from(document.querySelectorAll<HTMLMetaElement>(selector));
        return {
          charset: document.head
            .querySelector('meta[charset]')
            ?.getAttribute('charset')
            ?.toLowerCase(),
          viewports: tags('meta[name="viewport" i]').map(tag => ({
            inHead: document.head.contains(tag),
            content: tag.content,
          })),
          phoneDetection: tags('meta[name="format-detection" i]').map(
            tag => tag.content,
          ),
        };
      });
      expect(meta.charset).toBe('utf-8');
      expect(meta.viewports).toHaveLength(1);
      const [viewport] = meta.viewports;
      expect(viewport.inHead).toBe(true);
      const directives = viewport.content
        .toLowerCase()
        .split(',')
        .map(part => part.trim().replace(/\s*=\s*/, '='));
      const values = (name: string) =>
        directives
          .filter(part => part.startsWith(`${name}=`))
          .map(part => part.slice(name.length + 1));
      expect(values('width')).toEqual(['device-width']);
      expect(values('initial-scale')).toEqual([
        expect.stringMatching(/^0*1(?:\.0*)?$/),
      ]);
      expect(values('minimum-scale')).toEqual([]);
      expect(values('maximum-scale')).toEqual([]);
      for (const scalable of values('user-scalable'))
        expect(scalable).toMatch(/^(yes|1)$/);
      if (optIn) expect(values('viewport-fit')).toEqual(['cover']);
      else expect(values('viewport-fit')).not.toContain('cover');
      expect(meta.phoneDetection).toEqual(optIn ? ['telephone=no'] : []);
    });
  }
});
