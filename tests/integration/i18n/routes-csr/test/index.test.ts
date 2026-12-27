import path from 'path';
import puppeteer, { type Browser } from 'puppeteer';
import {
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

describe('router-csr-i18n redirects', () => {
  let app: Awaited<ReturnType<typeof launchApp>>;
  let origin: string;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(projectDir, port);
  });

  afterAll(async () => {
    if (app) {
      await killApp(app);
    }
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

describe('router-csr-i18n routes and sdk', () => {
  let app: Awaited<ReturnType<typeof launchApp>>;
  let browser: Browser;
  let origin: string;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(projectDir, port);
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
  });

  const openPage = () => newCleanPage(browser, origin);

  test('renders localized route data and updates the URL and content when switching language', async () => {
    const page = await openPage();
    try {
      await page.goto(`${origin}/zh`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#key', '你好，世界 1');
      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#key', 'Hello World 1');
        }),
      ).toBe(true);
      await waitForPath(page, '/en');
      expect(page.url()).toBe(`${origin}/en`);

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#zh-button', '#key', '你好，世界 1');
        }),
      ).toBe(true);
      await waitForPath(page, '/zh');
      expect(page.url()).toBe(`${origin}/zh`);

      await waitForIdle(page);
      await page.goto(`${origin}/zh/about`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#about', '关于');
      await waitForText(page, '#key_1', '你好，世界 1');
      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#about', 'About');
        }),
      ).toBe(true);
      await waitForPath(page, '/en/about');
      await waitForText(page, '#key_1', 'Hello World 1');
      expect(page.url()).toBe(`${origin}/en/about`);

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#zh-button', '#about', '关于');
        }),
      ).toBe(true);
      await waitForPath(page, '/zh/about');
      await waitForText(page, '#key_1', '你好，世界 1');
      expect(page.url()).toBe(`${origin}/zh/about`);
    } finally {
      await waitForIdle(page);
      await page.close();
    }
  });

  test('updates visible translations when the chained SDK backend finishes loading', async () => {
    const page = await openPage();
    try {
      await page.goto(`${origin}/zh/about`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#about', '关于');
      await waitForText(page, '#key_1', '你好，世界 1');

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#about', 'About');
        }),
      ).toBe(true);
      await waitForPath(page, '/en/about');
      await waitForText(page, '#key_1', 'Hello World 1');
      expect(page.url()).toBe(`${origin}/en/about`);
    } finally {
      await waitForIdle(page);
      await page.close();
    }
  });
});
