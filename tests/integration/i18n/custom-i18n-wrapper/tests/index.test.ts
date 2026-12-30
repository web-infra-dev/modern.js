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
  waitForTextIncludes,
} from '../../test-utils';

const projectDir = path.resolve(__dirname, '..');
const traditionalText = '你好，世界（繁體中文）';

describe('i18n-custom-i18n-wrapper', () => {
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

  const openPage = (acceptLanguage = 'en') =>
    newCleanPage(browser, origin, acceptLanguage);

  test('loads SDK translations through the custom context and direct instance and switches language', async () => {
    const page = await openPage();
    try {
      const response = await page.goto(`${origin}/csr/en`, {
        waitUntil: ['networkidle0'],
      });
      expect(await response?.text()).not.toContain('Hello World from SDK');
      await waitForText(page, '#sdk-text', 'Hello World from SDK');
      await waitForText(page, '#direct-text', 'Hello World from SDK');

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(
            page,
            '#switch-zh',
            '#sdk-text',
            '你好，世界（SDK）',
          );
        }),
      ).toBe(true);
      await waitForText(page, '#direct-text', '你好，世界（SDK）');

      await clickUntilText(
        page,
        '#switch-en',
        '#sdk-text',
        'Hello World from SDK',
      );
      await waitForText(page, '#direct-text', 'Hello World from SDK');
    } finally {
      await waitForIdle(page);
      await page.close();
    }
  });

  test('detects query language in CSR with and without locale redirect', async () => {
    const page = await openPage();
    try {
      const detectUrl = `${origin}/csr/detect?lng=zh-Hant-TW`;
      const detectResponse = await page.goto(detectUrl, {
        waitUntil: ['networkidle0'],
      });
      const detectHtml = await detectResponse?.text();
      expect(detectHtml).not.toContain(traditionalText);
      expect(detectHtml).not.toContain('Hello World from SDK');
      expect(detectResponse?.request().redirectChain()).toHaveLength(0);
      await waitForText(page, '#sdk-text', traditionalText);
      await waitForTextIncludes(page, '#current-lang', 'zh-Hant-TW');
      expect(page.url()).toBe(detectUrl);

      await waitForIdle(page);
      const queryUrl = `${origin}/csr?lng=zh-Hant-TW`;
      const queryResponse = await page.goto(queryUrl, {
        waitUntil: ['networkidle0'],
      });
      const queryHtml = await queryResponse?.text();
      expect(queryHtml).not.toContain(traditionalText);
      expect(queryHtml).not.toContain('Hello World from SDK');
      await waitForText(page, '#direct-text', traditionalText);
      await waitForTextIncludes(page, '#current-lang', 'zh-Hant-TW');
      await waitForPath(page, '/csr/zh-Hant-TW');
      expect(page.url()).toBe(`${origin}/csr/zh-Hant-TW?lng=zh-Hant-TW`);

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(
            page,
            '#switch-en',
            '#direct-text',
            'Hello World from SDK',
          );
        }),
      ).toBe(true);
      await waitForPath(page, '/csr/en');
      expect(page.url()).toBe(`${origin}/csr/en?lng=zh-Hant-TW`);

      expect(
        await sameDocument(page, async () => {
          await clickUntilText(
            page,
            '#switch-zh-hant-tw',
            '#direct-text',
            traditionalText,
          );
        }),
      ).toBe(true);
      await waitForPath(page, '/csr/zh-Hant-TW');
      expect(page.url()).toBe(`${origin}/csr/zh-Hant-TW?lng=zh-Hant-TW`);
    } finally {
      await waitForIdle(page);
      await page.close();
    }
  });

  test('detects SSR language from query, cookie and header and keeps it after hydration', async () => {
    const cases: Array<{ url: string; headers: Record<string, string> }> = [
      { url: '/?lng=zh-Hant-TW', headers: {} },
      { url: '/', headers: { cookie: 'i18next=zh-Hant-TW' } },
      {
        url: '/',
        headers: { 'accept-language': 'zh-Hant-TW,zh;q=0.9' },
      },
    ];
    for (const { url, headers } of cases) {
      const response = await fetch(`${origin}${url}`, {
        headers,
        redirect: 'manual',
      });
      const html = await response.text();
      expect(response.status, `${url} ${JSON.stringify(headers)}`).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      expect(html).toContain(traditionalText);
      expect(html).not.toContain('Hello World from SDK');
    }

    const queryPage = await openPage();
    try {
      const response = await queryPage.goto(`${origin}/?lng=zh-Hant-TW`, {
        waitUntil: ['networkidle0'],
      });
      expect(await response?.text()).toContain(traditionalText);
      await waitForText(queryPage, '#translated-text', traditionalText);
      await waitForTextIncludes(queryPage, '#current-lang', 'zh-Hant-TW');
      await waitForIdle(queryPage);
      await waitForText(queryPage, '#translated-text', traditionalText);
      await waitForTextIncludes(queryPage, '#current-lang', 'zh-Hant-TW');
      expect(queryPage.url()).toBe(`${origin}/?lng=zh-Hant-TW`);

      expect(
        await sameDocument(queryPage, async () => {
          await clickUntilText(
            queryPage,
            '#switch-en',
            '#translated-text',
            'Hello World from SDK',
          );
        }),
      ).toBe(true);
      await clickUntilText(
        queryPage,
        '#switch-zh',
        '#translated-text',
        traditionalText,
      );
      expect(queryPage.url()).toBe(`${origin}/?lng=zh-Hant-TW`);
    } finally {
      await waitForIdle(queryPage);
      await queryPage.close();
    }

    const headerPage = await openPage('zh-Hant-TW,zh;q=0.9');
    try {
      const response = await headerPage.goto(`${origin}/`, {
        waitUntil: ['networkidle0'],
      });
      expect(await response?.text()).toContain(traditionalText);
      await waitForText(headerPage, '#translated-text', traditionalText);
      await waitForTextIncludes(headerPage, '#current-lang', 'zh-Hant-TW');
      await waitForIdle(headerPage);
      await waitForText(headerPage, '#translated-text', traditionalText);
      await waitForTextIncludes(headerPage, '#current-lang', 'zh-Hant-TW');
      expect(
        await sameDocument(headerPage, async () => {
          await clickUntilText(
            headerPage,
            '#switch-en',
            '#translated-text',
            'Hello World from SDK',
          );
        }),
      ).toBe(true);
      await clickUntilText(
        headerPage,
        '#switch-zh',
        '#translated-text',
        traditionalText,
      );
      expect(headerPage.url()).toBe(`${origin}/`);
    } finally {
      await waitForIdle(headerPage);
      await headerPage.close();
    }
  });
});
