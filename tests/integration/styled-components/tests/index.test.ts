import { once } from 'node:events';
import { type ServerResponse, createServer } from 'node:http';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixtureStreamDir = path.resolve(__dirname, '../fixtures/stream');
const fixtureStringDir = path.resolve(__dirname, '../fixtures/string');

async function withServerPage(
  fixtureDir: string,
  check: (page: Page, url: string) => Promise<void>,
  env: Record<string, string> = {},
) {
  const port = await getPort();
  const app = await launchApp(fixtureDir, port, {}, env);
  let browser: Browser | undefined;
  try {
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await check(page, `http://127.0.0.1:${port}`);
  } finally {
    try {
      await browser?.close();
    } finally {
      await killApp(app);
    }
  }
}

async function expectOnlyStyledMessageIsRed(page: Page) {
  const message = await page.$eval('#styled-message', element => ({
    text: element.textContent,
    color: getComputedStyle(element).color,
    visible: element.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    }),
  }));
  expect(message).toEqual({
    text: 'styled-components is working',
    color: 'rgb(255, 0, 0)',
    visible: true,
  });
  const headingColor = await page.$eval(
    'h1',
    element => getComputedStyle(element).color,
  );
  expect(headingColor).not.toBe(message.color);
}

test('styles the streaming SSR shell while later content is pending', async () => {
  // Keep the route's deferred data request open until the browser has styled the shell.
  const dataServer = createServer();
  const listening = once(dataServer, 'listening');
  dataServer.listen(0, '127.0.0.1');
  await listening;
  try {
    const address = dataServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP address for the deferred data server');
    }
    await withServerPage(
      fixtureStreamDir,
      async (page, url) => {
        // Use a regular browser UA so this request is not served as a crawler.
        const userAgent = await page.browser().userAgent();
        await page.setUserAgent(
          userAgent.replace('HeadlessChrome/', 'Chrome/'),
        );
        const dataRequest = once(dataServer, 'request', {
          signal: AbortSignal.timeout(30_000),
        });
        const navigation = page.goto(url, { waitUntil: 'domcontentloaded' });
        const [[, dataResponse]] = await Promise.race([
          Promise.all([
            dataRequest,
            page.waitForSelector('[role="status"]', { visible: true }),
          ]),
          navigation.then(response => {
            throw new Error(
              `Navigation finished before the streaming shell was observed (HTTP ${response?.status()})`,
            );
          }),
        ]);
        expect(await page.evaluate(() => document.readyState)).toBe('loading');
        await expectOnlyStyledMessageIsRed(page);

        (dataResponse as ServerResponse).end('Details loaded');
        const response = await navigation;
        expect(response?.status()).toBe(200);
        expect(await response?.text()).toContain('Details loaded');
      },
      { STYLED_COMPONENTS_TEST_DATA_URL: `http://127.0.0.1:${address.port}` },
    );
  } finally {
    const closed = once(dataServer, 'close');
    dataServer.close();
    dataServer.closeAllConnections();
    await closed;
  }
});

test('styles the initial string SSR page without client JavaScript', async () => {
  await withServerPage(fixtureStringDir, async (page, url) => {
    const response = await page.goto(url, { waitUntil: 'load' });
    expect(response?.status()).toBe(200);
    await expectOnlyStyledMessageIsRed(page);
  });
});

test('uses the configured namespace in the styled component class on the server', async () => {
  await withServerPage(fixtureStreamDir, async (page, url) => {
    const response = await page.goto(url, { waitUntil: 'load' });
    expect(response?.status()).toBe(200);
    await expectOnlyStyledMessageIsRed(page);

    const classes = await page.$eval(
      '#styled-message',
      element => element.className,
    );
    expect(classes).toContain('my-styled-components');
  });
});
