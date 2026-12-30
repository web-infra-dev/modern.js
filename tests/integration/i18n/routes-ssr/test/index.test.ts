import path from 'path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../../utils/modernTestUtils';
import {
  clickUntilText,
  newCleanPage,
  sameDocument,
  waitForIdle,
  waitForPath,
  waitForText,
} from '../../test-utils';

const projectDir = path.resolve(__dirname, '..');

describe('router-ssr-i18n redirects', () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: Awaited<ReturnType<typeof launchApp>>;
  let origin: string;

  beforeAll(async () => {
    isolated = await createIsolatedTestApp(projectDir);
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(isolated.appDir, port);
  });

  afterAll(async () => {
    if (app) {
      await killApp(app);
    }
    await isolated?.cleanup();
  });

  test('redirects unlocalized route paths by request language', async () => {
    const redirect = (url: string, headers: Record<string, string> = {}) =>
      fetch(`${origin}${url}`, { headers, redirect: 'manual' });

    for (const [url, expected] of [
      ['/', '/en'],
      ['/about', '/en/about'],
      ['/about/', '/en/about'],
    ]) {
      const response = await redirect(url);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(expected);
    }

    let response = await redirect('/', { cookie: 'i18next=zh' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/zh');

    response = await redirect('/', {
      'accept-language': 'zh-CN,zh;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/zh');

    response = await redirect('/', {
      cookie: 'i18next=zh',
      'accept-language': 'en-US,en;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/zh');

    response = await redirect('/', {
      cookie: 'i18next=en',
      'accept-language': 'zh-CN,zh;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/en');
  });
});

describe('router-ssr-i18n rendered routes', () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: Awaited<ReturnType<typeof launchApp>>;
  let browser: Browser;
  let origin: string;

  beforeAll(async () => {
    isolated = await createIsolatedTestApp(projectDir);
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(isolated.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
    await isolated?.cleanup();
  });

  test('renders translated SSR routes and updates the URL and content when switching language', async () => {
    const page = await newCleanPage(browser, origin);
    try {
      await page.setCookie({
        url: origin,
        name: 'i18next',
        value: 'en',
        httpOnly: true,
        secure: true,
      });
      await page.goto(`${origin}/zh`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#key', '你好，世界');
      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#key', 'Hello World');
        }),
      ).toBe(true);
      await waitForPath(page, '/en');
      expect(page.url()).toBe(`${origin}/en`);

      await waitForIdle(page);
      await page.goto(`${origin}/zh/about`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#about', '关于');
      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#about', 'About');
        }),
      ).toBe(true);
      await waitForPath(page, '/en/about');
      expect(page.url()).toBe(`${origin}/en/about`);

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#zh-button', '#about', '关于');
        }),
      ).toBe(true);
      await waitForPath(page, '/zh/about');
      expect(page.url()).toBe(`${origin}/zh/about`);

      await waitForIdle(page);
      await page.goto(`${origin}/about`);
      expect(page.url()).toBe(`${origin}/zh/about`);
      await waitForText(page, '#about', '关于');
    } finally {
      await waitForIdle(page);
      await page.close();
    }

    expect(await (await fetch(`${origin}/zh`)).text()).toContain('你好，世界');
    expect(await (await fetch(`${origin}/en`)).text()).toContain('Hello World');
    expect(await (await fetch(`${origin}/zh/about`)).text()).toContain('关于');
    expect(await (await fetch(`${origin}/en/about`)).text()).toContain('About');
  });
});
