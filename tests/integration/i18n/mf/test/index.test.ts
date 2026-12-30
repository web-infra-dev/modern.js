import path from 'path';
import getPort from 'get-port';
import puppeteer, {
  type Browser,
  type HTTPResponse,
  type Page,
} from 'puppeteer';
import {
  createIsolatedTestApp,
  killApp,
  launchApp,
  launchOptions,
} from '../../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

async function startApp(name: string, env: Record<string, string> = {}) {
  const isolated = await createIsolatedTestApp(
    path.resolve(__dirname, '..', name),
  );
  try {
    // A wildcard bind can miss another listener on the IPv4 loopback.
    const port = await getPort({ host: '127.0.0.1' });
    const app = await launchApp(isolated.appDir, port, {}, env);
    return {
      origin: `http://localhost:${port}`,
      async close() {
        try {
          await killApp(app);
        } finally {
          await isolated.cleanup();
        }
      },
    };
  } catch (error) {
    await isolated.cleanup();
    throw error;
  }
}

let browser: Browser;
beforeAll(async () => {
  browser = await puppeteer.launch(launchOptions);
});
afterAll(async () => {
  await browser?.close();
});

async function visit<T>(
  url: string,
  check: (page: Page, response: HTTPResponse) => Promise<T>,
  preference?: { language: string; source: 'cookie' | 'localStorage' },
) {
  const page = await browser.newPage();
  try {
    const client = await page.createCDPSession();
    await client.send('Storage.clearDataForOrigin', {
      origin: new URL(url).origin,
      storageTypes: 'all',
    });
    if (preference) {
      const { language } = preference;
      // Make a browser-language fallback distinguishable from the saved choice.
      await client.send('Network.setUserAgentOverride', {
        userAgent: await browser.userAgent(),
        acceptLanguage: language === 'zh' ? 'en-US,en' : 'zh-CN,zh',
      });
      if (preference.source === 'cookie') {
        await page.setCookie({
          url,
          name: 'i18next',
          value: language,
          path: '/',
        });
      } else {
        await page.evaluateOnNewDocument(value => {
          localStorage.setItem('i18nextLng', value);
        }, language);
      }
    }
    const response = await page.goto(url, {
      waitUntil: 'networkidle0',
      timeout: 60_000,
    });
    if (!response) throw new Error(`Missing response for ${url}`);
    expect(response.status()).toBe(200);
    expect(page.url()).toBe(url);
    if (preference) {
      expect(await page.evaluate(() => navigator.language)).toBe(
        preference.language === 'zh' ? 'en-US' : 'zh-CN',
      );
    }
    return await check(page, response);
  } finally {
    await page.close();
  }
}

async function visibleText(page: Page, selector = '#key') {
  await page.waitForSelector(selector, { visible: true });
  return page.$eval(selector, element =>
    (element as HTMLElement).innerText.trim(),
  );
}

test('translates standalone component provider home and about pages', async () => {
  const app = await startApp('mf-component-provider');
  try {
    for (const [route, selector, text] of [
      ['/en', '#key', 'Hello World(provider)'],
      ['/zh', '#key', '你好，世界(provider)'],
      ['/en/about', '#about', 'About(provider)'],
      ['/zh/about', '#about', '关于(provider)'],
    ]) {
      await visit(app.origin + route, async (page, response) => {
        const initialText = await page.evaluate(
          (html, selector) => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            return doc.querySelector(selector)?.textContent?.trim();
          },
          await response.text(),
          selector,
        );
        expect(initialText).toBe(text);
        expect(await visibleText(page, selector)).toBe(text);
      });
    }
  } finally {
    await app.close();
  }
});

test('uses the saved cookie on the provider home and the route language for data', async () => {
  const app = await startApp('mf-app-provider');
  try {
    const results = [];
    for (const language of ['zh', 'en']) {
      const home = await visit(app.origin + '/', page => visibleText(page), {
        language,
        source: 'cookie',
      });
      const data = await visit(`${app.origin}/${language}/test`, page =>
        visibleText(page),
      );
      results.push({ language, home, data });
    }
    expect(results).toEqual([
      {
        language: 'zh',
        home: '你好，世界(provider)',
        data: '你好，世界(provider)',
      },
      {
        language: 'en',
        home: 'Hello World(provider)',
        data: 'Hello World(provider)',
      },
    ]);
  } finally {
    await app.close();
  }
});

test('restores the custom entry language from either cookie or local storage', async () => {
  const app = await startApp('mf-app-provider');
  try {
    const results = [];
    for (const source of ['cookie', 'localStorage'] as const) {
      for (const language of ['zh', 'en']) {
        const text = await visit(
          app.origin + '/custom',
          page => visibleText(page),
          { language, source },
        );
        results.push({ source, language, text });
      }
    }
    expect(results).toEqual([
      { source: 'cookie', language: 'zh', text: '你好，世界(provider-custom)' },
      {
        source: 'cookie',
        language: 'en',
        text: 'Hello World(provider-custom)',
      },
      {
        source: 'localStorage',
        language: 'zh',
        text: '你好，世界(provider-custom)',
      },
      {
        source: 'localStorage',
        language: 'en',
        text: 'Hello World(provider-custom)',
      },
    ]);
  } finally {
    await app.close();
  }
});

describe('federated translations', () => {
  type App = Awaited<ReturnType<typeof startApp>>;
  let component: App;
  let application: App;
  let host: App;

  beforeAll(async () => {
    // The host fetches both manifests even when visiting only one remote.
    component = await startApp('mf-component-provider');
    application = await startApp('mf-app-provider');
    host = await startApp('mf-consumer', {
      COMPONENT_PROVIDER_ORIGIN: component.origin,
      APP_PROVIDER_ORIGIN: application.origin,
    });
  });

  afterAll(async () => {
    await Promise.all([
      host?.close(),
      application?.close(),
      component?.close(),
    ]);
  });

  test('keeps remote component translations separate from the host language', async () => {
    for (const [language, greeting, about] of [
      ['en', 'Hello World(consumer)', 'About(consumer)'],
      ['zh', '你好，世界(consumer)', '关于(consumer)'],
    ]) {
      await visit(`${host.origin}/${language}`, async page => {
        expect(await visibleText(page, '#about p:first-of-type')).toBe(
          'Hello World(provider)',
        );
        expect(await visibleText(page, '#about p:last-of-type')).toBe(about);
        expect(await visibleText(page)).toContain(greeting);
      });
    }
  });

  test('renders both remote app entries with the selected language and distinct resources', async () => {
    for (const [route, text] of [
      ['/zh/remote-2', '你好，世界(provider-custom)'],
      ['/en/remote-2', 'Hello World(provider-custom)'],
      ['/zh/remote', '你好，世界(consumer)'],
      ['/en/remote', 'Hello World(consumer)'],
    ]) {
      await visit(host.origin + route, async page => {
        expect(await visibleText(page)).toBe(text);
        expect(await visibleText(page, 'h2')).toBe('远程应用页面');
        expect(await visibleText(page, 'body')).not.toMatch(
          /正在加载远程应用|加载失败|重试/,
        );
      });
    }
  });
});
