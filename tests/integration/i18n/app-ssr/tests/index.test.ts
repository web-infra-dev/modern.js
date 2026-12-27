import { readFileSync } from 'node:fs';
import path from 'path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../../utils/modernTestUtils';
import {
  clickUntilText,
  newCleanPage,
  sameDocument,
  waitForIdle,
  waitForPath,
  waitForText,
} from '../../test-utils';

rstest.setConfig({ testTimeout: 1000 * 60 * 2, hookTimeout: 1000 * 60 * 2 });

const projectDir = path.resolve(__dirname, '..');

const fetchWithTimeout = (url: string, init?: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });

const translations = {
  zh: { key: '你好，世界', about: '关于' },
  en: { key: 'Hello World', about: 'About' },
};

describe('app-ssr-i18n path and switch', () => {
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

  test('redirects the root path to the fallback language and renders and switches SSR translations', async () => {
    const page = await newCleanPage(browser, origin);
    try {
      await page.goto(`${origin}/zh`, { waitUntil: ['networkidle0'] });
      await waitForText(page, '#key', '你好，世界');
      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#en-button', '#key', 'Hello World');
        }),
      ).toBe(true);
      await waitForPath(page, '/en');
      expect(page.url()).toBe(`${origin}/en`);

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(page, '#zh-button', '#key', '你好，世界');
        }),
      ).toBe(true);
      await waitForPath(page, '/zh');
      expect(page.url()).toBe(`${origin}/zh`);
    } finally {
      await waitForIdle(page);
      await page.close();
    }

    const zhHtml = await (await fetchWithTimeout(`${origin}/zh`)).text();
    expect(zhHtml).toContain('你好，世界');
    expect(zhHtml).not.toContain('Hello World');
    const enHtml = await (await fetchWithTimeout(`${origin}/en`)).text();
    expect(enHtml).toContain('Hello World');
    expect(enHtml).not.toContain('你好，世界');

    const redirect = await fetchWithTimeout(`${origin}/`, {
      headers: {
        cookie: 'i18next=zh',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
      redirect: 'manual',
    });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('/en');
  });
});

describe('app-ssr-i18n public resources', () => {
  test('serves public locale resources and SSR translations in development and production', async () => {
    const isolated = await createIsolatedTestApp(projectDir);
    let devApp: Awaited<ReturnType<typeof launchApp>> | undefined;
    let prodApp: Awaited<ReturnType<typeof modernServe>> | undefined;
    try {
      const devPort = await getPort();
      const devOrigin = `http://localhost:${devPort}`;
      devApp = await launchApp(isolated.appDir, devPort);

      const textResponse = await fetchWithTimeout(`${devOrigin}/text.txt`, {
        redirect: 'manual',
      });
      expect(textResponse.status).toBe(200);
      expect(textResponse.headers.get('location')).toBeNull();
      expect(await textResponse.text()).toContain('test public');

      for (const lng of ['zh', 'en'] as const) {
        const response = await fetchWithTimeout(
          `${devOrigin}/locales/${lng}/translation.json`,
          { cache: 'no-store', redirect: 'manual' },
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('location')).toBeNull();
        expect(await response.json()).toEqual(translations[lng]);
      }

      const devZh = await fetchWithTimeout(`${devOrigin}/zh`, {
        redirect: 'manual',
      });
      expect(devZh.status).toBe(200);
      expect(devZh.headers.get('location')).toBeNull();
      expect(await devZh.text()).toContain('你好，世界');
      const devEn = await fetchWithTimeout(`${devOrigin}/en`, {
        redirect: 'manual',
      });
      expect(devEn.status).toBe(200);
      expect(await devEn.text()).toContain('Hello World');

      await killApp(devApp);
      devApp = undefined;

      const build = await modernBuild(isolated.appDir);
      expect(build.code, build.stderr).toBe(0);

      for (const lng of ['zh', 'en'] as const) {
        const content = JSON.parse(
          readFileSync(
            path.join(isolated.appDir, 'dist/locales', lng, 'translation.json'),
            'utf8',
          ),
        );
        expect(content).toEqual(translations[lng]);
      }

      const prodPort = await getPort();
      const prodOrigin = `http://localhost:${prodPort}`;
      prodApp = await modernServe(isolated.appDir, prodPort);

      for (const lng of ['zh', 'en'] as const) {
        const response = await fetchWithTimeout(
          `${prodOrigin}/locales/${lng}/translation.json`,
          { cache: 'no-store', redirect: 'manual' },
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('location')).toBeNull();
        expect(await response.json()).toEqual(translations[lng]);
      }

      const prodZh = await fetchWithTimeout(`${prodOrigin}/zh`, {
        redirect: 'manual',
      });
      expect(prodZh.status).toBe(200);
      expect(prodZh.headers.get('location')).toBeNull();
      expect(await prodZh.text()).toContain('你好，世界');
    } finally {
      if (devApp) {
        await killApp(devApp);
      }
      if (prodApp) {
        await killApp(prodApp);
      }
      await isolated.cleanup();
    }
  });
});

