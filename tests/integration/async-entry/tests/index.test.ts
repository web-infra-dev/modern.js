import { once } from 'node:events';
import { createServer, get } from 'node:http';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
const mountId = 'async-entry-home-root';

async function expectHomepage(page: Page) {
  const mounted = await page.waitForSelector(`#${mountId} > div`, {
    visible: true,
  });
  expect(await mounted?.evaluate(element => element.textContent)).toBe('hello');
}

async function expectHomepageDependsOnStartup(
  browser: Browser,
  upstreamUrl: string,
  startupUrls: string[],
) {
  const startupPaths = new Set(
    startupUrls.map(url => {
      const { pathname, search } = new URL(url);
      return pathname + search;
    }),
  );
  let suppressStartup = true;
  const replacedResponses = new Set<string>();
  const proxy = createServer((request, response) => {
    const resource = request.url ?? '/';
    if (suppressStartup && startupPaths.has(resource)) {
      replacedResponses.add(resource);
      response.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'no-store',
      });
      response.end('void 0;');
      return;
    }

    const upstream = get(new URL(resource, upstreamUrl), body => {
      body.on('error', error => response.destroy(error));
      response.writeHead(body.statusCode!, body.headers);
      body.pipe(response);
    });
    upstream.on('error', error => response.destroy(error));
    response.on('close', () => upstream.destroy());
  });

  proxy.listen(0, '127.0.0.1');
  try {
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP address for the startup response proxy');
    }
    const proxyUrl = `http://127.0.0.1:${address.port}/`;
    const suppressed = await browser.newPage();
    // Our successful empty script omits the runtime's chunk registration.
    // Handle only that deliberate missing registration on this negative page.
    await suppressed.evaluateOnNewDocument(
      urls => {
        window.addEventListener('unhandledrejection', event => {
          const error = event.reason;
          if (
            error?.name === 'ChunkLoadError' &&
            error.type === 'missing' &&
            urls.includes(error.request)
          ) {
            event.preventDefault();
          }
        });
      },
      [...startupPaths].map(resource => new URL(resource, proxyUrl).href),
    );

    const withoutStartup = await suppressed.goto(proxyUrl, {
      waitUntil: 'load',
    });
    expect(withoutStartup?.status()).toBe(200);
    await expect
      .poll(() => replacedResponses.size, { timeout: 15_000 })
      .toBeGreaterThan(0);
    const rootText = await suppressed.evaluate(async id => {
      // Let load handlers and rendering run with no startup code delivered.
      for (let frame = 0; frame < 2; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      return document.getElementById(id)?.textContent;
    }, mountId);
    expect(
      rootText,
      'The homepage mounted after load without executing the startup response',
    ).toBe('');
    await suppressed.close();

    suppressStartup = false;
    const restored = await browser.newPage();
    await restored.setCacheEnabled(false);
    const withStartup = await restored.goto(proxyUrl);
    expect(withStartup?.status()).toBe(200);
    await expectHomepage(restored);
    await restored.close();
  } finally {
    const closed = new Promise<void>(resolve => proxy.close(() => resolve()));
    proxy.closeAllConnections();
    await closed;
  }
}

test('loads the production startup script asynchronously and mounts the homepage', async () => {
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr || build.stdout).toBe(0);

  const port = await getPort();
  const app = await modernServe(appDir, port);
  let browser: Browser | undefined;
  try {
    browser = await puppeteer.launch(launchOptions);
    const page = await browser.newPage();
    const deliveredScripts = new Set<string>();
    page.on('response', response => {
      if (response.ok() && response.request().resourceType() === 'script') {
        deliveredScripts.add(response.url());
      }
    });
    await page.coverage.startJSCoverage();

    const home = await page.goto(`http://127.0.0.1:${port}/`);
    expect(home?.status()).toBe(200);
    const initial = await page.evaluate(
      (html, url, id) => {
        const document = new DOMParser().parseFromString(html, 'text/html');
        const base = document.querySelector('base')?.getAttribute('href');
        const baseUrl = base ? new URL(base, url) : url;
        const scripts = Array.from(document.scripts).filter(script => {
          const type = script.type.trim().toLowerCase();
          return (
            !script.noModule &&
            (!type ||
              type === 'module' ||
              /^(application|text)\/(x-)?(java|ecma)script$/.test(type) ||
              /^text\/(javascript1\.[0-5]|jscript|livescript)$/.test(type))
          );
        });
        return {
          mountText: document.getElementById(id)?.textContent,
          urls: scripts.flatMap(script => {
            const src = script.getAttribute('src');
            return src ? [new URL(src, baseUrl).href] : [];
          }),
        };
      },
      await home!.text(),
      home!.url(),
      mountId,
    );
    expect(initial.mountText).toBe('');

    await expectHomepage(page);

    // The configured mount ID identifies the startup code rather than the App
    // component. Count only executed ranges: a preload or an unused module in
    // an evaluated bundle may contain that ID without running any startup code.
    const startupUrls = (await page.coverage.stopJSCoverage())
      .filter(
        ({ url, ranges, text }) =>
          (url === home!.url() || deliveredScripts.has(url)) &&
          ranges.some(({ start, end }) =>
            text.slice(start, end).includes(mountId),
          ),
      )
      .map(({ url }) => url);

    expect(
      startupUrls,
      'The browser must execute application startup code, not just preload it',
    ).not.toHaveLength(0);
    expect(
      startupUrls.filter(
        url => url === home!.url() || initial.urls.includes(url),
      ),
      'The application mounted, but startup ran in an initial document script',
    ).toEqual([]);

    // A later script can mention the mount ID without causing the mount.
    // Keep page load intact and compare no-op and unmodified responses.
    await expectHomepageDependsOnStartup(browser, home!.url(), startupUrls);
  } finally {
    await Promise.all([browser?.close(), killApp(app)]);
  }
});
