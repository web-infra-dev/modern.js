import { randomUUID } from 'node:crypto';
import path from 'node:path';
import puppeteer, {
  type Browser,
  type HTTPRequest,
  type HTTPResponse,
  type Page,
} from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');

async function verifyUserPageElements(page: Page) {
  const layout = '.root-layout .user-layout';
  const profile = `${layout} [aria-label="User profile"]`;
  expect(await visibleText(page, '.root-layout')).toContain('root layout');
  expect(await visibleText(page, layout)).toContain('user layout');
  expect(await visibleText(page, profile)).toContain('Profile Component');
  expect(await visibleText(page, `${profile} .user-data`)).toBe('John Doe');
  expect(
    await visibleText(page, `${layout} .user-page .user-page-data-container`),
  ).toBe('user page data');
  expect(await visibleText(page, layout)).not.toContain('Loading...');
  await page.waitForSelector('.root-page', { hidden: true });
}

describe('streaming RSC routes in development', () => {
  let app: Awaited<ReturnType<typeof launchApp>>;
  let appPort: number;
  let page: Page;
  let browser: Browser;

  beforeAll(async () => {
    appPort = await getPort();
    app = await launchApp(appDir, appPort);
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
  });

  beforeEach(async () => {
    page = await browser.newPage();
  });

  afterEach(async () => {
    if (page && !page.isClosed()) await page.close();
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

    it('shows layout and child loader content on direct visits and navigation', async () => {
      const home = `http://localhost:${appPort}${baseUrl}`;
      const user = `${home}/user`;
      await page.goto(user);
      expect(page.url()).toBe(user);
      await verifyUserPageElements(page);

      await page.goto(home, { waitUntil: 'networkidle0' });
      await followLink(page, '.user-link', user, () =>
        verifyUserPageElements(page),
      );
    });

    it('keeps the server home value on hydration and uses the client loader when returning from a deep link', async () => {
      const home = `http://localhost:${appPort}${baseUrl}`;
      const homeContent = '.root-layout .root-page';
      await page.setJavaScriptEnabled(false);
      try {
        await page.goto(home);
        expect(await visibleText(page, homeContent)).toBe(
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
      expect(await visibleText(page, homeContent)).toBe(
        'root page from server',
      );

      await page.goto(`${home}/user`);
      expect(
        await visibleText(page, '.user-layout[data-hydrated="true"]'),
      ).toContain('user layout');
      await followLink(
        page,
        '.root-layout > .home-link',
        [home, `${home}/`],
        async () => {
          expect(await visibleText(page, homeContent)).toBe(
            'root page from client',
          );
          await page.waitForSelector('.user-layout', { hidden: true });
        },
      );
    });

    it('keeps the entry prefix on loader redirects from documents and links', () =>
      verifyRedirect(page, `http://localhost:${appPort}${baseUrl}`, () =>
        verifyUserPageElements(page),
      ));

    it('shows the matched and loaded ID from each dynamic address', async () => {
      const home = `http://localhost:${appPort}${baseUrl}`;
      const first = `${home}/match/alpha`;
      const second = `${home}/match/123`;
      await page.goto(first, { waitUntil: 'networkidle0' });
      expect(page.url()).toBe(first);
      expect(await visibleText(page, '.matched-id')).toBe('alpha');
      expect(await visibleText(page, '.loaded-id')).toBe('loader:alpha');

      await followLink(page, '.match-link', second, async () => {
        await expect.poll(() => visibleText(page, '.matched-id')).toBe('123');
        await expect
          .poll(() => visibleText(page, '.loaded-id'))
          .toBe('loader:123');
      });

      // Reopening the same address must also work as a document request.
      await page.reload();
      expect(page.url()).toBe(second);
      expect(await visibleText(page, '.matched-id')).toBe('123');
      expect(await visibleText(page, '.loaded-id')).toBe('loader:123');
    });

    it('styles directly opened layouts without app hydration', async () => {
      const home = `http://localhost:${appPort}${baseUrl}`;
      for (const [url, selector, text, color] of [
        [home, '.root-layout', 'root layout', 'rgb(255, 0, 0)'],
        [`${home}/user`, '.user-layout', 'user layout', 'rgb(0, 0, 255)'],
      ]) {
        const context = await browser.createBrowserContext();
        try {
          const initialPage = await context.newPage();
          // The layout is part of the initial HTML, even without any scripts.
          await initialPage.setJavaScriptEnabled(false);
          await initialPage.goto(url);
          await expectLayoutColor(initialPage, selector, text, color);
        } finally {
          await context.close();
        }

        // A direct visit must keep the same layout color after hydration.
        await page.goto(url, { waitUntil: 'networkidle0' });
        if (url === home) {
          await page.click('button[aria-expanded="false"]');
          await page.waitForSelector('.home-details', { visible: true });
        } else {
          await page.waitForSelector('.user-layout[data-hydrated="true"]');
        }
        await expectLayoutColor(page, selector, text, color);
      }
    });

    it('styles the layout and child page on same-document navigation', async () => {
      const home = `http://localhost:${appPort}${baseUrl}`;
      await page.goto(home, { waitUntil: 'networkidle0' });
      await followLink(page, '.user-link', `${home}/user`, async () => {
        const layout = '.root-layout .user-layout';
        await expectLayoutColor(page, layout, 'user layout', 'rgb(0, 0, 255)');
        await expectLayoutColor(
          page,
          `${layout} .user-page`,
          'User page',
          'rgb(0, 128, 0)',
        );
      });
    });

    it('opens an interactive client-only route without fetching route data', async () => {
      const origin = `http://localhost:${appPort}`;
      const home = `${origin}${baseUrl}`;
      await page.goto(home, { waitUntil: 'networkidle0' });
      const dataRequests: string[] = [];
      const recordDataRequest = (request: HTTPRequest) => {
        if (
          new URL(request.url()).origin === origin &&
          ['fetch', 'xhr'].includes(request.resourceType())
        ) {
          dataRequests.push(request.url());
        }
      };
      // There is no unrelated API traffic in this fixture during navigation.
      page.on('request', recordDataRequest);
      try {
        await followLink(
          page,
          '.client-only-link',
          `${home}/client-only`,
          async () => {
            const target = '.root-layout .client-only-page';
            await expectLayoutColor(
              page,
              `${target} .client-only-text`,
              'This page is purely a client component',
              'rgb(128, 0, 128)',
            );
            expect(
              await visibleText(page, `${target} .client-only-counter`),
            ).toBe('Count: 0');
            await page.click(`${target} .client-only-btn`);
            await expect
              .poll(() => visibleText(page, `${target} .client-only-counter`))
              .toBe('Count: 1');
            await page.waitForNetworkIdle();
            expect(dataRequests).toEqual([]);
          },
        );
      } finally {
        page.off('request', recordDataRequest);
      }
    });

    it('reads fresh server loader data on each client route visit', async () => {
      const context = await browser.createBrowserContext();
      try {
        const visitorPage = await context.newPage();
        const origin = `http://localhost:${appPort}`;
        const home = `${origin}${baseUrl}`;
        const path = `${baseUrl}/client-only-with-loader`;
        await visitorPage.goto(home, { waitUntil: 'networkidle0' });
        for (const visit of ['first', 'second']) {
          const visitor = randomUUID();
          await context.setCookie({
            name: 'visitor',
            value: visitor,
            domain: 'localhost',
            httpOnly: true,
            path,
          });
          const destination = `${origin}${path}?visit=${visit}`;
          const responses: string[] = [];
          const recordDataResponse = (response: HTTPResponse) => {
            if (
              response.ok() &&
              ['fetch', 'xhr'].includes(response.request().resourceType())
            ) {
              responses.push(response.url());
            }
          };
          visitorPage.on('response', recordDataResponse);
          try {
            await followLink(
              visitorPage,
              `a[href="${path}?visit=${visit}"]`,
              destination,
              async () => {
                expect(
                  await visibleText(
                    visitorPage,
                    '.client-only-with-loader-data',
                  ),
                ).toBe(`Welcome, ${visitor}`);
                expect(
                  responses.some(url => {
                    const response = new URL(url);
                    return (
                      response.origin === origin &&
                      response.pathname === path &&
                      response.searchParams.get('visit') === visit
                    );
                  }),
                ).toBe(true);
              },
            );
          } finally {
            visitorPage.off('response', recordDataResponse);
          }
          if (visit === 'first') {
            await followLink(
              visitorPage,
              '.root-layout > .home-link',
              [home, `${home}/`],
              async () => {
                await visitorPage.waitForSelector('.root-page', {
                  visible: true,
                });
              },
            );
          }
        }
      } finally {
        await context.close();
      }
    });
  });

  describe('server component routes', () => {
    const baseUrl = `/component`;

    it('shows the current document request path and query on each visit', async () => {
      const origin = `http://localhost:${appPort}`;
      await page.setJavaScriptEnabled(false);
      try {
        const directVisits = [
          `${baseUrl}?visit=first`,
          `${baseUrl}?visit=second`,
          `${baseUrl}/user?visit=third`,
        ];
        const visits = [
          ...directVisits.map(address => [address, address]),
          // The redirected document sees its own request, not the source URL.
          [`${baseUrl}/redirect?visit=source`, `${baseUrl}/user`],
        ];
        for (const [address, destination] of visits) {
          await page.goto(`${origin}${address}`);
          expect(page.url()).toBe(`${origin}${destination}`);
          const displayed = new URL(
            await visibleText(page, '.request-url'),
            origin,
          );
          expect(displayed.pathname + displayed.search).toBe(destination);
        }
      } finally {
        await page.setJavaScriptEnabled(true);
      }
    });

    it('replaces async server component content on same-document round trips', async () => {
      const home = `http://localhost:${appPort}${baseUrl}`;
      await page.goto(home, { waitUntil: 'networkidle0' });
      expect(page.url()).toBe(home);
      expect(await visibleText(page, '.message')).toBe('root page from server');

      await followLink(page, '.user-link', `${home}/user`, async () => {
        expect(await visibleText(page, '.user-layout .user-data')).toBe(
          'user data from server',
        );
        await page.waitForSelector('.message', { hidden: true });
        expect(await visibleText(page, '.user-layout')).not.toContain(
          'Loading...',
        );
      });

      await followLink(page, '.home-link', [home, `${home}/`], async () => {
        expect(await visibleText(page, '.message')).toBe(
          'root page from server',
        );
        await page.waitForSelector('.user-layout', { hidden: true });
        expect(await visibleText(page, '.root-layout')).not.toContain(
          'waiting for message...',
        );
      });
    });

    it('follows the absolute component redirect from documents and links', () =>
      verifyRedirect(
        page,
        `http://localhost:${appPort}${baseUrl}`,
        async () => {
          expect(await visibleText(page, '.user-layout')).toContain(
            'user page',
          );
          expect(await visibleText(page, '.user-layout .user-data')).toBe(
            'user data from server',
          );
          await page.waitForSelector('.message', { hidden: true });
        },
      ));
  });
});

async function verifyRedirect(
  page: Page,
  home: string,
  expectDestination: () => Promise<void>,
) {
  const source = `${home}/redirect`;
  const destination = `${home}/user`;
  const response = await fetch(source, { redirect: 'manual' });
  await response.body?.cancel();
  expect([301, 302, 303, 307, 308]).toContain(response.status);
  expect(new URL(response.headers.get('location') ?? '', source).href).toBe(
    destination,
  );

  await page.goto(source);
  expect(page.url()).toBe(destination);
  await expectDestination();

  await page.goto(home, { waitUntil: 'networkidle0' });
  expect(await visibleText(page, '.root-layout')).toContain('root layout');
  await followLink(page, '.redirect-link', destination, expectDestination);
}

async function expectLayoutColor(
  page: Page,
  selector: string,
  text: string,
  color: string,
) {
  expect(await visibleText(page, selector)).toContain(text);
  await expect
    .poll(() => page.$eval(selector, el => getComputedStyle(el).color))
    .toBe(color);
}

async function visibleText(page: Page, selector: string) {
  await page.waitForSelector(selector, { visible: true });
  return page.$eval(selector, el => (el as HTMLElement).innerText.trim());
}

async function followLink(
  page: Page,
  selector: string,
  destination: string | string[],
  verifyDestination: () => Promise<void>,
) {
  const urls = Array.isArray(destination) ? destination : [destination];
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.click(selector);
  await page.waitForFunction(
    addresses => addresses.includes(location.href),
    {},
    urls,
  );
  await verifyDestination();
  const settled = await page.evaluate(() => ({
    url: location.href,
    documentStart: performance.timeOrigin,
  }));
  expect(urls).toContain(settled.url);
  expect(settled.documentStart).toBe(documentStart);
}
