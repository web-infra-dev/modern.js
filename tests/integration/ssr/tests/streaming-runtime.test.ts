import type { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer';
import type { Browser } from 'puppeteer';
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

const parseScripts = (source: string) =>
  [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(match => ({
    html: match[0],
    index: match.index!,
    src: /\ssrc="([^"]+)"/.exec(match[1])?.[1],
  }));

describe.each([
  ['development', true, false],
  ['production', true, false],
  ['development', false, false],
  ['production', false, false],
  // A custom Document renders the script tags itself.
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
      // Build/dev must not share generated files with the other streaming tests.
      fixture = await createIsolatedTestApp(fixtureDir);
      if (customDocument) {
        await writeFile(
          path.join(fixture.appDir, 'src/Document.tsx'),
          `import { Body, Head, Html, Root } from '@modern-js/runtime/document';
export default () => (
  <Html>
    <Head />
    <Body>
      <Root />
    </Body>
  </Html>
);`,
        );
      }
      await writeFile(
        path.join(fixture.appDir, 'modern.config.ts'),
        await readFile(
          path.join(fixture.appDir, 'modern.runtime.config.ts'),
          'utf-8',
        ),
      );
      const runtimeEnv = {
        TEST_SEPARATE_RUNTIME: String(separateRuntime),
      };
      const port = await getPort();
      origin = `http://127.0.0.1:${port}`;
      if (mode === 'production') {
        const result = await modernBuild(fixture.appDir, [], {
          env: runtimeEnv,
        });
        expect(result.code, result.stderr || result.stdout).toBe(0);
        app = await modernServe(fixture.appDir, port, {
          env: {
            PORT: port,
            NODE_ENV: 'production',
            ...runtimeEnv,
          },
        });
      } else {
        app = await launchApp(fixture.appDir, port, {}, runtimeEnv);
      }
      const response = await fetch(`${origin}/hydration`, {
        headers: { 'user-agent': 'Mozilla/5.0' },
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

    test('places the app-starting script after the initial route and SSR data while other head scripts stay async', () => {
      const scripts = parseScripts(html);
      const headEnd = html.indexOf('</head>');
      const bodyStart = html.indexOf('<body>');
      const bodyEnd = html.indexOf('</body>');
      const headScripts = scripts.filter(script => script.index < headEnd);
      const bodyScripts = scripts.filter(
        script => script.index > bodyStart && script.index < bodyEnd,
      );
      expect(bodyScripts.length).toBeGreaterThan(0);

      // Data scripts carry route data or the serialized SSR context; the
      // startup script is executable code and must not be one of them.
      const isDataScript = (script: (typeof bodyScripts)[number]) =>
        script.html.includes('Hydrated layout') ||
        script.html.includes('window._SSR_DATA =') ||
        script.html.includes('data-fn-name=');
      const bodyExternal = bodyScripts.filter(script => script.src);
      let runtime: (typeof bodyScripts)[number];
      if (!separateRuntime) {
        expect(bodyExternal).toHaveLength(1);
        runtime = bodyExternal[0];
        expect(runtime).toBe(bodyScripts[bodyScripts.length - 1]);
        expect(runtime.src).toMatch(/\/index(?:\.[^/]+)?\.js$/);
      } else if (mode === 'production') {
        // A separate production runtime is delivered inline with the response.
        runtime = bodyScripts[bodyScripts.length - 1];
        expect(runtime.src).toBeUndefined();
      } else {
        expect(bodyExternal).toHaveLength(1);
        runtime = bodyExternal[0];
        expect(runtime).toBe(bodyScripts[bodyScripts.length - 1]);
        expect(runtime.src).not.toMatch(/\/index(?:\.[^/]+)?\.js$/);
        expect(
          headScripts.some(
            script => script.src && /\/index(?:\.[^/]+)?\.js$/.test(script.src),
          ),
        ).toBe(true);
      }
      const dataScripts = bodyScripts.filter(script => script !== runtime);
      expect(dataScripts.length).toBeGreaterThan(0);
      expect(dataScripts.filter(script => script.src)).toEqual([]);
      expect(isDataScript(runtime)).toBe(false);
      expect(dataScripts.every(isDataScript)).toBe(true);
      expect(
        dataScripts.some(script => script.html.includes('Hydrated layout')),
      ).toBe(true);

      // The initial route markup is already in the response before the script
      // that starts the application.
      const markupBeforeRuntime = html
        .slice(0, runtime.index)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
      expect(markupBeforeRuntime).toContain('Hydrated layout');
      expect(runtime.index).toBeGreaterThan(bodyStart);
      expect(runtime.index + runtime.html.length).toBeLessThanOrEqual(bodyEnd);
      expect(headScripts).not.toContain(runtime);

      const initialScripts = headScripts.filter(script => script.src);
      expect(initialScripts.length).toBeGreaterThan(0);
      for (const script of initialScripts) {
        expect(script.index).toBeLessThan(headEnd);
        expect(script.html).toMatch(/<script\b[^>]*\basync\b/);
      }

      if (!separateRuntime) {
        // With one merged entry, the entry itself is the script after the
        // data, stays async, and is the only script preloaded for it.
        expect(runtime.src).toBeDefined();
        expect(runtime.html).toMatch(/<script\b[^>]*\basync\b/);
        const preloads = [...html.matchAll(/<link\b[^>]*>/g)].filter(
          match =>
            /\brel="preload"/.test(match[0]) &&
            /\bas="script"/.test(match[0]) &&
            match[0].includes(`href="${runtime.src}"`),
        );
        expect(preloads).toHaveLength(1);
        expect(preloads[0].index!).toBeLessThan(headEnd);
        expect(headScripts.some(script => script.src === runtime.src)).toBe(
          false,
        );
        expect(bodyScripts.filter(script => script.src)).toHaveLength(1);
      } else if (mode === 'production') {
        // A separate production runtime is delivered inline with the response.
        expect(runtime.src).toBeUndefined();
      } else {
        // Development keeps the separate runtime as an external body script.
        expect(runtime.src).toBeDefined();
        expect(headScripts.some(script => script.src === runtime.src)).toBe(
          false,
        );
      }
    });

    if (mode === 'production') {
      test('waits for split initial data before hydrating with cached entry scripts and then navigates in the same document', async () => {
        const scripts = parseScripts(html);
        const headEnd = html.indexOf('</head>');
        const bodyStart = html.indexOf('<body>');
        const bodyEnd = html.indexOf('</body>');
        const entryScript = scripts.find(
          script =>
            script.src &&
            /\/index(?:\.[^/]+)?\.js$/.test(
              new URL(script.src, origin).pathname,
            ),
        );
        expect(entryScript).toBeDefined();
        const entrySrc = new URL(entryScript!.src!, origin).pathname;
        const initialScriptSrcs = scripts
          .filter(script => script.index < headEnd && script.src)
          .map(script => script.src!);
        expect(initialScriptSrcs.length).toBeGreaterThan(0);
        if (separateRuntime) {
          expect(initialScriptSrcs).toContain(entryScript!.src);
        } else {
          expect(initialScriptSrcs).not.toContain(entryScript!.src);
        }

        const runtime = scripts
          .filter(script => script.index > bodyStart && script.index < bodyEnd)
          .at(-1)!;
        const dataScript = scripts.find(
          script =>
            script.index < runtime.index &&
            script.html.includes('Hydrated layout'),
        );
        expect(dataScript).toBeDefined();
        const titleOffset = dataScript!.html.indexOf('Hydrated layout');
        const splitOffset = dataScript!.index + titleOffset + 4;
        expect(splitOffset).toBeGreaterThan(
          dataScript!.index + dataScript!.html.indexOf('>'),
        );
        expect(splitOffset).toBeLessThan(
          dataScript!.index + dataScript!.html.length,
        );

        let pendingResponse: ServerResponse | undefined;
        let notifySplit: () => void = () => {};
        const splitStarted = new Promise<void>(resolve => {
          notifySplit = resolve;
        });
        const proxy = http.createServer(async (request, response) => {
          try {
            if (request.url === '/hydration?split') {
              response.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
              });
              response.flushHeaders();
              response.write(html.slice(0, splitOffset));
              pendingResponse = response;
              notifySplit();
              return;
            }
            const upstream = await fetch(new URL(request.url!, origin));
            response.writeHead(upstream.status, {
              'content-type':
                upstream.headers.get('content-type') ||
                'application/octet-stream',
              // Warm and reuse the actual production assets in the browser cache.
              'cache-control': request.url!.startsWith('/static/')
                ? 'public, max-age=3600'
                : 'no-store',
            });
            response.end(Buffer.from(await upstream.arrayBuffer()));
          } catch (error) {
            response.destroy(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        });
        await new Promise<void>((resolve, reject) => {
          proxy.once('error', reject);
          proxy.listen(0, '127.0.0.1', () => {
            proxy.off('error', reject);
            resolve();
          });
        });
        const proxyAddress = proxy.address();
        if (!proxyAddress || typeof proxyAddress === 'string') {
          throw new Error('Expected the proxy to listen on a TCP port');
        }
        const proxyPort = proxyAddress.port;
        let navigation: Promise<unknown> | undefined;
        let browser: Browser | undefined;
        try {
          browser = await puppeteer.launch({
            ...launchOptions,
            headless: true,
          });
          const page = await browser.newPage();
          const proxyOrigin = `http://127.0.0.1:${proxyPort}`;
          await page.goto(`${proxyOrigin}/hydration`, {
            waitUntil: 'networkidle0',
          });
          const errors: string[] = [];
          const unexpectedDataRequests: string[] = [];
          page.on('pageerror', error => errors.push(error.message));
          page.on('request', request => {
            const url = new URL(request.url());
            if (
              url.pathname === '/hydration' &&
              request.url() !== `${proxyOrigin}/hydration?split`
            ) {
              unexpectedDataRequests.push(request.url());
            }
          });
          const entryResponse = page.waitForResponse(
            response => new URL(response.url()).pathname === entrySrc,
          );
          await page.evaluateOnNewDocument(
            sources => {
              const state = window as Window & {
                __loadedInitialScripts?: string[];
              };
              state.__loadedInitialScripts = [];
              document.addEventListener(
                'load',
                event => {
                  const script = event.target;
                  if (
                    script instanceof HTMLScriptElement &&
                    sources.includes(new URL(script.src).pathname)
                  ) {
                    state.__loadedInitialScripts!.push(
                      new URL(script.src).pathname,
                    );
                  }
                },
                true,
              );
            },
            [...new Set([...initialScriptSrcs, entrySrc])],
          );
          navigation = page.goto(`${proxyOrigin}/hydration?split`, {
            waitUntil: 'networkidle0',
          });
          await Promise.race([splitStarted, navigation]);
          expect(pendingResponse).toBeDefined();
          await page.waitForFunction(
            sources =>
              sources.every(src =>
                (
                  window as Window & { __loadedInitialScripts?: string[] }
                ).__loadedInitialScripts?.includes(src),
              ),
            {},
            initialScriptSrcs,
          );
          const entryResponseResult = await entryResponse;
          expect(entryResponseResult.fromCache()).toBe(true);
          if (!separateRuntime) {
            expect(
              await page.evaluate(
                src =>
                  (
                    window as Window & { __loadedInitialScripts?: string[] }
                  ).__loadedInitialScripts?.includes(src),
                entrySrc,
              ),
            ).toBe(false);
          }
          expect(unexpectedDataRequests).toEqual([]);
          pendingResponse!.end(html.slice(splitOffset));
          await navigation;
          await page.waitForFunction(() =>
            document.body.textContent?.includes('Hydrated layout'),
          );
          expect(unexpectedDataRequests).toEqual([]);
          // SSR markup alone does not prove hydration. A same-document route
          // change confirms the entry actually started and attached handlers.
          await page.evaluate(() => {
            document.body.dataset.runtimeNavigation = 'same-document';
          });
          await page.click('#about-btn');
          await page.waitForFunction(
            () =>
              location.pathname === '/about' &&
              document.body.textContent?.includes('About content'),
          );
          expect(
            await page.evaluate(() => document.body.dataset.runtimeNavigation),
          ).toBe('same-document');
          expect(errors).toEqual([]);
        } finally {
          if (pendingResponse && !pendingResponse.writableEnded) {
            pendingResponse.end(html.slice(splitOffset));
          }
          try {
            await navigation?.catch(() => {});
          } finally {
            try {
              await browser?.close();
            } finally {
              await new Promise<void>((resolve, reject) => {
                proxy.close(error => (error ? reject(error) : resolve()));
                proxy.closeAllConnections();
              });
            }
          }
        }
      });
    }
  },
);
