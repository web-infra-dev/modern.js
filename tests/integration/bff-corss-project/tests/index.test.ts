import fs from 'node:fs/promises';
import path from 'node:path';
import puppeteer, {
  type Browser,
  type LaunchOptions,
  type Page,
} from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const apiAppDir = path.resolve(__dirname, '../bff-api-app');
const integratedAppDir = path.resolve(__dirname, '../bff-client-app');
const independentAppDir = path.resolve(__dirname, '../bff-indep-client-app');
const producerPrefix = '/api-app';
const localPrefix = '/api';
const producerGreeting = 'Hello get bff-api-app';
const localGreeting = 'Hello Modern.js get client';
const originFor = (port: number) => `http://127.0.0.1:${port}`;

async function buildApp(appDir: string, env: Record<string, string> = {}) {
  const build = await modernBuild(appDir, [], { env });
  expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
}

async function expectText(page: Page, selector: string, expected: string) {
  await page.waitForFunction(
    (selector, expected) =>
      document.querySelector(selector)?.textContent === expected,
    {},
    selector,
    expected,
  );
  await page.waitForSelector(selector, { visible: true });
}

async function readGreeting(url: string) {
  const response = await fetch(url);
  expect(response.status, url).toBe(200);
  return (await response.json()).message;
}

