import { type ChildProcess, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';
import config from '../modern.config';

rstest.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const appDir = path.resolve(__dirname, '..');

test('delivers streaming and string SSR without writing client assets to disk', async () => {
  const fixture = await createIsolatedTestApp(appDir);
  const dist = path.join(fixture.appDir, 'dist');
  let app: ChildProcess | undefined;

  try {
    const port = await getPort();
    const origin = `http://127.0.0.1:${port}`;
    app = await launchApp(
      fixture.appDir,
      port,
      {},
      {
        SERVER_ONLY_SSR_ASSETS: '1',
      },
    );
    const { routes } = JSON.parse(
      fs.readFileSync(path.join(dist, 'route.json'), 'utf-8'),
    ) as { routes: { urlPath: string; entryPath: string }[] };
    const clientFiles = new Set([
      'routes-manifest.json',
      'loadable-stats.json',
    ]);

    for (const { route, entry, rendered } of [
      {
        route: '/monitors',
        entry: 'monitors',
        rendered: '<div id="indexSign">monitors exist in page index: 1</div>',
      },
      { route: '/a', entry: 'custom', rendered: '<div>Hello Modern.js</div>' },
    ]) {
      const url = new URL(route, origin);
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status, route).toBe(200);
      const html = await response.text();
      expect(html.replace(/<!--[^]*?-->/g, ''), route).toContain(rendered);

      const scripts = [...html.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)].map(
        ([, src]) => new URL(src, url),
      );
      const entryScript = scripts.find(script =>
        script.pathname.endsWith(`/${entry}.js`),
      );
      expect(entryScript, route).toBeDefined();
      expect(entryScript!.origin).toBe(origin);
      const script = await fetch(entryScript!, {
        signal: AbortSignal.timeout(10_000),
      });
      expect(script.status, entry).toBe(200);
      expect(script.headers.get('content-type')).toContain('javascript');
      expect(await script.text()).not.toBe('');

      const template = routes.find(item => item.urlPath === route)?.entryPath;
      expect(template, route).toMatch(/\.html$/);
      clientFiles.add(template!);
      for (const script of scripts) {
        clientFiles.add(decodeURIComponent(script.pathname.slice(1)));
      }
    }

    expect(
      [...clientFiles].filter(file => fs.existsSync(path.join(dist, file))),
    ).toEqual([]);
  } finally {
    try {
      if (app) await killApp(app);
    } finally {
      await fixture.cleanup();
    }
  }
}, 60_000);

const HASHED_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const weakETag = /^W\/"[^"]+"$/;
const readPublicFile = (file: string) =>
  fs.readFileSync(path.join(appDir, 'config/public', file));
const publicFiles = ['MP_verify_abcdef.txt', 'notes.0123456789ab.txt'].map(
  file => [`/${file}`, `config/public/${file}`] as const,
);

const getStaticFiles = () => {
  const js = fs
    .readdirSync(path.join(appDir, 'dist/static/js'))
    .find(file => /\.[0-9a-f]{8,}\.js$/.test(file));
  expect(js).toBeDefined();
  return [
    [`/static/js/${js}`, `dist/static/js/${js}`],
    ['/static/image/icon.png', 'config/icon.png'],
    ['/favicon.ico', 'config/favicon.ico'],
    ...publicFiles,
    [
      '/static/locales/fr.0123456789ab.json',
      'static/locales/fr.0123456789ab.json',
    ],
  ];
};

test(
  'delivers loadable CommonJS server configuration using the project tsconfig',
  { timeout: 75_000 },
  async () => {
    const build = await modernBuild(appDir, [], {
      spawnOptions: { signal: AbortSignal.timeout(45_000) },
    });
    expect(build.code, build.stderr || build.stdout).toBe(0);
    expect(`${build.stdout}${build.stderr}`).not.toContain(
      'tsconfig.server.json',
    );

    const loaded = execFileSync(
      process.execPath,
      [
        '--no-experimental-require-module',
        '-e',
        'console.log(typeof require("./server/modern.server.js").default)',
      ],
      { cwd: path.join(appDir, 'dist'), encoding: 'utf8', timeout: 15_000 },
    );
    expect(loaded.trim()).toBe('object');

    const port = await getPort();
    const app = await modernServe(appDir, port);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-message')).toBe('alias test');
      expect(response.headers.get('content-type')).toMatch(/^text\/html\b/);
      await response.body?.cancel();
    } finally {
      await killApp(app);
    }
  },
);