describe('app-ssr-i18n request detection', () => {
  let isolated: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: Awaited<ReturnType<typeof modernServe>>;
  let origin: string;

  beforeAll(async () => {
    isolated = await createIsolatedTestApp(projectDir);
    const build = await modernBuild(isolated.appDir, [], {
      env: { I18N_REQUEST_DETECTION: 'true' },
    });
    expect(build.code, build.stderr).toBe(0);
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await modernServe(isolated.appDir, port, {
      env: {
        PORT: port,
        NODE_ENV: 'production',
        I18N_REQUEST_DETECTION: 'true',
      },
    });
  });

  afterAll(async () => {
    if (app) {
      await killApp(app);
    }
    await isolated?.cleanup();
  });

  test('detects the SSR language from query, cookie and header in priority order and keeps it after hydration', async () => {
    const cases: Array<{
      url: string;
      headers: Record<string, string>;
      expected: 'zh' | 'en';
    }> = [
      {
        url: '/?lng=zh-Hant-TW',
        headers: { 'accept-language': 'en' },
        expected: 'zh',
      },
      {
        url: '/',
        headers: { cookie: 'i18next=zh-CN', 'accept-language': 'en' },
        expected: 'zh',
      },
      {
        url: '/?lng=fr-FR',
        headers: { cookie: 'i18next=zh-CN', 'accept-language': 'en' },
        expected: 'zh',
      },
      {
        url: '/?lng=en',
        headers: { cookie: 'i18next=zh-CN', 'accept-language': 'zh' },
        expected: 'en',
      },
      {
        url: '/',
        headers: { 'accept-language': 'en-US,en;q=0.9' },
        expected: 'en',
      },
    ];

    for (const { url, headers, expected } of cases) {
      const response = await fetchWithTimeout(`${origin}${url}`, {
        headers,
        redirect: 'manual',
      });
      const html = await response.text();
      expect(response.status, `${url} ${JSON.stringify(headers)}`).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      if (expected === 'zh') {
        expect(html).toContain('你好，世界');
        expect(html).not.toContain('Hello World');
      } else {
        expect(html).toContain('Hello World');
        expect(html).not.toContain('你好，世界');
      }
    }

    const browser = await puppeteer.launch(launchOptions as any);
    try {
      const page = await newCleanPage(browser, origin, 'zh-CN,zh;q=0.9');
      try {
        const response = await page.goto(`${origin}/`, {
          waitUntil: ['networkidle0'],
        });
        expect(await response?.text()).toContain('你好，世界');
        await waitForText(page, '#key', '你好，世界');
        await waitForIdle(page);
        await waitForText(page, '#key', '你好，世界');
      } finally {
        await waitForIdle(page);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});
