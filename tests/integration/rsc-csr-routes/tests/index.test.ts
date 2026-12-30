import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Browser, Page } from 'puppeteer';
import puppeteer from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');

interface TestConfig {
  mode: 'dev' | 'build';
}

interface TestOptions {
  baseUrl: string;
  appPort: number;
  page: Page;
}

async function visibleText(page: Page, selector: string) {
  await page.waitForSelector(selector, { visible: true });
  return page.$eval(selector, el => (el as HTMLElement).innerText.trim());
}

function runTests({ mode }: TestConfig) {
  describe(`${mode}`, () => {
    let app: any;
    let appPort: number;
    let page: Page;
    let browser: Browser;

    beforeAll(async () => {
      appPort = await getPort();

      if (mode === 'dev') {
        app = await launchApp(appDir, appPort);
      } else {
        const build = await modernBuild(appDir);
        expect(build.code, build.stderr || build.stdout).toBe(0);
        app = await modernServe(appDir, appPort);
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
        await killApp(app);
      }
    });

    describe('csr-rsc-routes-with-loader', () => {
      const baseUrl = `/loader`;

      it('shows layout and page loader results in their own regions', async () => {
        const home = `http://localhost:${appPort}${baseUrl}`;
        await page.goto(`${home}/user`);
        await verifyUserPageElements(page);

        await page.goto(home);
        await page.waitForSelector('.root-page', { visible: true });
        await page.click('.user-link');
        await verifyUserPageElements(page);
        expect(new URL(page.url()).pathname).toBe('/loader/user');
      });

      it('uses server data on entry and client data on the home link', async () => {
        await page.goto(`http://localhost:${appPort}${baseUrl}`);
        expect(await visibleText(page, '.root-page')).toBe(
          'root page from server',
        );
        const documentStart = await page.evaluate(() => performance.timeOrigin);

        await page.click('.user-link');
        expect(await visibleText(page, '.user-page-data-container')).toBe(
          'user page data',
        );
        await page.click('.home-link');
        expect(await visibleText(page, '.root-page')).toBe(
          'root page from client',
        );
        expect(new URL(page.url()).pathname).toMatch(/^\/loader\/?$/);
        await page.waitForSelector('.user-page', { hidden: true });
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(
          documentStart,
        );
      });

      it('follows the loader redirect within the same entry', () =>
        verifyRedirect(
          { baseUrl, appPort, page },
          verifyUserPageElements,
          302,
        ));

      it('styles each nested route on navigation and direct entry', async () => {
        const home = `http://localhost:${appPort}${baseUrl}`;
        await page.goto(home);
        await expectColor(page, '.root-layout', 'rgb(255, 0, 0)');
        const documentStart = await page.evaluate(() => performance.timeOrigin);
        await page.click('.user-link');
        await verifyUserColors(page);
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(
          documentStart,
        );

        await page.goto(`${home}/user`);
        await verifyUserColors(page);
      });

      it('opens the interactive client-only route without requesting route data', async () => {
        const home = `http://localhost:${appPort}${baseUrl}`;
        await page.goto(home);
        await page.waitForSelector('.root-page', { visible: true });
        const documentStart = await page.evaluate(() => performance.timeOrigin);
        const origin = new URL(home).origin;
        const dataRequests: string[] = [];
        // This fixture has no other API traffic during the click. Scripts and
        // styles may load, but a route data fetch (at any URL) is unnecessary.
        page.on('request', request => {
          if (
            new URL(request.url()).origin === origin &&
            ['fetch', 'xhr'].includes(request.resourceType())
          ) {
            dataRequests.push(request.url());
          }
        });

        await page.click('.client-only-link');
        expect(await visibleText(page, '.client-only-text')).toBe(
          'This page is purely a client component',
        );
        expect(page.url()).toBe(`${home}/client-only`);
        await expectColor(page, '.client-only-page', 'rgb(128, 0, 128)');
        expect(await visibleText(page, '.client-only-counter')).toBe(
          'Count: 0',
        );
        await page.click('.client-only-btn');
        expect(await visibleText(page, '.client-only-counter')).toBe(
          'Count: 1',
        );
        await page.waitForNetworkIdle();
        expect(dataRequests).toEqual([]);
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(
          documentStart,
        );
      });

      it('shows fresh server loader data on a client component route', async () => {
        const home = `http://localhost:${appPort}${baseUrl}`;
        const path = `${baseUrl}/client-only-with-loader`;
        await page.goto(home);
        await page.waitForSelector('.root-page', { visible: true });
        const documentStart = await page.evaluate(() => performance.timeOrigin);
        // Only a request to the destination can see this value, not home or client JS.
        const visitor = randomUUID();
        await page.browserContext().setCookie({
          name: 'visitor',
          value: visitor,
          domain: 'localhost',
          httpOnly: true,
          path,
        });

        await page.click('.client-only-with-loader-link');
        expect(await visibleText(page, '.client-only-with-loader-data')).toBe(
          `Welcome, ${visitor}`,
        );
        expect(new URL(page.url()).pathname).toBe(path);
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(
          documentStart,
        );
      });
    });

    describe('csr-rsc-routes-with-fetch', () => {
      const baseUrl = `/component`;

      it('shows the requested path and query on each direct visit', async () => {
        const home = `http://localhost:${appPort}${baseUrl}`;
        for (const query of ['?visit=first', '?visit=second']) {
          await page.goto(home + query);
          const shown = new URL(
            await visibleText(page, '.request-url'),
            new URL(home).origin,
          );
          expect(shown.pathname + shown.search).toBe(baseUrl + query);
        }
      });

      it('replaces async server content on a round trip between component routes', async () => {
        const home = `http://localhost:${appPort}${baseUrl}`;
        await page.goto(home);
        expect(await visibleText(page, '.message')).toBe(
          'root page from server',
        );
        const documentStart = await page.evaluate(() => performance.timeOrigin);

        await page.click('.user-link');
        await verifyComponentUser(page);
        expect(page.url()).toBe(`${home}/user`);

        await page.click('.home-link');
        expect(await visibleText(page, '.message')).toBe(
          'root page from server',
        );
        expect(new URL(page.url()).pathname).toMatch(/^\/component\/?$/);
        await page.waitForSelector('.user-layout', { hidden: true });
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(
          documentStart,
        );
      });

      it('follows the server component redirect to its explicit destination', () =>
        verifyRedirect({ baseUrl, appPort, page }, verifyComponentUser, 307));
    });
  });
}