for (const mode of ['dev', 'production'] as const) {
  for (const client of ['integrated', 'independent'] as const) {
    describe(`cross-project BFF: ${client} in ${mode}`, () => {
      const appDir =
        client === 'integrated' ? integratedAppDir : independentAppDir;
      const cleanups: Array<() => Promise<void>> = [];
      let consumer: Awaited<ReturnType<typeof launchApp>>;
      let producer: Awaited<ReturnType<typeof launchApp>>;
      let browser: Browser | undefined;
      let consumerOrigin: string;
      let producerOrigin: string;

      beforeAll(async () => {
        const apiPort = await getPort();
        const clientPort = await getPort();
        producerOrigin = originFor(apiPort);
        consumerOrigin = originFor(clientPort);
        // Both modes generate SDK files and rewrite the producer's manifest.
        // Run both apps from fresh copies and resolve the SDK from this pair.
        const producerFixture = await createIsolatedTestApp(apiAppDir, {
          exclude: ['dist-1'],
        });
        cleanups.push(producerFixture.cleanup);
        const consumerFixture = await createIsolatedTestApp(appDir);
        cleanups.push(consumerFixture.cleanup);
        const sdk = path.join(
          consumerFixture.appDir,
          'node_modules',
          'bff-api-app',
        );
        await fs.rm(sdk, { force: true });
        await fs.symlink(producerFixture.appDir, sdk, 'junction');

        if (mode === 'production') await buildApp(producerFixture.appDir);
        producer =
          mode === 'dev'
            ? await launchApp(producerFixture.appDir, apiPort)
            : await modernServe(producerFixture.appDir, apiPort);
        expect(await readGreeting(`${producerOrigin}${producerPrefix}`)).toBe(
          producerGreeting,
        );
        const env = { MODERN_BFF_API_ORIGIN: producerOrigin };
        if (mode === 'production') await buildApp(consumerFixture.appDir, env);
        consumer =
          mode === 'dev'
            ? await launchApp(consumerFixture.appDir, clientPort, {}, env)
            : await modernServe(consumerFixture.appDir, clientPort, {
                env: {
                  ...env,
                  PORT: String(clientPort),
                  NODE_ENV: 'production',
                },
              });
      });

      afterAll(async () => {
        try {
          await browser?.close();
        } finally {
          try {
            await Promise.all(
              [consumer, producer].filter(Boolean).map(app => killApp(app)),
            );
          } finally {
            await Promise.all(cleanups.map(cleanup => cleanup()));
          }
        }
      });

      async function withPage(run: (page: Page) => Promise<void>) {
        browser ??= await puppeteer.launch(launchOptions as LaunchOptions);
        const page = await browser.newPage();
        try {
          await run(page);
        } finally {
          await page.close();
        }
      }

      if (client === 'independent') {
        test('calls the configured producer without changing the local SDK address', async () => {
          await withPage(async page => {
            const [remote, local, document] = await Promise.all([
              page.waitForRequest(
                request => new URL(request.url()).pathname === producerPrefix,
              ),
              page.waitForResponse(
                response => new URL(response.url()).pathname === localPrefix,
              ),
              page.goto(`${consumerOrigin}/base`),
            ]);
            expect(document?.status()).toBe(200);
            expect(remote.url()).toBe(`${producerOrigin}${producerPrefix}`);
            expect(local.url()).toBe(`${consumerOrigin}${localPrefix}`);
            expect(local.status()).toBe(200);
            expect(await local.json()).toEqual({ message: localGreeting });
            await expectText(page, '.hello', `hello：${producerGreeting}`);
            await expectText(
              page,
              '.inner-hello',
              `inner-hello：${localGreeting}`,
            );
          });
        });

        if (mode === 'dev') {
          test('excludes BFF JSON from default dev compression', async () => {
            const headers = { 'accept-encoding': 'gzip' };
            const [html, api] = await Promise.all([
              fetch(`${consumerOrigin}/base`, { headers }),
              fetch(`${consumerOrigin}${localPrefix}?payload=large`, {
                headers,
              }),
            ]);
            expect(html.status).toBe(200);
            expect(html.headers.get('content-type')).toContain('text/html');
            expect(html.headers.get('content-encoding')).toBe('gzip');
            expect(api.status).toBe(200);
            expect(api.headers.get('content-type')).toContain(
              'application/json',
            );
            expect(await api.json()).toEqual({
              message: localGreeting,
              payload: 'bff payload '.repeat(700),
            });
            expect(api.headers.get('content-encoding')).toBeNull();
          });
        }
      } else {
        test('calls the mounted producer SDK from the consumer origin', async () => {
          await withPage(async page => {
            const [api, document] = await Promise.all([
              page.waitForResponse(
                response => new URL(response.url()).pathname === producerPrefix,
              ),
              page.goto(`${consumerOrigin}/base`),
            ]);
            expect(document?.status()).toBe(200);
            expect(api.url()).toBe(`${consumerOrigin}${producerPrefix}`);
            expect(api.status()).toBe(200);
            const { message } = await api.json();
            expect(message).toBe(producerGreeting);
            await expectText(page, '.hello', message);
          });
        });

        test('preserves the producer handler response headers at the consumer origin', async () => {
          const [mounted, direct, greeting] = await Promise.all([
            fetch(`${consumerOrigin}${producerPrefix}/context?id=mounted`),
            fetch(`${producerOrigin}${producerPrefix}/context`),
            fetch(`${consumerOrigin}${producerPrefix}`),
          ]);
          expect(mounted.status).toBe(200);
          expect(await mounted.json()).toEqual({
            message: 'Hello Modern.js',
            from: 'bff-api-app',
          });
          expect(mounted.headers.get('x-id')).toBe('mounted');
          expect(direct.status).toBe(200);
          expect(direct.headers.get('x-id')).toBe('1');
          expect(greeting.status).toBe(200);
          expect(greeting.headers.get('x-id')).toBeNull();
        });
      }

      test('loads BFF data after opening the CSR entry', async () => {
        const apiOrigin =
          client === 'integrated' ? consumerOrigin : producerOrigin;
        await withPage(async page => {
          const expectedUrl = `${apiOrigin}${producerPrefix}?personalized=1`;
          const destinations = new Set<string>();
          page.on('request', request => {
            const url = new URL(request.url());
            if (
              [producerPrefix, localPrefix].some(
                prefix =>
                  url.pathname === prefix ||
                  url.pathname.startsWith(`${prefix}/`),
              )
            ) {
              destinations.add(url.href);
            }
          });
          const [api] = await Promise.all([
            page.waitForResponse(
              response => new URL(response.url()).pathname === producerPrefix,
            ),
            page.goto(`${consumerOrigin}/ssr`).then(document => {
              expect(document?.status(), document?.url()).toBe(200);
            }),
          ]);
          expect(api.url()).toBe(expectedUrl);
          expect(api.status()).toBe(200);
          const { message } = await api.json();
          expect(message).toMatch(/^Welcome, visitor .+!$/);
          await page.waitForFunction(() => {
            const greeting = document.querySelector<HTMLElement>('.hello');
            return greeting?.innerText && greeting.innerText !== 'Loading…';
          });
          await page.waitForSelector('.hello', { visible: true });
          expect(await page.$eval('div.hello', el => el.innerText)).toBe(
            message,
          );
          expect([...destinations]).toEqual([expectedUrl]);
        });
      });

      test('transforms the producer response only in the configured SDK', async () => {
        const apiOrigin =
          client === 'integrated' ? consumerOrigin : producerOrigin;
        const url = `${apiOrigin}${producerPrefix}`;
        await withPage(async page => {
          const [response, document] = await Promise.all([
            page.waitForResponse(
              response => new URL(response.url()).pathname === producerPrefix,
            ),
            page.goto(`${consumerOrigin}/custom-sdk`),
          ]);
          expect(document?.status()).toBe(200);
          expect(response.url()).toBe(url);
          expect(response.status()).toBe(200);
          const { message } = await response.json();
          expect(message).toBe(producerGreeting);
          await expectText(page, '.hello', `Custom SDK: ${message}`);
          expect(await readGreeting(url)).toBe(message);
        });
      });

      test('uploads a selected file through the generated SDK', async () => {
        const apiOrigin =
          client === 'integrated' ? consumerOrigin : producerOrigin;
        const url = `${apiOrigin}${producerPrefix}/upload`;
        const name = 'tsconfig.json';
        const file = path.join(appDir, name);
        const { size } = await fs.stat(file);
        await withPage(async page => {
          expect((await page.goto(`${consumerOrigin}/upload`))?.status()).toBe(
            200,
          );
          const picker = await page.waitForSelector(
            'input[type="file"]:enabled',
          );
          if (!picker) throw new Error('Missing file picker');
          expect(await page.$eval('output', el => el.textContent)).toBe('');
          await picker.uploadFile(file);
          await page.waitForSelector('button[type="submit"]:enabled');
          expect(await page.$eval('output', el => el.textContent)).toBe('');

          // Observe the real response before allowing the browser to deliver it.
          const network = await page.createCDPSession();
          await network.send('Fetch.enable', {
            patterns: [{ urlPattern: url, requestStage: 'Response' }],
          });
          try {
            const paused = new Promise<string>(resolve =>
              network.once('Fetch.requestPaused', event =>
                resolve(event.requestId),
              ),
            );
            const [response] = await Promise.all([
              page.waitForResponse(
                res =>
                  new URL(res.url()).pathname === `${producerPrefix}/upload` &&
                  res.request().method() === 'POST',
              ),
              (async () => {
                await page.click('button[type="submit"]');
                const requestId = await paused;
                try {
                  expect(await page.$eval('output', el => el.textContent)).toBe(
                    '',
                  );
                } finally {
                  await network.send('Fetch.continueResponse', { requestId });
                }
              })(),
            ]);
            expect(response.url()).toBe(url);
            expect(response.status()).toBe(200);
            const { data } = await response.json();
            expect(data).toEqual({
              code: 0,
              file_name: name,
              size,
              from: 'bff-api-app',
              params: { album: 'A + B & C' },
            });
            await expectText(
              page,
              'output',
              `${data.from}: ${name} (${size} bytes), ${data.params.album}`,
            );
          } finally {
            await network.detach();
          }
        });
      });
    });
  }
}
