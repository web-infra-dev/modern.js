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
  waitForPath,
  waitForText,
} from '../../test-utils';

const projectDir = path.resolve(__dirname, '..');

describe('app-csr-i18n redirects', () => {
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

  test('redirects unlocalized lang entry paths by request language without redirecting the index entry', async () => {
    const redirect = (url: string, headers: Record<string, string> = {}) =>
      fetch(`${origin}${url}`, { headers, redirect: 'manual' });

    for (const [url, expected] of [
      ['/lang/', '/lang/en'],
      ['/lang/about', '/lang/en/about'],
      ['/lang/about/', '/lang/en/about'],
    ]) {
      const response = await redirect(url);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(expected);
    }

    let response = await fetch(`${origin}/lang`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/en');

    response = await redirect('/lang', { cookie: 'i18next=en' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/en');

    response = await redirect('/lang', {
      cookie: 'i18next=en',
      'accept-language': 'zh-CN,zh;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/en');

    response = await redirect('/lang', { cookie: 'i18next=zh' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/zh');

    response = await redirect('/lang', {
      'accept-language': 'zh-CN,zh;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/zh');

    response = await redirect('/lang', {
      cookie: 'i18next=zh',
      'accept-language': 'en-US,en;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/zh');

    response = await redirect('/lang', {
      'accept-language': 'en-US,en;q=0.9',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lang/en');
    expect(response.headers.get('set-cookie') ?? '').not.toContain('i18next=');

    for (const url of ['/', '/about']) {
      response = await redirect(url, { cookie: 'i18next=zh' });
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    }
  });
});

describe('app-csr-i18n switching', () => {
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

  const openPage = async (httpOnly = false) => {
    const page = await newCleanPage(browser, origin);
    await page.setCookie({
      name: 'i18next',
      value: 'en',
      domain: 'localhost',
      httpOnly,
      secure: httpOnly,
      path: '/',
    });
    return page;
  };

  test('renders localized pages and switches language on the current page', async () => {
    const indexPage = await openPage();
    try {
      await indexPage.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
      await waitForText(indexPage, '#key', 'Hello World');
      expect(
        await sameDocument(indexPage, async () => {
          await clickUntilText(indexPage, '#zh-button', '#key', '你好，世界');
        }),
      ).toBe(true);
      expect(indexPage.url()).toBe(`${origin}/`);
    } finally {
      await indexPage.close();
    }

    const aboutPage = await openPage();
    try {
      await aboutPage.goto(`${origin}/about`, {
        waitUntil: 'domcontentloaded',
      });
      await waitForText(aboutPage, '#about', 'About');
      expect(
        await sameDocument(aboutPage, async () => {
          await clickUntilText(aboutPage, '#zh-button', '#about', '关于');
        }),
      ).toBe(true);
      expect(aboutPage.url()).toBe(`${origin}/about`);
    } finally {
      await aboutPage.close();
    }

    const langPage = await openPage();
    try {
      await langPage.goto(`${origin}/lang/en`, {
        waitUntil: 'domcontentloaded',
      });
      await waitForText(langPage, '#key', 'Hello World');

      await langPage.click('a');
      await waitForPath(langPage, '/lang/en/about');
      await waitForText(langPage, '#about', 'About');

      expect(
        await sameDocument(langPage, async () => {
          await clickUntilText(
            langPage,
            'button:not([disabled])',
            '#about',
            '关于',
          );
        }),
      ).toBe(true);
      await waitForPath(langPage, '/lang/zh/about');
      expect(langPage.url()).toBe(`${origin}/lang/zh/about`);

      await langPage.click('a');
      await waitForPath(langPage, '/lang/zh');
      await waitForText(langPage, '#key', '你好，世界');
      expect(langPage.url()).toBe(`${origin}/lang/zh`);

      expect(await langPage.cookies()).toContainEqual(
        expect.objectContaining({
          name: 'i18next',
          value: 'zh',
          httpOnly: false,
        }),
      );
      await langPage.goto(`${origin}/lang`);
      expect(langPage.url()).toBe(`${origin}/lang/zh`);
      await waitForText(langPage, '#key', '你好，世界');
    } finally {
      await langPage.close();
    }
  });

  test('renders localized pages and switches language with a legacy HttpOnly cookie', async () => {
    // Older releases left a server-owned English cookie in the browser.
    const returningPage = await openPage(true);
    try {
      await returningPage.goto(`${origin}/lang`);
      expect(returningPage.url()).toBe(`${origin}/lang/en`);
      await waitForText(returningPage, '#key', 'Hello World');
      await clickUntilText(
        returningPage,
        'button:not([disabled])',
        '#key',
        '你好，世界',
      );
      await waitForPath(returningPage, '/lang/zh');

      await returningPage.goto(`${origin}/lang`);
      expect(returningPage.url()).toBe(`${origin}/lang/zh`);
      await waitForText(returningPage, '#key', '你好，世界');
      expect(await returningPage.cookies()).toContainEqual(
        expect.objectContaining({
          name: 'i18next',
          value: 'zh',
          httpOnly: false,
        }),
      );
    } finally {
      await returningPage.close();
    }
  });
});