describe.each(['dev', 'prod'])('server in %s', mode => {
  let app: ChildProcess | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await getPort();
    baseUrl = `http://127.0.0.1:${port}`;
    if (mode === 'dev') {
      app = await launchApp(appDir, port);
    } else {
      const build = await modernBuild(appDir);
      expect(build.code, build.stderr || build.stdout).toBe(0);
      app = await modernServe(appDir, port);
    }
    expect(app?.pid).toBeDefined();
  });

  afterAll(async () => {
    if (app) {
      await killApp(app);
    }
  });

  test('delivers application and plugin middleware effects only on their responses', async () => {
    const file = '/MP_verify_abcdef.txt';
    for (const route of ['/', file]) {
      const res = await fetch(baseUrl + route, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status, route).toBe(200);
      expect(res.headers.get('x-middleware'), route).toMatch(
        /^request; dur=\d+$/,
      );
      expect(res.headers.get('x-message'), route).toBe('alias test');
      expect(res.headers.get('x-plugin-middleware'), route).toMatch(
        /^request; dur=\d+$/,
      );
      const renderTiming = /(?:^|,\s*)render;\s*dur=\d+/;
      if (route === '/') {
        expect(res.headers.get('content-type')).toMatch(/^text\/html\b/);
        expect(res.headers.get('server-timing')).toMatch(renderTiming);
        expect(res.headers.get('x-plugin-render-middleware')).toMatch(
          /^plugin; dur=\d+$/,
        );
        expect(await res.text()).toMatch(/<body\b[^>]*>\s*<h3>bytedance<\/h3>/);
      } else {
        expect(res.headers.get('content-type')).toMatch(/^text\/plain\b/);
        expect(res.headers.get('server-timing') ?? '').not.toMatch(
          renderTiming,
        );
        expect(res.headers.get('x-plugin-render-middleware')).toBeNull();
        expect(Buffer.from(await res.arrayBuffer())).toEqual(
          readPublicFile(path.basename(file)),
        );
      }
    }
  });

  test('redirects requests that trigger the render middleware', async () => {
    const redirect = await fetch(`${baseUrl}/?auth=1`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('/login');
    expect(redirect.headers.get('x-plugin-render-middleware')).toBeNull();
    expect(await redirect.text()).not.toMatch(/<(?:html|body|h3)\b/i);

    const normal = await fetch(`${baseUrl}/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    expect(normal.status).toBe(200);
    expect(normal.headers.get('location')).toBeNull();
    expect(normal.headers.get('content-type')).toMatch(/^text\/html\b/);
    expect(await normal.text()).toMatch(/<h3>bytedance<\/h3>/);
  });

  test('answers OPTIONS only with the matching production handler', async () => {
    const options = await fetch(`${baseUrl}/api/options`, {
      method: 'OPTIONS',
      signal: AbortSignal.timeout(15_000),
    });
    expect(options.status).toBe(204);
    expect(await options.text()).toBe('');
    if (mode === 'prod') {
      expect(options.headers.get('x-options-handler')).toBe('ok');
      for (const [pathname, method] of [
        ['/api/options', 'GET'],
        ['/activity', 'OPTIONS'],
      ]) {
        const unmatched = await fetch(baseUrl + pathname, {
          method,
          signal: AbortSignal.timeout(15_000),
        });
        expect(
          unmatched.headers.get('x-options-handler'),
          `${method} ${pathname}`,
        ).toBeNull();
        await unmatched.body?.cancel();
      }
    }
  });

  test('revalidates the delivered static representation', async () => {
    let firstPublicETag: string | undefined;
    for (const [url, file] of mode === 'dev' ? publicFiles : getStaticFiles()) {
      const endpoint = baseUrl + url;
      const first = await fetch(endpoint, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(first.status, url).toBe(200);
      const contents = fs.readFileSync(path.join(appDir, file));
      expect(Buffer.from(await first.arrayBuffer()), url).toEqual(contents);
      const etag = first.headers.get('etag')!;
      expect(etag, url).toMatch(weakETag);
      const cacheControl = first.headers.get('cache-control');

      const validators =
        mode === 'dev'
          ? [etag]
          : [etag, etag.replace(/^W\//, ''), `"other, tag", ${etag}`, '*'];
      for (const method of mode === 'dev' ? ['GET'] : ['GET', 'HEAD']) {
        for (const validator of validators) {
          const res = await fetch(endpoint, {
            method,
            headers: { 'If-None-Match': validator },
            signal: AbortSignal.timeout(15_000),
          });
          expect(res.status, `${method} ${url} with ${validator}`).toBe(304);
          expect(await res.text()).toBe('');
          expect(res.headers.get('etag')).toBe(etag);
          expect(res.headers.get('cache-control')).toBe(cacheControl);
        }
      }

      if (url === publicFiles[0][0]) {
        firstPublicETag = etag;
      }
      const isSecondPublicFile = url === publicFiles[1][0];
      if (mode === 'prod' || isSecondPublicFile) {
        const staleETag = isSecondPublicFile
          ? firstPublicETag!
          : 'W/"previous-version"';
        expect(staleETag, url).toMatch(weakETag);
        expect(staleETag, url).not.toBe(etag);
        const stale = await fetch(endpoint, {
          headers: { 'If-None-Match': staleETag },
          signal: AbortSignal.timeout(15_000),
        });
        expect(stale.status, url).toBe(200);
        expect(Buffer.from(await stale.arrayBuffer()), url).toEqual(contents);
        expect(stale.headers.get('etag')).toBe(etag);
        expect(stale.headers.get('cache-control')).toBe(cacheControl);
      }

      if (mode === 'prod') {
        const head = await fetch(endpoint, {
          method: 'HEAD',
          signal: AbortSignal.timeout(15_000),
        });
        expect(head.status, url).toBe(200);
        expect(await head.text()).toBe('');
        expect(head.headers.get('etag')).toBe(etag);
        expect(head.headers.get('cache-control')).toBe(cacheControl);
      }
    }
  });

  if (mode === 'dev') {
    test('delivers separate non-executable JSON payloads for hydration', async () => {
      const report = 'annual-review-2027';
      const browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        const response = await page.goto(
          `${baseUrl}/monitors?report=${report}`,
          {
            waitUntil: 'domcontentloaded',
          },
        );
        expect(response?.status()).toBe(200);
        const payloads = await page.evaluate(
          (html, selectedReport) => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const scripts = [...doc.scripts];
            const blocks = scripts
              .filter(script => script.type === 'application/json')
              .map(script => JSON.parse(script.textContent!));
            return {
              requestBlock: blocks.findIndex(
                data =>
                  data?.context?.request?.query?.report === selectedReport,
              ),
              loaderBlock: blocks.findIndex(data =>
                Object.values(data?.loaderData ?? {}).some(
                  (item: any) => item?.report === selectedReport,
                ),
              ),
              executableCopy: scripts.some(
                script =>
                  !script.src &&
                  (!script.type ||
                    script.type === 'module' ||
                    /(?:ecma|java)script/i.test(script.type)) &&
                  script.textContent?.includes(selectedReport),
              ),
            };
          },
          await response!.text(),
          report,
        );
        expect(payloads.requestBlock).toBeGreaterThanOrEqual(0);
        expect(payloads.loaderBlock).toBeGreaterThanOrEqual(0);
        expect(payloads.requestBlock).not.toBe(payloads.loaderBlock);
        expect(payloads.executableCopy).toBe(false);

        await page.waitForSelector('#toUser[data-ready="true"]');
        expect(await page.$eval('#current-report', el => el.textContent)).toBe(
          `Viewing report: ${report}`,
        );
        await page.click('#toUser');
        await page.waitForSelector('#userSign', { visible: true });
        expect(new URL(page.url()).pathname).toBe('/monitors/user');
      } finally {
        await browser.close();
      }
    });

    test('observes request monitor events in SSR and same-document navigation', async () => {
      const report = 'quarterly-summary';
      const browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        const response = await page.goto(
          `${baseUrl}/monitors?report=${report}`,
          {
            waitUntil: 'domcontentloaded',
          },
        );
        expect(response?.status()).toBe(200);
        expect(response?.headers()['x-monitor-events']).toBe(
          'index-loader, layout',
        );
        const initialContent = await page.evaluate(
          html => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            return ['#runtimeSign', '#indexSign', '#current-report'].map(
              selector => doc.querySelector(selector)?.textContent,
            );
          },
          await response!.text(),
        );
        expect(initialContent).toEqual([
          'monitors exist in RuntimeContext: 1',
          'monitors exist in page index: 1',
          `Viewing report: ${report}`,
        ]);

        await page.waitForSelector('#toUser[data-ready="true"]');
        const initialDocument = await page.evaluateHandle(() => document);
        const [dataResponse] = await Promise.all([
          page.waitForResponse(
            res =>
              new URL(res.url()).searchParams.get('report') === report &&
              res.headers()['x-monitor-events'] === 'user-loader',
            { timeout: 15_000 },
          ),
          page.click('#toUser'),
        ]);
        expect(dataResponse.status()).toBe(200);
        await page.waitForSelector('#user-report', { visible: true });
        expect(new URL(page.url()).pathname).toBe('/monitors/user');
        expect(
          await page.evaluate(
            previous => previous === document,
            initialDocument,
          ),
        ).toBe(true);
        await initialDocument.dispose();
        expect(await page.$eval('#userSign', el => el.textContent)).toBe(
          'monitors exist in page user: 1',
        );
        expect(await page.$eval('#user-report', el => el.textContent)).toBe(
          `Details for report: ${report}`,
        );
      } finally {
        await browser.close();
      }
    });

    // Build assets are served by the Rsbuild dev server in development.
    test('applies the default static cache policy to development public files', async () => {
      for (const file of ['MP_verify_abcdef.txt', 'notes.0123456789ab.txt']) {
        const res = await fetch(`${baseUrl}/${file}`);
        expect(res.status, file).toBe(200);
        expect(await res.text(), file).toBe(
          fs.readFileSync(path.join(appDir, 'config/public', file), 'utf8'),
        );
        expect(res.headers.get('cache-control'), file).toBe('no-cache');
      }
    });
  } else {
    test('delivers distinct production pages with working icon links', async () => {
      const assertIcon = async (url: string, mime: string, source: string) => {
        expect(new URL(url).origin).toBe(baseUrl);
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        expect(res.status, url).toBe(200);
        expect(res.headers.get('content-type'), url).toBe(mime);
        expect(Buffer.from(await res.arrayBuffer()), url).toEqual(
          fs.readFileSync(path.join(appDir, source)),
        );
      };

      const browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        for (const [entry, route, shown, other] of [
          ['index', '/', 'hello', 'Activity page'],
          ['activity', '/activity', 'Activity page', 'hello'],
        ]) {
          const url = baseUrl + route;
          const response = await page.goto(url, {
            waitUntil: 'domcontentloaded',
          });
          expect(response?.status(), route).toBe(200);
          expect(response?.headers()['content-type'], route).toMatch(
            /^text\/html\b/,
          );
          const built = fs.readFileSync(
            path.join(appDir, 'dist/html', entry, 'index.html'),
            'utf8',
          );
          for (const html of [built, await response!.text()]) {
            const links = await page.evaluate(
              (markup, address) => {
                const doc = new DOMParser().parseFromString(
                  markup,
                  'text/html',
                );
                const href = (link: HTMLLinkElement | null) => {
                  const value = link?.getAttribute('href');
                  return value ? new URL(value, address).href : null;
                };
                const favicon =
                  doc.querySelector<HTMLLinkElement>('link[rel="icon"]');
                const touch = doc.querySelector<HTMLLinkElement>(
                  'link[rel="apple-touch-icon"]',
                );
                return {
                  favicon: href(favicon),
                  touch: href(touch),
                  sizes: touch?.getAttribute('sizes'),
                };
              },
              html,
              url,
            );
            expect(links.favicon, route).toBe(`${baseUrl}/favicon.ico`);
            expect(links.touch, route).toBe(`${baseUrl}/static/image/icon.png`);
            expect(links.sizes, route).toBe('180x180');
            await assertIcon(
              links.favicon!,
              'image/x-icon',
              'config/favicon.ico',
            );
            await assertIcon(links.touch!, 'image/png', 'config/icon.png');
          }
          await page.waitForFunction(
            text => document.body.innerText.split('\n').includes(text),
            {},
            shown,
          );
          expect(
            await page.evaluate(() => document.body.innerText.split('\n')),
            route,
          ).not.toContain(other);
        }
        await assertIcon(
          `${baseUrl}/static/favicon1.ico`,
          'image/x-icon',
          'src/assets/favicon1.ico',
        );
        expect(fs.readFileSync(path.join(appDir, 'dist/favicon1.ico'))).toEqual(
          fs.readFileSync(path.join(appDir, 'src/assets/favicon1.ico')),
        );
      } finally {
        await browser.close();
      }
    });

    test('serves root public files by their literal names', async () => {
      const nameWithParenthesis = 'test(bug.txt';
      for (const file of ['MP_verify_abcdef.txt', nameWithParenthesis]) {
        const res = await fetch(`${baseUrl}/${file}`, {
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.status, file).toBe(200);
        expect(res.headers.get('content-type'), file).toMatch(/^text\/plain\b/);
        expect(Buffer.from(await res.arrayBuffer()), file).toEqual(
          readPublicFile(file),
        );
      }

      const similar = await fetch(`${baseUrl}/testbug.txt`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(Buffer.from(await similar.arrayBuffer())).not.toEqual(
        readPublicFile(nameWithParenthesis),
      );
    });

    test('applies the default static cache policy to production assets only', async () => {
      const scripts = new Set<string>();
      for (const route of ['/', '/activity']) {
        const page = await fetch(baseUrl + route);
        expect(page.status, route).toBe(200);
        expect(page.headers.get('content-type'), route).toMatch(
          /^text\/html\b/,
        );
        expect(page.headers.get('cache-control'), route).toBeNull();
        expect(page.headers.get('etag'), route).toBeNull();

        const html = await page.text();
        const asset = [
          ...html.matchAll(/<script\b[^>]*\ssrc=["']([^"']+)["']/gi),
        ]
          .map(([, src]) => new URL(src, page.url))
          .find(
            url =>
              url.origin === baseUrl &&
              /\.[0-9a-f]{8,}\.js$/.test(url.pathname),
          );
        expect(asset, route).toBeDefined();
        scripts.add(asset!.pathname);
      }

      for (const url of scripts) {
        const asset = await fetch(baseUrl + url);
        expect(asset.status, url).toBe(200);
        expect(asset.headers.get('cache-control'), url).toBe(
          HASHED_CACHE_CONTROL,
        );
        expect(Buffer.from(await asset.arrayBuffer()), url).toEqual(
          fs.readFileSync(path.join(appDir, 'dist', url)),
        );
      }

      for (const [url, file] of [
        ['/static/image/icon.png', 'config/icon.png'],
        ['/favicon.ico', 'config/favicon.ico'],
        ['/MP_verify_abcdef.txt', 'config/public/MP_verify_abcdef.txt'],
        ['/notes.0123456789ab.txt', 'config/public/notes.0123456789ab.txt'],
        [
          '/static/locales/fr.0123456789ab.json',
          'static/locales/fr.0123456789ab.json',
        ],
      ]) {
        const res = await fetch(baseUrl + url);
        expect(res.status, url).toBe(200);
        expect(res.headers.get('cache-control'), url).toBe('no-cache');
        expect(Buffer.from(await res.arrayBuffer()), url).toEqual(
          fs.readFileSync(path.join(appDir, file)),
        );
      }
    });

    test('keeps the middleware cache policy only on its selected static file', async () => {
      if (typeof config === 'function') {
        throw new Error(
          'Expected the server fixture to export a config object',
        );
      }
      const staticCacheControl = config.server?.staticCacheControl;
      const fallbackPolicy =
        typeof staticCacheControl === 'object'
          ? (staticCacheControl.unhashed ?? 'no-cache')
          : 'no-cache';
      for (const [file, policy] of [
        ['no-store.txt', 'private, no-store'],
        ['notes.0123456789ab.txt', fallbackPolicy],
      ]) {
        const res = await fetch(`${baseUrl}/${file}`, {
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.status, file).toBe(200);
        expect(await res.text(), file).toBe(
          fs.readFileSync(path.join(appDir, 'config/public', file), 'utf8'),
        );
        expect(res.headers.get('cache-control'), file).toBe(policy);
        expect(res.headers.get('etag'), file).toMatch(/^W\/"[^"]+"$/);
      }
    });

    test('serves custom aliases and distinct captured parameters', async () => {
      const customPage = '<div>Hello Modern.js</div>';
      const routes: [string, string?][] = [
        ['/a'],
        ['/b'],
        ['/main/first-report', 'first-report'],
        ['/main/second-report', 'second-report'],
      ];
      for (const [route, id] of routes) {
        const res = await fetch(baseUrl + route, {
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.status, route).toBe(200);
        expect(res.headers.get('content-type'), route).toMatch(/^text\/html\b/);
        const html = await res.text();
        expect(html, route).toContain(customPage);
        if (id) {
          const jsonData = Array.from(
            html.matchAll(
              /<script\b[^>]*\stype=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi,
            ),
            ([, data]) => JSON.parse(data),
          );
          expect(jsonData, route).toContainEqual(
            expect.objectContaining({
              context: expect.objectContaining({
                request: expect.objectContaining({ params: { id } }),
              }),
            }),
          );
        }
      }

      const lookalike = await fetch(`${baseUrl}/mainland/first-report`, {
        signal: AbortSignal.timeout(15_000),
      });
      expect(await lookalike.text()).not.toContain(customPage);
    });

    test('keeps markup-shaped route parameters inside embedded data', async () => {
      const ordinary = 'report';
      const boundary = '</script><route-label>';
      const parameter = `${ordinary}${boundary}`;
      const browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        await page.setJavaScriptEnabled(false);
        const inspect = async (route: string) => {
          const response = await page.goto(baseUrl + route, {
            waitUntil: 'domcontentloaded',
          });
          expect(response?.status(), route).toBe(200);
          // Check the browser's actual document before parsing the payload. A
          // premature script end would expose this inert element to the DOM.
          expect(await page.$('route-label'), route).toBeNull();
          const inspected = await page.evaluate(
            html => {
              const doc = new DOMParser().parseFromString(html, 'text/html');
              const scripts = [...doc.scripts];
              const parameters = scripts.flatMap(script => {
                const text = script.textContent?.trim();
                if (!text) return [];
                const payload =
                  script.type === 'application/json'
                    ? text
                    : text.match(/^[\w.$]+\s*=\s*(\{[\s\S]*\})\s*;?$/)?.[1];
                if (!payload) return [];
                const data = JSON.parse(payload);
                const parameter = data?.context?.request?.params?.id;
                return typeof parameter === 'string' ? [parameter] : [];
              });
              return {
                parameters,
                scriptCount: scripts.length,
                scriptText: scripts
                  .map(script => script.textContent)
                  .join('\n'),
              };
            },
            await response!.text(),
          );
          expect(await page.evaluate(() => document.body.innerText)).toContain(
            'Hello Modern.js',
          );
          return inspected;
        };
        const singleSegment = await inspect(
          `/main/${encodeURIComponent(parameter)}`,
        );
        expect(singleSegment.parameters).toEqual([
          parameter.replace('/', '%2F'),
        ]);
        expect(singleSegment.scriptText).not.toContain('<route-label>');

        const captured = (id: string) =>
          `/captured/${id.split('/').map(encodeURIComponent).join('/')}/document`;
        const normal = await inspect(captured(ordinary));
        expect(normal.parameters).toEqual([ordinary]);
        const tagged = await inspect(captured(parameter));
        expect(tagged.parameters).toEqual([parameter]);
        expect(tagged.scriptText).not.toContain('<route-label>');
        expect(tagged.scriptCount).toBe(normal.scriptCount);
      } finally {
        await browser.close();
      }
    });
  }
});
