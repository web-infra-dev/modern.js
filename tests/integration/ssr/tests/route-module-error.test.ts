import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures/base');
const errorFixtureDir = path.resolve(
  __dirname,
  '../route-module-error-support',
);
const modernBin = path.resolve(
  __dirname,
  '../../../node_modules/@modern-js/app-tools/bin/modern.js',
);
const originalError = 'RouteModuleLoadError: SSR_ROUTE_MODULE_INIT_FAILED';

describe.each(['string', 'stream', 'csr'] as const)(
  'route module errors in %s',
  mode => {
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    let port: number;
    let serverOutput = '';
    const isCSR = mode === 'csr';

    beforeAll(async () => {
      const isolated = await createIsolatedTestApp(fixtureDir);
      cleanup = isolated.cleanup;
      const { appDir } = isolated;
      for (const route of ['module-error', 'chunk-error']) {
        await fs.copy(
          path.join(errorFixtureDir, route),
          path.join(appDir, 'src/routes', route),
        );
      }
      await fs.copyFile(
        path.join(appDir, 'modern.route-module-error.config.ts'),
        path.join(appDir, 'modern.config.ts'),
      );
      const env = { TEST_ROUTE_RENDER_MODE: mode };
      const build = await modernBuild(appDir, [], { env });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
      port = await getPort();
      app = spawn(process.execPath, [modernBin, 'serve'], {
        cwd: appDir,
        env: {
          ...process.env,
          ...env,
          PORT: String(port),
          NODE_ENV: 'production',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise<void>((resolve, reject) => {
        app!.stdout!.on('data', chunk => {
          serverOutput += chunk.toString();
          if (/> Local:/i.test(serverOutput)) resolve();
        });
        app!.stderr!.on('data', chunk => {
          serverOutput += chunk.toString();
        });
        app!.once('error', reject);
        app!.once('close', (code, signal) => {
          reject(
            new Error(
              `Serve exited before readiness (${signal ?? code})\n${serverOutput}`,
            ),
          );
        });
      });
      expect(app.exitCode).toBeNull();
      browser = await puppeteer.launch(launchOptions);
    });

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        try {
          if (app && app.exitCode === null && app.signalCode === null) {
            await killApp(app, true);
          }
        } finally {
          await cleanup?.();
        }
      }
    });

    if (!isCSR) {
      test('preserves each SSR route module error and delivers a usable client fallback', async () => {
        const origin = `http://localhost:${port}`;
        const reader = await browser!.newPage();
        try {
          expect(serverOutput).not.toContain(originalError);
          await reader.setJavaScriptEnabled(false);
          const healthy = async () => {
            const response = await reader.goto(`${origin}/user/1?no-cache=1`);
            expect(response?.status()).toBe(200);
            const data = await reader.waitForSelector('#data', {
              visible: true,
              timeout: 5000,
            });
            expect(await data?.evaluate(el => el.textContent)).toBe('user1-18');
          };
          await healthy();
          expect(serverOutput).not.toContain(originalError);

          await reader.setJavaScriptEnabled(true);
          for (let attempt = 0; attempt < 2; attempt++) {
            const start = serverOutput.length;
            const response = await reader.goto(
              `${origin}/module-error?no-cache=1`,
            );
            expect(response?.status()).toBe(200);
            const initialMarkup = await reader.evaluate(
              html =>
                Boolean(
                  new DOMParser()
                    .parseFromString(html, 'text/html')
                    .querySelector('#module-error-client'),
                ),
              await response!.text(),
            );
            expect(initialMarkup).toBe(false);
            await expect
              .poll(() => serverOutput.slice(start), { timeout: 5000 })
              .toMatch(/SSR Error/);
            await expect
              .poll(() => serverOutput.slice(start), { timeout: 5000 })
              .toContain(originalError);
            expect(serverOutput.slice(start)).not.toMatch(
              /Cannot convert undefined or null to object|Element type is invalid/,
            );
            const fallback = await reader.waitForSelector(
              '#module-error-client',
              { visible: true },
            );
            expect(await fallback?.evaluate(el => el.textContent)).toBe(
              'Route module rendered on the client',
            );
          }

          await reader.setJavaScriptEnabled(false);
          await healthy();
        } finally {
          await reader.close();
        }
      });
    } else {
      test('renders the healthy and server-only error routes in CSR', async () => {
        const page = await browser!.newPage();
        try {
          expect(
            (await page.goto(`http://localhost:${port}/user/1`))?.status(),
          ).toBe(200);
          await page.waitForFunction(
            () => document.querySelector('#data')?.textContent === 'user1-18',
          );
          expect(
            (
              await page.goto(`http://localhost:${port}/module-error`)
            )?.status(),
          ).toBe(200);
          const content = await page.waitForSelector('#module-error-client', {
            visible: true,
          });
          expect(await content?.evaluate(el => el.textContent)).toBe(
            'Route module rendered on the client',
          );
        } finally {
          await page.close();
        }
      });
    }

    if (isCSR) {
      test.each(['initial request', 'client navigation'])(
        'reports a failed route script and reloads normally after %s',
        async navigation => {
          const appOrigin = `http://localhost:${port}`;
          const page = await browser!.newPage();
          const isRouteScript = (pathname: string) =>
            /\/chunk-error\/page(?:\.[^/]+)?\.js$/.test(pathname);
          let blockChunk = true;
          const failedScripts: string[] = [];
          const proxy = createServer(async (request, response) => {
            try {
              const upstream = new URL(request.url ?? '/', appOrigin);
              if (upstream.origin !== appOrigin)
                return void response.writeHead(404).end();
              if (blockChunk && isRouteScript(upstream.pathname)) {
                response
                  .writeHead(503, { 'content-type': 'text/plain' })
                  .end('Route asset temporarily unavailable');
                return;
              }
              const resource = await fetch(upstream);
              response.writeHead(resource.status, {
                'content-type':
                  resource.headers.get('content-type') ??
                  'application/octet-stream',
                'cache-control': 'no-store',
              });
              response.end(Buffer.from(await resource.arrayBuffer()));
            } catch (error) {
              response.destroy(
                error instanceof Error ? error : new Error(String(error)),
              );
            }
          });
          try {
            await new Promise<void>((resolve, reject) => {
              proxy.once('error', reject);
              proxy.listen(0, '127.0.0.1', resolve);
            });
            const address = proxy.address();
            if (!address || typeof address === 'string')
              throw new Error('No route asset proxy port');
            const origin = `http://127.0.0.1:${address.port}`;
            await page.evaluateOnNewDocument(() => {
              const unhandled: string[] = [];
              Object.defineProperty(document, 'routeAssetUnhandled', {
                value: unhandled,
              });
              window.addEventListener('unhandledrejection', event =>
                unhandled.push(String(event.reason)),
              );
            });
            page.on('response', response => {
              const pathname = new URL(response.url()).pathname;
              if (response.status() === 503 && isRouteScript(pathname))
                failedScripts.push(pathname);
            });
            if (navigation === 'client navigation') {
              expect(
                (await page.goto(`${origin}/module-error`))?.status(),
              ).toBe(200);
              await page.waitForSelector('#chunk-error-link', {
                visible: true,
              });
              await page.evaluate(() => {
                document.body.dataset.visit = 'original';
              });
              await page.locator('#chunk-error-link').click();
            } else {
              expect((await page.goto(`${origin}/chunk-error`))?.status()).toBe(
                200,
              );
            }
            await page.waitForSelector('#route-error, #chunk-error-page', {
              visible: true,
            });
            expect(failedScripts.length).toBeGreaterThan(0);
            expect(page.url()).toBe(`${origin}/chunk-error`);
            expect(await page.$('#chunk-error-page')).toBeNull();
            const error = await page.$eval(
              '#route-error',
              element => element.textContent,
            );
            expect(error).toContain('ChunkLoadError');
            expect(error).toContain('Loading chunk');
            expect(error).not.toContain('TypeError');
            if (navigation === 'client navigation') {
              expect(
                await page.evaluate(() => document.body.dataset.visit),
              ).toBe('original');
            }
            expect(
              await page.evaluate(
                () =>
                  (document as Document & { routeAssetUnhandled: string[] })
                    .routeAssetUnhandled,
              ),
            ).toEqual([]);

            blockChunk = false;
            expect((await page.reload())?.status()).toBe(200);
            const recovered = await page.waitForSelector('#chunk-error-page', {
              visible: true,
            });
            expect(
              await recovered?.evaluate(element => element.textContent),
            ).toBe('Route chunk loaded');
            expect(await page.$('#route-error')).toBeNull();
            expect(page.url()).toBe(`${origin}/chunk-error`);
          } finally {
            try {
              await page.close();
            } finally {
              await new Promise<void>(resolve => {
                proxy.close(() => resolve());
                proxy.closeAllConnections();
              });
            }
          }
        },
      );
    }
  },
);
