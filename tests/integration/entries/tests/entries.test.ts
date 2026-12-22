import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-server-entry');

async function withEntriesBrowser(
  profile: string,
  check: (page: Page, origin: string, dist: string) => Promise<void>,
  mode: 'development' | 'production' = 'development',
) {
  const fixture = await createIsolatedTestApp(appDir);
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Browser | undefined;
  try {
    if (profile === 'manual') {
      // This copy represents an app that declares only build and React dependencies.
      const manifestPath = path.join(fixture.appDir, 'package.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      delete manifest.dependencies['@modern-js/runtime'];
      delete manifest.dependencies['@modern-js/runtime-utils'];
      writeFileSync(manifestPath, JSON.stringify(manifest));
    }
    const port = await getPort();
    const env = { ENTRIES_PROFILE: profile };
    if (mode === 'production') {
      const build = await modernBuild(fixture.appDir, [], { env });
      expect(build.code, build.stderr).toBe(0);
      app = await modernServe(fixture.appDir, port, {
        env: { ...env, NODE_ENV: 'production', PORT: String(port) },
      });
    } else {
      app = await launchApp(fixture.appDir, port, {}, env);
    }
    browser = await puppeteer.launch(launchOptions);
    await check(
      await browser.newPage(),
      `http://localhost:${port}`,
      path.join(fixture.appDir, 'dist'),
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (app) await killApp(app);
      } finally {
        await fixture.cleanup();
      }
    }
  }
}

async function open(page: Page, origin: string, pathname: string) {
  const response = await page.goto(`${origin}${pathname}`, {
    waitUntil: 'domcontentloaded',
  });
  expect(response?.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe(pathname);
}

test('uses runtime plugin data on the first render of a directly opened App route', async () => {
  await withEntriesBrowser('app', async (page, origin) => {
    await open(page, origin, '/');
    await page.waitForSelector('main h1');
    expect(await page.$eval('main h1', h => h.textContent)).toBe('Home');

    await open(page, origin, '/about');
    await page.waitForSelector('main p');
    expect(await page.$eval('main h1', h => h.textContent)).toBe('About');
    expect(await page.$eval('main p', p => p.textContent)).toBe(
      'Initial data: Runtime plugin',
    );
  });
});

test('opens a nested page from root file routes without a custom entry', async () => {
  await withEntriesBrowser('routes', async (page, origin) => {
    await open(page, origin, '/user');
    await page.waitForSelector('h1');
    expect(await page.$eval('h1', h => h.textContent)).toBe('User directory');
  });
});

async function expectStartup(page: Page, expected: string[]) {
  expect(
    await page.$$eval('[aria-label="Application startup"]', statuses =>
      statuses.map(status => status.textContent),
    ),
  ).toEqual(expected);
}

test('runs the root custom client entry for both home and direct file routes', async () => {
  await withEntriesBrowser('custom-routes', async (page, origin) => {
    for (const [pathname, title] of [
      ['/', 'Directory home'],
      ['/user', 'User directory'],
    ]) {
      await open(page, origin, pathname);
      const heading = await page.waitForSelector('main h1', { visible: true });
      expect(await heading?.evaluate(h => h.innerText)).toBe(title);
      await expectStartup(page, ['Directory startup complete']);
    }
  });
});

test('promotes the package-named entry to home without sharing its startup with a sibling', async () => {
  await withEntriesBrowser('named', async (page, origin) => {
    for (const [pathname, title, status] of [
      ['/', 'Customer portal', 'Customer portal ready'],
      ['/entry-1', 'Staff portal', 'Staff portal ready'],
    ]) {
      await open(page, origin, pathname);
      const heading = await page.waitForSelector('main h1', { visible: true });
      expect(await heading?.evaluate(h => h.innerText)).toBe(title);
      await expectStartup(page, [status]);
    }
  });
});

async function readServerDocument(page: Page, url: string) {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/text\/html/);
  return page.evaluate(
    html => {
      const document = new DOMParser().parseFromString(html, 'text/html');
      const textOf = (selector: string) =>
        Array.from(document.querySelectorAll(selector), el => el.textContent);
      return {
        headings: textOf('main h1'),
        startup: textOf('[aria-label="Application startup"]'),
        serverNotices: textOf('[aria-label="Server response"]'),
      };
    },
    await response.text(),
  );
}

