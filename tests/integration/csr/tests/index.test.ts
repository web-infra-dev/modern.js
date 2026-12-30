import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, {
  type Browser,
  type LaunchOptions,
  type Page,
} from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
const helpFile = path.join(appDir, 'dist/static/account-help.txt');
const helpContent = 'Account help from the static middleware';

declare global {
  interface Window {
    firstAccountTheme?: string;
  }
}

async function visit(page: Page, url: string) {
  const response = await page.goto(url);
  expect(response?.status(), url).toBe(200);
  expect(page.url()).toBe(url);
}

const userLayout = 'main section[aria-label="User records"]';

async function expectUserRecord(page: Page, id: string, loadedId = id) {
  await page.waitForSelector(`${userLayout} .item-page`, { visible: true });
  await page.waitForSelector(`${userLayout} > p`, { visible: true });
  expect(await page.$eval(`${userLayout} > p`, el => el.innerText)).toBe(
    'user layout',
  );
  expect(await page.$eval(`${userLayout} h2`, el => el.innerText)).toBe(
    `User ${id}`,
  );
  expect(await page.$eval(`${userLayout} .item-page`, el => el.innerText)).toBe(
    `Loaded user: record-${loadedId}`,
  );
}

async function followUserLink(
  page: Page,
  label: string,
  url: string,
  id: string,
  loadedId = id,
) {
  const link = `::-p-aria([name="${label}"][role="link"])`;
  expect(await page.$eval(link, el => (el as HTMLAnchorElement).href)).toBe(
    url,
  );
  await page.locator(link).click();
  await page.waitForFunction(
    (selector, heading) =>
      document.querySelector(selector)?.textContent === heading,
    {},
    `${userLayout} h2`,
    `User ${id}`,
  );
  expect(page.url()).toBe(url);
  await expectUserRecord(page, id, loadedId);
}

