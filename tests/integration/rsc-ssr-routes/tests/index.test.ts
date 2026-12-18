import path from 'node:path';
import puppeteer, {
  type Browser,
  type HTTPRequest,
  type Page,
} from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
interface TestOptions {
  baseUrl: string;
  origin: string;
  page: Page;
}

async function visibleText(page: Page, selector: string) {
  const element = await page.waitForSelector(selector, { visible: true });
  return element!.evaluate(el => (el as HTMLElement).innerText.trim());
}

async function clickRoute(page: Page, selector: string, target: string) {
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.click(selector);
  await page.waitForFunction(
    expected =>
      location.pathname.replace(/\/$/, '') + location.search === expected,
    {},
    target,
  );
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
}

async function verifyUserPageElements(page: Page) {
  const layout = '.root-layout .user-layout';
  const profile = `${layout} [aria-label="User profile"]`;
  await page.waitForSelector(`${profile} .user-data`, { visible: true });
  expect(await visibleText(page, profile)).toContain('Profile Component');
  expect(await visibleText(page, `${profile} .user-data`)).toBe('John Doe');
  expect(await visibleText(page, `${layout} .user-page .user-data`)).toBe(
    'user page data',
  );
}

async function verifyRedirect(
  { baseUrl, origin, page }: TestOptions,
  expectDestination: () => Promise<void>,
) {
  const home = `${origin}${baseUrl}`;
  const source = `${home}/redirect`;
  const target = `${home}/user`;
  const response = await fetch(source, { redirect: 'manual' });
  expect(response.status).toBeGreaterThanOrEqual(300);
  expect(response.status).toBeLessThan(400);
  expect(new URL(response.headers.get('location')!, source).href).toBe(target);
  await page.goto(source, { waitUntil: 'networkidle0' });
  expect(page.url()).toBe(target);
  await expectDestination();
  await page.goto(home, { waitUntil: 'networkidle0' });
  await clickRoute(page, '.redirect-link', `${baseUrl}/user`);
  await expectDestination();
  expect(await page.$('.root-page')).toBeNull();
}

async function expectColor(page: Page, selector: string, color: string) {
  await page.waitForSelector(selector, { visible: true });
  await expect
    .poll(() => page.$eval(selector, el => getComputedStyle(el).color))
    .toBe(color);
}