test('serves the current self-managed route in HTML before the browser app starts', async () => {
  await withEntriesBrowser('server', async (page, origin) => {
    for (const [pathname, title] of [
      ['/', 'Index'],
      ['/about', 'About'],
    ]) {
      const document = await readServerDocument(page, `${origin}${pathname}`);
      expect(document.headings).toEqual([title]);
      expect(document.startup).toEqual([]);

      await open(page, origin, pathname);
      await page.waitForSelector('[aria-label="Application startup"]', {
        visible: true,
      });
      await expectStartup(page, ['Browser router ready']);
      expect(await page.$eval('main h1', h => h.textContent)).toBe(title);
    }
  });
});

test('publishes only explicitly declared entries without running an unrequested custom startup', async () => {
  await withEntriesBrowser(
    'explicit',
    async (page, origin, dist) => {
      const { routes }: { routes: { urlPath: string; entryPath?: string }[] } =
        JSON.parse(readFileSync(path.join(dist, 'route.json'), 'utf8'));
      expect(routes.filter(route => route.urlPath === '/')).toHaveLength(1);
      expect(routes.map(route => route.urlPath)).not.toContain('/unlisted');
      expect(existsSync(path.join(dist, 'html/unlisted/index.html'))).toBe(
        false,
      );
      expect(existsSync(path.join(dist, 'html/unlisted.html'))).toBe(false);

      await open(page, origin, '/');
      const heading = await page.waitForSelector('main h1', { visible: true });
      expect(await heading?.evaluate(h => h.innerText)).toBe('Configured home');
      await expectStartup(page, []);
    },
    'production',
  );
});

test("runs each explicitly configured entry's own server and client startup", async () => {
  await withEntriesBrowser('explicit', async (page, origin) => {
    for (const [pathname, title, response, startup] of [
      ['/entry-1', 'Billing', 'Billing response', 'Billing ready'],
      ['/entry-2', 'Reports', 'Reports response', 'Reports ready'],
    ]) {
      const document = await readServerDocument(page, `${origin}${pathname}`);
      expect(document.headings).toEqual([title]);
      expect(document.serverNotices).toEqual([response]);
      expect(document.startup).toEqual([]);

      await open(page, origin, pathname);
      await page.waitForSelector('[aria-label="Application startup"]', {
        visible: true,
      });
      await expectStartup(page, [startup]);
      expect(await page.$eval('main h1', h => h.textContent)).toBe(title);
      const notice = await page.waitForSelector(
        '[aria-label="Server response"]',
        {
          visible: true,
        },
      );
      expect(await notice?.evaluate(element => element.textContent)).toBe(
        response,
      );
      expect(await page.$$('[aria-label="Server response"]')).toHaveLength(1);
    }
  });
});

test('publishes an HTML page that runs the manually mounted entry without a runtime dependency', async () => {
  await withEntriesBrowser(
    'manual',
    async (page, origin, dist) => {
      const html = path.join(dist, 'html/entry-1');
      expect(existsSync(path.join(html, 'index.html'))).toBe(true);
      expect(existsSync(path.join(html, 'index.jsx'))).toBe(false);

      await open(page, origin, '/entry-1');
      const heading = await page.waitForSelector('main h1', { visible: true });
      expect(await heading?.evaluate(h => h.innerText)).toBe(
        'Manual application',
      );
      await expectStartup(page, ['Mounted with React DOM']);
    },
    'production',
  );
});