describe.each(['dev', 'build + serve'])('CSR app: %s', mode => {
  let app: unknown;
  let origin: string;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://localhost:${port}`;
    await rm(path.join(appDir, 'dist'), { recursive: true, force: true });
    if (mode === 'dev') {
      app = await launchApp(appDir, port);
      // A bundler-emitted asset could bypass the static middleware entirely.
      await mkdir(path.dirname(helpFile), { recursive: true });
      await writeFile(helpFile, helpContent);
    } else {
      const build = await modernBuild(appDir);
      expect(build.code, build.stderr).toBe(0);
      app = await modernServe(appDir, port);
    }
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
  });

  beforeEach(async () => {
    page = await browser.newPage();
    // Each case observes its own first visit, not a previous case's HTTP cache.
    await page.setCacheEnabled(false);
  });
  afterEach(async () => {
    await page?.close();
  });
  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        if (app) await killApp(app);
      } finally {
        if (mode === 'dev') await rm(helpFile, { force: true });
      }
    }
  });

  if (mode === 'dev') {
    test('loads scripts and disk-only resources at the absolute dev asset prefix', async () => {
      const loadedScripts = new Set<string>();
      page.on('response', response => {
        if (response.ok() && response.request().resourceType() === 'script') {
          loadedScripts.add(response.url());
        }
      });
      const response = await page.goto(`${origin}/account`);
      expect(response?.ok()).toBe(true);
      const scripts = await page.evaluate(
        markup => {
          const doc = new DOMParser().parseFromString(markup, 'text/html');
          return Array.from(doc.querySelectorAll('script[src]'), script =>
            script.getAttribute('src'),
          );
        },
        await response!.text(),
      );
      expect(scripts.length).toBeGreaterThan(0);
      for (const src of scripts) {
        expect(src).toMatch(/^https?:\/\//);
        expect(new URL(src!).origin).toBe(origin);
        expect(loadedScripts.has(src!), `loaded script: ${src}`).toBe(true);
      }

      const link = await page.waitForSelector('#account-help', {
        visible: true,
      });
      const helpUrl = `${origin}/static/account-help.txt`;
      expect(await link!.evaluate(el => el.getAttribute('href'))).toBe(helpUrl);
      const [resource] = await Promise.all([
        page.waitForNavigation(),
        link!.click(),
      ]);
      expect(page.url()).toBe(helpUrl);
      expect(resource?.request().redirectChain()).toHaveLength(0);
      expect(resource?.status()).toBe(200);
      expect(await resource!.text()).toBe(helpContent);
    });

    test('keeps the legacy browser asset prefix usable in development', async () => {
      const response = await page.goto(`${origin}/account`);
      expect(response?.ok()).toBe(true);
      await page.waitForSelector('h1', { visible: true });
      const legacyPrefix = await page.evaluate(
        () => (window as Window & { __assetPrefix__?: string }).__assetPrefix__,
      );
      expect(legacyPrefix).toBe(origin);
      // Use the value as existing browser code would, as a base for an asset URL.
      const asset = await page.goto(`${legacyPrefix}/static/account-help.txt`);
      expect(asset?.status()).toBe(200);
      expect(await asset!.text()).toBe(helpContent);
    });
  }

  test('opens the configured and default filesystem entries independently', async () => {
    await visit(page, `${origin}/account`);
    await page.waitForSelector('main h1', { visible: true });
    expect(
      await page.$eval('main[aria-label="Account"] h1', el => el.innerText),
    ).toBe('Account settings');
    expect(await page.$$('main h1')).toHaveLength(1);
    expect(await page.$$('.item-page')).toHaveLength(0);

    await visit(page, `${origin}/user/123`);
    await page.waitForSelector('main h1', { visible: true });
    expect(await page.$eval('main h1', el => el.innerText)).toBe(
      'User directory',
    );
    expect(
      await page.$$('main[aria-label="Account"], select[name="theme"]'),
    ).toHaveLength(0);
    await page.waitForSelector('main .item-page', { visible: true });
  });

  test('shows each directly visited user and both levels of loader data', async () => {
    for (const id of ['123', '456']) {
      await visit(page, `${origin}/user/${id}`);
      await expectUserRecord(page, id);
    }
  });

  test('keeps the runtime router basename on direct visits and link navigation', async () => {
    await visit(page, `${origin}/user/123`);
    await expectUserRecord(page, '123');

    await visit(page, `${origin}/workspace/user/123`);
    await expectUserRecord(page, '123');
    const document = await page.evaluateHandle(() => window.document);
    await followUserLink(
      page,
      'Open user 456',
      `${origin}/workspace/user/456`,
      '456',
    );
    expect(await document.evaluate(node => node === window.document)).toBe(
      true,
    );
    await document.dispose();
  });

  test('shows the persisted profile after each save without reloading', async () => {
    const url = `${origin}/user/profile`;
    await visit(page, url);
    await page.waitForSelector(`${userLayout} output`, { visible: true });
    expect(await page.$eval(`${userLayout} h2`, el => el.innerText)).toBe(
      'Profile',
    );

    const document = await page.evaluateHandle(() => window.document);
    const savedProfile = () => page.$eval('output', el => el.textContent);
    let previous = 'No profile saved';
    expect(await savedProfile()).toBe(previous);
    for (const name of ['Ada Lovelace', 'Grace Hopper']) {
      await page.locator('input[name="name"]').fill(`  ${name}  `);
      expect(await savedProfile()).toBe(previous);
      await page.locator('button[type="submit"]').click();
      await page.waitForFunction(
        expected =>
          window.document.querySelector('output')?.textContent === expected,
        {},
        name,
      );
      expect(page.url()).toBe(url);
      expect(await document.evaluate(node => node === window.document)).toBe(
        true,
      );
      previous = name;
    }
    await document.dispose();

    expect((await page.reload())?.status()).toBe(200);
    expect(page.url()).toBe(url);
    await page.waitForSelector('output', { visible: true });
    expect(await savedProfile()).toBe(previous);
  });

  test('shows the loaded theme on the first visible account settings frame', async () => {
    await page.evaluateOnNewDocument(() => {
      // ResizeObserver runs after layout and before paint, including mounts
      // that happen later in a frame than a requestAnimationFrame callback.
      const layout = new ResizeObserver(() => {
        const select = document.querySelector<HTMLSelectElement>(
          'select[name="theme"]',
        );
        if (
          !select?.checkVisibility({
            checkVisibilityCSS: true,
            checkOpacity: true,
          })
        ) {
          return;
        }
        window.firstAccountTheme = select.value;
        layout.disconnect();
        mount.disconnect();
      });
      const mount = new MutationObserver(() => {
        const select = document.querySelector('select[name="theme"]');
        if (select) layout.observe(select);
      });
      mount.observe(document, { childList: true, subtree: true });
    });

    // Hold the real HTTP response, without changing its status or body.
    const preferencesUrl = `${origin}/account-preferences.json`;
    const session = await page.createCDPSession();
    let requestId: string | undefined;
    session.once('Fetch.requestPaused', event => {
      requestId = event.requestId;
    });
    try {
      await session.send('Fetch.enable', {
        patterns: [{ urlPattern: preferencesUrl, requestStage: 'Response' }],
      });
      const accountUrl = `${origin}/account`;
      expect(
        (
          await page.goto(accountUrl, { waitUntil: 'domcontentloaded' })
        )?.status(),
      ).toBe(200);
      expect(page.url()).toBe(accountUrl);
      await expect
        .poll(
          async () =>
            requestId !== undefined ||
            (await page.evaluate(() => window.firstAccountTheme)) !== undefined,
          { timeout: 15_000 },
        )
        .toBe(true);
      // Leave the response paused through a paint opportunity so a queued
      // render with the default theme cannot hide behind a fast response.
      const pendingTheme = await page.evaluate(async () => {
        await new Promise<void>(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
        return window.firstAccountTheme;
      });
      expect(pendingTheme).toBeUndefined();
      expect(requestId).toBeDefined();

      const responsePromise = page.waitForResponse(preferencesUrl);
      await session.send('Fetch.continueResponse', { requestId: requestId! });
      const response = await responsePromise;
      expect(response.ok()).toBe(true);
      const { theme } = await response.json();
      expect(theme).toBe('dark');
      const first = await page.waitForFunction(() => window.firstAccountTheme);
      expect(await first.jsonValue()).toBe(theme);
      expect(await page.$eval('select[name="theme"]', el => el.value)).toBe(
        theme,
      );
    } finally {
      await session.detach();
    }
  });

  test('changes route parameters but refreshes loader data only when allowed', async () => {
    await visit(page, `${origin}/user/111`);
    await expectUserRecord(page, '111');
    const document = await page.evaluateHandle(() => window.document);

    await followUserLink(
      page,
      'Open user 222 without reloading data',
      `${origin}/user/222?revalidate=false`,
      '222',
      '111',
    );
    expect(await document.evaluate(node => node === window.document)).toBe(
      true,
    );

    await followUserLink(
      page,
      'Open user 333 and refresh data',
      `${origin}/user/333?revalidate=true`,
      '333',
    );
    expect(await document.evaluate(node => node === window.document)).toBe(
      true,
    );
    await document.dispose();
  });

  test('renders the filesystem catch-all only at unmatched paths', async () => {
    for (const [pathname, heading] of [
      ['/user/123', 'User 123'],
      ['/user/profile', 'Profile'],
    ]) {
      await visit(page, `${origin}${pathname}`);
      await page.waitForSelector('main h2', { visible: true });
      expect(
        await page.$$eval('main h2', items => items.map(el => el.innerText)),
      ).toEqual([heading]);
    }

    const unmatchedURL = `${origin}/user/unknown/nested`;
    await page.goto(unmatchedURL);
    await page.waitForSelector('main h2', { visible: true });
    expect(page.url()).toBe(unmatchedURL);
    expect(await page.$eval('main h1', el => el.innerText)).toBe(
      'User directory',
    );
    expect(
      await page.$$eval('main h2', items => items.map(el => el.innerText)),
    ).toEqual(['No matching page']);
    expect(
      await page.$$(`${userLayout}, main[aria-label="Account"]`),
    ).toHaveLength(0);
  });
});
