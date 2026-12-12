import { mkdir, rm, writeFile } from 'node:fs/promises';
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

const appDir = path.resolve(__dirname, '..');

describe.each(['dev', 'build + serve'])('CSR app: %s', mode => {
  let app: unknown;
  let origin: string;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://localhost:${port}`;
    if (mode === 'dev') {
      app = await launchApp(appDir, port);
    } else {
      const build = await modernBuild(appDir);
      expect(build.code, build.stderr).toBe(0);
      app = await modernServe(appDir, port);
    }
    browser = await puppeteer.launch(launchOptions as any);
  });

  beforeEach(async () => {
    page = await browser.newPage();
  });
  afterEach(async () => {
    await page?.close();
  });
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      if (app) await killApp(app);
    }
  });

  if (mode === 'dev') {
    test('serves a disk-only resource at the public dev asset prefix', async () => {
      const file = path.join(appDir, 'dist/static/account-help.txt');
      const content = 'Account help from the static middleware';
      // A bundler-emitted asset could be served even if the Modern middleware
      // still used the production prefix.
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
      try {
        const response = await page.goto(`${origin}/account`);
        const html = await response!.text();
        const entrySrc = await page.evaluate(markup => {
          const doc = new DOMParser().parseFromString(markup, 'text/html');
          return Array.from(doc.scripts, script =>
            script.getAttribute('src'),
          ).find(
            src =>
              src &&
              /(?:^|\/)account(?:\.[\w-]+)?\.js$/.test(src.split(/[?#]/, 1)[0]),
          );
        }, html);
        expect(
          entrySrc?.startsWith(`${origin}/static/js/`),
          `account script src: ${entrySrc}`,
        ).toBe(true);

        await page.waitForSelector('#account-help');
        const href = await page.$eval(
          '#account-help',
          link => link.getAttribute('href') ?? '',
        );
        expect(href).toBe(`${origin}/static/account-help.txt`);
        const resource = await fetch(href);
        expect(resource.status).toBe(200);
        expect(await resource.text()).toBe(content);
      } finally {
        await rm(file, { force: true });
      }
    });

    test('preserves the legacy window asset prefix in dev', async () => {
      await page.goto(`${origin}/account`);
      await page.waitForSelector('h1');
      expect(
        await page.evaluate(() => Reflect.get(window, '__assetPrefix__')),
      ).toBe(origin);
    });
  }

  test.each([
    ['/user/123', '123'],
    ['/user/456', '456'],
    ['/workspace/user/123', '123'],
  ])('renders loader data on a direct visit to %s', async (pathname, id) => {
    await page.goto(`${origin}${pathname}`);
    await page.waitForSelector('.item-page');
    expect(await page.$eval('.item-page', el => el.textContent)).toBe(
      `Loaded user: ${id}`,
    );
    expect(await page.$eval('main', el => el.textContent)).toContain(
      'user layout',
    );
  });

  test('shows fresh loader data after submitting a profile name', async () => {
    await page.goto(`${origin}/user/profile`);
    await page.waitForSelector('output');
    const previous = await page.$eval('output', el => el.textContent);
    const name =
      previous === 'updated profile' ? 'another profile' : 'updated profile';
    await page.locator('input[name="name"]').fill(name);
    await page.click('button[type="submit"]');
    await page.waitForFunction(
      expected => document.querySelector('output')?.textContent === expected,
      {},
      name,
    );
  });

  test('opens account settings with the saved theme selected on first mount', async () => {
    await page.goto(`${origin}/account`);
    const select = await page.waitForSelector('select[name="theme"]');
    expect(await select!.evaluate(el => el.value)).toBe('dark');
    expect(await page.$eval('h1', el => el.textContent)).toBe(
      'Account settings',
    );
  });

  test('keeps loader data after a navigation that opts out of revalidation', async () => {
    await page.goto(`${origin}/user/111`);
    await page.waitForSelector('.item-page');
    expect(await page.$eval('.item-page', el => el.textContent)).toBe(
      'Loaded user: 111',
    );
    await page.click('a[href="/user/222?revalidate=false"]');
    await page.waitForFunction(
      () => document.querySelector('h2')?.textContent === 'User 222',
    );
    expect(page.url()).toBe(`${origin}/user/222?revalidate=false`);
    expect(await page.$eval('.item-page', el => el.textContent)).toBe(
      'Loaded user: 111',
    );
  });

  test('renders the filesystem catch-all inside the default layout', async () => {
    await page.goto(`${origin}/user/unknown/nested`);
    await page.waitForSelector('main h1');
    expect(await page.$eval('main h1', el => el.textContent)).toBe(
      'User directory',
    );
    await page.waitForFunction(() =>
      document.querySelector('main')?.textContent?.includes('catch all'),
    );
  });
});
