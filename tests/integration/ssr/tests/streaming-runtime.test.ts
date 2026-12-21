import type { ChildProcess } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures/streaming');
const layoutTitle = 'Hydrated layout';
const bootData = 'Catalog boot data from server';
const runtimeMarker = 'data-catalog-runtime-marker';
const entryScript = /\/index(?:\.[^/]+)?\.js$/;
const separateScript = /\/builder-runtime(?:\.[^/]+)?\.js$/;

const scriptTags = (html: string) =>
  [...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)].map(match => ({
    tag: match[0],
    attrs: match[0].slice(0, match[0].indexOf('>')),
    offset: match.index,
    src: match[0].match(/\ssrc="([^"]+)"/)?.[1],
  }));

function documentPlan(html: string, separateRuntime: boolean) {
  const headEnd = html.indexOf('</head>');
  const end = html.indexOf('</body>');
  const scripts = scriptTags(html);
  const data = scripts.find(
    ({ tag, src }) => !src && tag.includes(layoutTitle),
  );
  const context = scripts.find(
    ({ tag, src }) => !src && tag.includes(bootData),
  );
  const entries = scripts.filter(({ src }) => src && entryScript.test(src));
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  expect(data).toBeDefined();
  expect(context).toBeDefined();
  expect(data!.offset).toBeGreaterThan(headEnd);
  expect(context!.offset).toBeGreaterThan(headEnd);
  expect(headEnd).toBeGreaterThan(0);
  const runtimes = separateRuntime
    ? scripts.filter(({ src, tag }) =>
        src ? separateScript.test(src) : tag.includes(runtimeMarker),
      )
    : entries;
  expect(runtimes).toHaveLength(1);
  const [runtime] = runtimes;
  expect(runtime.offset).toBeGreaterThanOrEqual(
    Math.max(
      data!.offset + data!.tag.length,
      context!.offset + context!.tag.length,
    ),
  );
  expect(runtime.offset + runtime.tag.length).toBeLessThanOrEqual(end);
  if (runtime.src) expect(runtime.attrs).toMatch(/\sasync(?:[\s=>]|$)/);
  const headScripts = scripts.filter(
    script => script.src && script !== runtime,
  );
  expect(headScripts.length).toBeGreaterThan(0);
  for (const script of headScripts) {
    expect(script.offset, script.src).toBeLessThan(headEnd);
    expect(script.attrs).toMatch(/\sasync(?:[\s=>]|$)/);
  }
  if (!separateRuntime) {
    const headLinks = html.slice(0, headEnd).match(/<link\b[^>]*>/gi) ?? [];
    expect(
      headLinks.filter(
        link =>
          /\brel="preload"/.test(link) &&
          /\bas="script"/.test(link) &&
          link.includes(`href="${entry!.src}"`),
      ),
    ).toHaveLength(1);
  }
  return {
    entry: entry.src!,
    runtimeSource: runtime.src,
    head: headScripts.map(script => script.src!),
    split: data!.offset + data!.tag.indexOf(layoutTitle),
  };
}