async function verifyUserPageElements(page: Page) {
  const profile = '.root-layout .user-layout [aria-label="User profile"]';
  expect(await visibleText(page, '.user-page .user-page-data-container')).toBe(
    'user page data',
  );
  expect(await page.$('.root-layout .user-layout .user-page')).not.toBeNull();
  expect(await page.$(profile)).not.toBeNull();
  expect(await visibleText(page, `${profile} .user-data`)).toBe('John Doe');
  expect(await visibleText(page, profile)).toContain('Profile Component');
  const layoutText = await visibleText(page, '.root-layout .user-layout');
  expect(layoutText).not.toContain('Loading...');
  await page.waitForSelector('.root-page', { hidden: true });
}

async function verifyRedirect(
  { baseUrl, appPort, page }: TestOptions,
  verifyDestination: (page: Page) => Promise<void>,
  status: number,
) {
  const home = `http://localhost:${appPort}${baseUrl}`;
  const source = `${home}/redirect`;
  const destination = `${home}/user`;
  const response = await fetch(source, { redirect: 'manual' });
  expect(response.status).toBe(status);
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  expect(new URL(location!, source).href).toBe(destination);

  await page.goto(source);
  await verifyDestination(page);
  expect(page.url()).toBe(destination);

  await page.goto(home);
  await page.waitForSelector('.redirect-link', { visible: true });
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.click('.redirect-link');
  await verifyDestination(page);
  expect(page.url()).toBe(destination);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
}

async function verifyComponentUser(page: Page) {
  expect(await visibleText(page, '.user-layout .user-data')).toBe(
    'user data from server',
  );
  await page.waitForSelector('.root-page', { hidden: true });
}

async function expectColor(page: Page, selector: string, color: string) {
  await page.waitForSelector(selector, { visible: true });
  await expect
    .poll(() => page.$eval(selector, el => getComputedStyle(el).color), {
      timeout: 8000,
    })
    .toBe(color);
}

async function verifyUserColors(page: Page) {
  await expectColor(page, '.root-layout', 'rgb(255, 0, 0)');
  await expectColor(page, '.user-layout', 'rgb(0, 0, 255)');
  await expectColor(page, '.user-page', 'rgb(0, 128, 0)');
}

runTests({ mode: 'dev' });
runTests({ mode: 'build' });