describe('streaming RSC routes in development', () => {
  let app: Awaited<ReturnType<typeof launchApp>>;
  let origin: string;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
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

  describe('loader routes', () => {
    const baseUrl = `/loader`;

    it('shows layout and child loader content in their respective places on direct visits and navigation', async () => {
      await page.goto(`${origin}${baseUrl}/user`);
      await verifyUserPageElements(page);
      await page.goto(`${origin}${baseUrl}`, { waitUntil: 'networkidle0' });
      await clickRoute(page, '.user-link', `${baseUrl}/user`);
      await verifyUserPageElements(page);
      expect(await page.$('.root-page')).toBeNull();
    });

    it('keeps the entry for loader redirects on requests and RSC navigation', async () => {
      await verifyRedirect({ baseUrl, origin, page }, () =>
        verifyUserPageElements(page),
      );
    });

    it('uses server data on first load and client data when navigating home', async () => {
      const home = `${origin}${baseUrl}`;
      await page.setJavaScriptEnabled(false);
      try {
        await page.goto(home);
        expect(await visibleText(page, '.root-page')).toBe(
          'root page from server',
        );
      } finally {
        await page.setJavaScriptEnabled(true);
      }
      await page.goto(home, { waitUntil: 'networkidle0' });
      await page.click('button[aria-expanded="false"]');
      expect(await visibleText(page, '.home-details')).toBe(
        'Home page details',
      );
      expect(await visibleText(page, '.root-page')).toBe(
        'root page from server',
      );
      await clickRoute(page, '.user-link', `${baseUrl}/user`);
      await verifyUserPageElements(page);
      await clickRoute(page, '.home-link', baseUrl);
      expect(await visibleText(page, '.root-page')).toBe(
        'root page from client',
      );
      expect(await page.$('.user-layout')).toBeNull();
    });

    it('shows both the matched and loaded ID from each visited address', async () => {
      await page.goto(`${origin}${baseUrl}/match/alpha`, {
        waitUntil: 'networkidle0',
      });
      expect(await visibleText(page, '.matched-id')).toBe('alpha');
      expect(await visibleText(page, '.loaded-id')).toBe('alpha');

      // Follow the existing link to a different ID, then open that deep link afresh.
      await clickRoute(page, '.match-link', `${baseUrl}/match/123`);
      await expect.poll(() => visibleText(page, '.matched-id')).toBe('123');
      expect(await visibleText(page, '.loaded-id')).toBe('123');
      await page.reload();
      expect(await visibleText(page, '.matched-id')).toBe('123');
      expect(await visibleText(page, '.loaded-id')).toBe('123');
    });

    it('styles the initial route layouts without application JavaScript', async () => {
      const home = `${origin}${baseUrl}`;
      await page.setJavaScriptEnabled(false);
      try {
        await page.goto(home);
        await expectColor(page, '.root-layout', 'rgb(255, 0, 0)');
        await page.goto(`${home}/user`);
        await expectColor(page, '.root-layout .user-layout', 'rgb(0, 0, 255)');
      } finally {
        await page.setJavaScriptEnabled(true);
      }
    });

    it('applies both layout and child styles when following a route link', async () => {
      await page.goto(`${origin}${baseUrl}`, { waitUntil: 'networkidle0' });
      await expectColor(page, '.root-layout', 'rgb(255, 0, 0)');
      const enterUserPage = async () => {
        await clickRoute(page, '.user-link', `${baseUrl}/user`);
        await expectColor(page, '.user-layout', 'rgb(0, 0, 255)');
        await expectColor(page, '.user-layout .user-page', 'rgb(0, 128, 0)');
      };
      await enterUserPage();
      await clickRoute(page, '.home-link', baseUrl);
      await enterUserPage();
    });

    it('opens an interactive client-only route without requesting its route data', async () => {
      const home = `${origin}${baseUrl}`;
      const target = `${baseUrl}/client-only`;
      await page.goto(home, { waitUntil: 'networkidle0' });
      const requests: string[] = [];
      const recordRequest = (request: HTTPRequest) => {
        const url = new URL(request.url());
        if (
          url.origin === origin &&
          url.pathname === target &&
          ['fetch', 'xhr'].includes(request.resourceType())
        ) {
          requests.push(url.href);
        }
      };
      page.on('request', recordRequest);
      try {
        await clickRoute(page, '.client-only-link', target);
        expect(await visibleText(page, '.client-only-text')).toBe(
          'This page is purely a client component',
        );
        expect(await visibleText(page, '.client-only-counter')).toBe(
          'Count: 0',
        );
        await page.click('.client-only-btn');
        await expect
          .poll(() => visibleText(page, '.client-only-counter'))
          .toBe('Count: 1');
        expect(requests).toEqual([]);
      } finally {
        page.off('request', recordRequest);
      }
    });

    it('shows fresh server loader data for each client route navigation', async () => {
      const home = `${origin}${baseUrl}`;
      await page.goto(home, { waitUntil: 'networkidle0' });
      for (const visit of ['first', 'second']) {
        const target = `${baseUrl}/client-only-with-loader?visit=${visit}`;
        const requests: HTTPRequest[] = [];
        const record = (req: HTTPRequest) => {
          if (
            req.url() === `${origin}${target}` &&
            ['fetch', 'xhr'].includes(req.resourceType())
          )
            requests.push(req);
        };
        page.on('request', record);
        try {
          await clickRoute(page, `a[href="${target}"]`, target);
          expect(await visibleText(page, '.client-only-with-loader-data')).toBe(
            `Server visit: ${visit}`,
          );
          expect(requests.some(req => req.response()?.ok())).toBe(true);
        } finally {
          page.off('request', record);
        }
        await clickRoute(page, '.root-layout > .home-link', baseUrl);
      }
    });
  });

  describe('server component routes', () => {
    const baseUrl = `/component`;

    it('shows the current request path and query on separate visits', async () => {
      await page.setJavaScriptEnabled(false);
      try {
        for (const [visit, expected] of [
          [`${baseUrl}/user?visit=first`, `${baseUrl}/user?visit=first`],
          [`${baseUrl}?visit=second`, `${baseUrl}?visit=second`],
          // A redirected document must see the destination request, not its source or a previous query.
          [`${baseUrl}/redirect?visit=source`, `${baseUrl}/user`],
        ]) {
          await page.goto(`${origin}${visit}`);
          const address = await visibleText(page, '.request-url');
          const displayed = new URL(address, origin);
          expect(displayed.pathname + displayed.search).toBe(expected);
        }
      } finally {
        await page.setJavaScriptEnabled(true);
      }
    });

    it('replaces asynchronous server component content on round-trip navigation', async () => {
      await page.goto(`${origin}${baseUrl}`, { waitUntil: 'networkidle0' });
      expect(await visibleText(page, '.message')).toBe('root page from server');
      await clickRoute(page, '.user-link', `${baseUrl}/user`);
      expect(await visibleText(page, '.user-data')).toBe(
        'user data from server',
      );
      expect(await page.$('.message')).toBeNull();
      await clickRoute(page, '.home-link', baseUrl);
      expect(await visibleText(page, '.message')).toBe('root page from server');
      expect(await page.$('.user-data')).toBeNull();
    });

    it('follows the absolute server component redirect on requests and links', async () => {
      await verifyRedirect({ baseUrl, origin, page }, async () => {
        expect(await visibleText(page, '.user-layout .user-data')).toBe(
          'user data from server',
        );
      });
    });
  });
});