describe.each([
  ['development', true, false],
  ['production', true, false],
  ['development', false, false],
  ['production', false, false],
  ['production', true, true],
  ['production', false, true],
] as const)(
  'Streaming SSR runtime (%s, separate runtime: %s, custom Document: %s)',
  (mode, separateRuntime, customDocument) => {
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let app: ChildProcess | undefined;
    let origin: string;
    let html: string;

    beforeAll(async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      await writeFile(
        path.join(fixture.appDir, 'src/modern.runtime.ts'),
        `
import { defineRuntimeConfig } from '@modern-js/runtime';
export default defineRuntimeConfig({
  plugins: [{
    name: 'catalog-boot-data',
    setup(api) {
      api.onBeforeRender(context => {
        if (!context.isBrowser) context.initialData = { catalog: ${JSON.stringify(bootData)} };
        return {};
      });
    },
  }],
});`,
      );
      if (customDocument) {
        await writeFile(
          path.join(fixture.appDir, 'src/Document.tsx'),
          `import { Body, Head, Html, Root } from '@modern-js/runtime/document';
export default () => (
  <Html>
    <Head />
    <Body>
      <Root />
      <footer>Catalog document footer</footer>
    </Body>
  </Html>
);`,
        );
      }
      const port = await getPort();
      const env = {
        TEST_STREAM_RUNTIME: separateRuntime ? 'separate' : 'combined',
      };
      origin = `http://127.0.0.1:${port}`;
      if (mode === 'production') {
        const result = await modernBuild(fixture.appDir, [], { env });
        expect(result.code, result.stderr || result.stdout).toBe(0);
        app = await modernServe(fixture.appDir, port);
      } else {
        app = await launchApp(fixture.appDir, port, {}, env);
      }
      const response = await fetch(`${origin}/hydration`, {
        headers: { 'user-agent': 'Mozilla/5.0 Chrome/148.0.0.0' },
      });
      expect(response.status).toBe(200);
      html = await response.text();
    });

    afterAll(async () => {
      try {
        if (app) await killApp(app);
      } finally {
        await fixture?.cleanup();
      }
    });

    test('streams application scripts in the correct order', async () => {
      const plan = documentPlan(html, separateRuntime);
      expect(plan.split).toBeGreaterThan(html.indexOf('<body'));
      if (plan.runtimeSource) {
        const asset = await fetch(new URL(plan.runtimeSource, origin));
        expect(asset.status).toBe(200);
        expect(await asset.text()).toContain(runtimeMarker);
      }
      if (customDocument)
        expect(html).toContain('<footer>Catalog document footer</footer>');
    });

    if (mode === 'production') {
      test('uses delivered layout data after warm scripts wait for the document', async () => {
        const { entry, head, split } = documentPlan(html, separateRuntime);
        let pendingResponse: ServerResponse | undefined;
        let notifySplit!: () => void;
        const splitStarted = new Promise<void>(resolve => {
          notifySplit = resolve;
        });
        const proxy = createServer(async (request, response) => {
          try {
            const upstream = new URL(request.url ?? '/', origin);
            if (upstream.origin !== origin) {
              response.writeHead(404).end();
              return;
            }
            if (
              upstream.pathname === '/hydration' &&
              upstream.search === '?split'
            ) {
              response.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
              });
              response.flushHeaders();
              response.write(html.slice(0, split));
              pendingResponse = response;
              notifySplit();
              return;
            }
            const delivered = await fetch(upstream);
            response.writeHead(delivered.status, {
              'content-type':
                delivered.headers.get('content-type') ??
                'application/octet-stream',
              'cache-control': upstream.pathname.startsWith('/static/')
                ? 'public, max-age=3600'
                : 'no-store',
            });
            response.end(Buffer.from(await delivered.arrayBuffer()));
          } catch (error) {
            response.destroy(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        });
        await new Promise<void>((resolve, reject) => {
          proxy.once('error', reject);
          proxy.listen(0, '127.0.0.1', resolve);
        });
        const address = proxy.address();
        if (!address || typeof address === 'string')
          throw new Error('No document proxy port');
        let navigation: Promise<unknown> | undefined;
        let browser: Browser | undefined;
        try {
          browser = await puppeteer.launch(launchOptions);
          const page = await browser.newPage();
          const proxyOrigin = `http://127.0.0.1:${address.port}`;
          await page.goto(`${proxyOrigin}/hydration`);
          await page.waitForSelector('#hydration-page button:not(:disabled)', {
            visible: true,
          });

          const loaderRequests: string[] = [];
          const errors: string[] = [];
          page.on('pageerror', error => errors.push(error.message));
          page.on('request', request => {
            if (
              !request.isNavigationRequest() &&
              new URL(request.url()).pathname === '/hydration'
            ) {
              loaderRequests.push(request.url());
            }
          });
          const warmedEntry = page.waitForResponse(
            response => new URL(response.url()).pathname === entry,
          );
          void warmedEntry.catch(() => {});
          await page.evaluateOnNewDocument(() => {
            const loaded: string[] = [];
            Object.defineProperty(document, 'loadedCatalogScripts', {
              value: loaded,
            });
            document.addEventListener(
              'load',
              event => {
                if (
                  event.target instanceof HTMLScriptElement &&
                  event.target.src
                ) {
                  loaded.push(new URL(event.target.src).pathname);
                }
              },
              true,
            );
          });
          navigation = page.goto(`${proxyOrigin}/hydration?split`);
          void navigation.catch(() => {});
          await Promise.race([splitStarted, navigation]);
          expect(pendingResponse).toBeDefined();
          await page.waitForFunction(
            sources => {
              const observed = (
                document as Document & { loadedCatalogScripts: string[] }
              ).loadedCatalogScripts;
              return sources.every(source => observed.includes(source));
            },
            {},
            head,
          );
          expect((await warmedEntry).fromCache()).toBe(true);
          const initialButton = await page.waitForSelector(
            '#hydration-page button',
            { visible: true },
          );
          expect(
            await initialButton?.evaluate(
              button => (button as HTMLButtonElement).disabled,
            ),
          ).toBe(true);
          expect(
            await page.evaluate(
              marker => document.documentElement.hasAttribute(marker),
              runtimeMarker,
            ),
          ).toBe(false);
          expect(loaderRequests).toEqual([]);
          expect(errors).toEqual([]);

          pendingResponse!.end(html.slice(split));
          await navigation;
          expect(
            await page.evaluate(
              marker => document.documentElement.getAttribute(marker),
              runtimeMarker,
            ),
          ).toBe('started');
          expect(
            await page.$eval('#stream-nested-title', el => el.textContent),
          ).toBe(layoutTitle);
          await page.locator('aria/Show hydration details').click();
          await page.waitForFunction(
            () =>
              document.querySelector('#hydration-page output')?.textContent ===
              'Details are ready',
          );
          expect(loaderRequests).toEqual([]);
          await page.evaluate(() => {
            document.body.dataset.visit = 'original';
          });
          await page.locator('#about-btn').click();
          await page.waitForSelector('.about', { visible: true });
          expect(await page.$eval('.about', el => el.textContent)).toContain(
            'About content',
          );
          expect(new URL(page.url()).pathname).toBe('/about');
          expect(await page.evaluate(() => document.body.dataset.visit)).toBe(
            'original',
          );
          expect(errors).toEqual([]);
        } finally {
          if (pendingResponse && !pendingResponse.writableEnded)
            pendingResponse.end(html.slice(split));
          try {
            await browser?.close();
            await navigation?.catch(() => {});
          } finally {
            await new Promise<void>((resolve, reject) => {
              proxy.close(error => (error ? reject(error) : resolve()));
              proxy.closeAllConnections();
            });
          }
        }
      });
    }
  },
);
