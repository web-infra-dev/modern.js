import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import puppeteer, { type Browser, type JSHandle } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const source = path.resolve(__dirname, '../fixtures/base');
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
      const isolated = await createIsolatedTestApp(source);
      cleanup = isolated.cleanup;
      const { appDir } = isolated;
      for (const route of ['module-error', 'chunk-error']) {
        await fs.copy(
          path.join(appDir, 'route-module-error', route),
          path.join(appDir, 'src/routes', route),
        );
      }
      await fs.copyFile(
        path.join(appDir, 'modern.route-error.config.ts'),
        path.join(appDir, 'modern.config.ts'),
      );
      const build = await modernBuild(appDir, [], {
        env: { TEST_ROUTE_RENDER_MODE: mode },
      });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
      port = await getPort();
      app = await modernServe(appDir, port, {
        env: {
          PORT: String(port),
          NODE_ENV: 'production',
          TEST_ROUTE_RENDER_MODE: mode,
        },
        stdout: false,
        onStdout: (message: string) => {
          serverOutput += message;
        },
      });
      expect(app).toBeTruthy();
      // runContinuousTask forwards stdout, but module errors can use stderr.
      app!.stderr!.on('data', chunk => {
        serverOutput += chunk.toString();
      });
      browser = await puppeteer.launch(launchOptions as any);
    });

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        try {
          if (app) {
            await killApp(app);
          }
        } finally {
          await cleanup?.();
        }
      }
    });

    test('isolates server module initialization failures and keeps the healthy route usable', async () => {
      const origin = `http://localhost:${port}`;
      for (let attempt = 0; attempt < (isCSR ? 1 : 2); attempt++) {
        const start = serverOutput.length;
        const page = await browser!.newPage();
        try {
          const response = await page.goto(`${origin}/module-error?no-cache=1`);
          expect(response?.status()).toBe(200);
          const initiallyRendered = await page.evaluate(
            html =>
              new DOMParser()
                .parseFromString(html, 'text/html')
                .querySelector('#module-error-client') !== null,
            await response!.text(),
          );
          expect(initiallyRendered).toBe(false);
          await page.waitForSelector('#module-error-client', { visible: true });
          expect(
            await page.$eval('#module-error-client', el => el.textContent),
          ).toBe('Route module rendered on the client');
          if (!isCSR) {
            await expect
              .poll(() => serverOutput.slice(start), { timeout: 5000 })
              .toContain(originalError);
            expect(serverOutput.slice(start)).not.toMatch(
              /Cannot convert undefined or null to object|Element type is invalid/,
            );
          } else expect(serverOutput.slice(start)).not.toContain(originalError);
        } finally {
          await page.close();
        }
      }
      const healthy = await browser!.newPage();
      try {
        const response = await healthy.goto(`${origin}/user/1?no-cache=1`);
        expect(response?.status()).toBe(200);
        const initial = await healthy.evaluate(
          html =>
            new DOMParser()
              .parseFromString(html, 'text/html')
              .querySelector('#data')?.textContent ?? null,
          await response!.text(),
        );
        expect(initial).toBe(isCSR ? null : 'user1-18');
        await healthy.waitForSelector('#data', { visible: true });
        expect(await healthy.$eval('#data', el => el.textContent)).toBe(
          'user1-18',
        );
      } finally {
        await healthy.close();
      }
    });

    if (isCSR) {
      test.each(['initial request', 'client navigation'])(
        'passes ChunkLoadError to the route error boundary on %s and recovers after reload',
        async navigation => {
          const page = await browser!.newPage();
          let blockChunk = true;
          const blocked = new Set<string>();
          const restored = new Set<string>();
          page.on('response', response => {
            if (response.ok() && blocked.has(response.url()))
              restored.add(response.url());
          });
          try {
            await page.evaluateOnNewDocument(() => {
              const state = window as unknown as { unhandledErrors: string[] };
              state.unhandledErrors = [];
              window.addEventListener('unhandledrejection', event => {
                state.unhandledErrors.push(String(event.reason));
              });
            });
            await page.setRequestInterception(true);
            page.on('request', request => {
              if (
                blockChunk &&
                /\/chunk-error\/page(?:\.[^/]+)?\.js(?:\?|$)/.test(
                  request.url(),
                )
              ) {
                blocked.add(request.url());
                void request.abort();
              } else {
                void request.continue();
              }
            });
            let original: JSHandle<Document> | undefined;
            if (navigation === 'client navigation') {
              await page.goto(`http://localhost:${port}/module-error`);
              await page.waitForSelector('#chunk-error-link');
              original = await page.evaluateHandle(() => document);
              await page.click('#chunk-error-link');
            } else {
              await page.goto(`http://localhost:${port}/chunk-error`);
            }
            await page.waitForSelector('#route-error, #chunk-error-page', {
              visible: true,
            });
            expect(new URL(page.url()).pathname).toBe('/chunk-error');
            expect(blocked.size).toBeGreaterThan(0);
            if (original)
              expect(await original.evaluate(doc => doc === document)).toBe(
                true,
              );
            const error = await page.$eval(
              '#route-error',
              element => element.textContent,
            );
            expect(error).toContain('ChunkLoadError');
            expect(error).toContain('Loading chunk');
            expect(error).not.toContain('TypeError');
            expect(
              await page.evaluate(
                () =>
                  (window as unknown as { unhandledErrors: string[] })
                    .unhandledErrors,
              ),
            ).toEqual([]);

            blockChunk = false;
            await page.reload();
            await page.waitForSelector('#chunk-error-page', { visible: true });
            expect(restored).toEqual(blocked);
            expect(await page.$('#route-error')).toBeNull();
            expect(
              await page.$eval(
                '#chunk-error-page',
                element => element.textContent,
              ),
            ).toBe('Route chunk loaded');
          } finally {
            await page.close();
          }
        },
      );
    }
  },
);
