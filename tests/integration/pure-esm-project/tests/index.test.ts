import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type ServerResponse, createServer } from 'node:http';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import puppeteer, { type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 120_000 });

type Form = 'dev' | 'production';
const sourceAppDir = path.resolve(__dirname, '..');

async function withApp(
  form: Form,
  run: (origin: string) => Promise<void>,
  { fixture, env }: { fixture?: string; env?: Record<string, string> } = {},
) {
  const { appDir, cleanup } = await createIsolatedTestApp(sourceAppDir);
  try {
    if (fixture) {
      await fs.copyFile(
        path.join(__dirname, 'fixtures', fixture),
        path.join(appDir, 'api/lambda', fixture),
      );
    }
    const port = await getPort();
    if (form === 'production') {
      const build = await modernBuild(appDir, [], { env });
      expect(build.code, build.stderr || build.stdout).toBe(0);
    }
    const app =
      form === 'dev'
        ? await launchApp(appDir, port, {}, env)
        : await modernServe(appDir, port, {
            env: { PORT: port, NODE_ENV: 'production', ...env },
          });
    try {
      const origin = `http://127.0.0.1:${port}`;
      // Readiness is independent of the homepage loader and BFF routes under test.
      await expect
        .poll(
          async () => {
            try {
              const response = await fetch(`${origin}/user`, {
                signal: AbortSignal.timeout(1_000),
              });
              return (
                response.ok && (await response.text()).includes('Hello User')
              );
            } catch {
              return false;
            }
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      await run(origin);
    } finally {
      await killApp(app);
    }
  } finally {
    await cleanup();
  }
}

async function withPage(run: (page: Page) => Promise<void>) {
  const browser = await puppeteer.launch({ ...launchOptions, headless: true });
  try {
    await run(await browser.newPage());
  } finally {
    await browser.close();
  }
}

async function withNavigationPage(run: (page: Page) => Promise<void>) {
  const browser = await puppeteer.launch({ ...launchOptions, headless: true });
  const chromium = browser.process();
  if (!chromium) {
    await browser.close();
    throw new Error('Expected an isolated local browser');
  }
  const isRunning = () =>
    chromium.exitCode === null && chromium.signalCode === null;
  const exited = isRunning() ? once(chromium, 'exit') : Promise.resolve();
  // Bound both navigation and teardown even when the page cannot answer CDP.
  const expired = AbortSignal.timeout(30_000);
  const cleanup = new AbortController();
  let navigated = false;
  let forced = false;
  const killBrowser = () => {
    if (!forced && isRunning()) forced = chromium.kill('SIGKILL');
  };
  const deadline = once(expired, 'abort', { signal: cleanup.signal }).then(
    () => {
      killBrowser();
      throw new Error('Navigation did not finish within 30 seconds');
    },
  );
  const navigate = async () => run(await browser.newPage());
  await Promise.race([navigate(), deadline])
    .then(() => {
      navigated = true;
    })
    .finally(async () => {
      try {
        await Promise.race([browser.close().then(() => exited), deadline]);
      } catch (error) {
        let cause = error;
        try {
          killBrowser();
          await exited;
        } catch (reapError) {
          cause = new AggregateError([error, reapError]);
        }
        // A navigation that succeeded still needs a clean teardown. If it
        // failed, leave that original failure in place after reaping Chromium.
        if (navigated) {
          throw new Error('Navigation browser did not close cleanly', {
            cause,
          });
        }
      } finally {
        cleanup.abort();
      }
    });
}

async function withDataServer(
  run: (
    env: Record<string, string>,
    nextRequest: () => Promise<ServerResponse>,
  ) => Promise<void>,
) {
  const server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const pending = new AbortController();
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP address for the loader data server');
    }
    await run(
      { PURE_ESM_TEST_DATA_URL: `http://127.0.0.1:${address.port}` },
      async () => {
        const [, response] = await once(server, 'request', {
          signal: AbortSignal.any([
            pending.signal,
            AbortSignal.timeout(15_000),
          ]),
        });
        return response;
      },
    );
  } finally {
    pending.abort();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function expectStreamingHome(
  origin: string,
  name: string,
  resolvedName: string,
  release: () => Promise<void>,
) {
  const response = await fetch(`${origin}/?name=${name}`, {
    // A browser user agent selects streaming HTML rather than a crawler response.
    headers: { 'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' },
    signal: AbortSignal.timeout(15_000),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/text\/html/i);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let html = '';
  let complete = false;
  try {
    while (!html.includes('loading user data ...')) {
      const next = await reader.read();
      if (next.done)
        throw new Error('SSR ended before returning the loading shell');
      html += decoder.decode(next.value, { stream: true });
    }
    expect(html).toContain('User info:');
    expect(html).not.toContain(resolvedName);
    await release();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      html += decoder.decode(next.value, { stream: true });
    }
    html += decoder.decode();
    complete = true;
    expect(html.replace(/<!--.*?-->/gs, '')).toContain(
      `name: ${resolvedName}, age: 18`,
    );
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const forms = ['dev', 'production'] as const;

for (const form of forms) {
  describe(`pure ESM in ${form}`, () => {
    test('streams the homepage shell before its request data', async () => {
      await withDataServer((env, nextRequest) =>
        withApp(
          form,
          async origin => {
            const rawName = 'streamed-request';
            const rawSuffix = `-${randomUUID()}`;
            const rawData = nextRequest();
            // Do not release the server-side data until the first response bytes
            // contain the shell, then keep reading that same response.
            await Promise.all([
              rawData,
              expectStreamingHome(
                origin,
                rawName,
                rawName + rawSuffix,
                async () => {
                  (await rawData).end(rawSuffix);
                },
              ),
            ]);

            await withPage(async page => {
              const userAgent = await page.browser().userAgent();
              await page.setUserAgent(
                userAgent.replace('HeadlessChrome/', 'Chrome/'),
              );
              const name = 'browser-request';
              const suffix = `-${randomUUID()}`;
              const upstreamRequest = nextRequest();
              const navigation = page.goto(`${origin}/?name=${name}`, {
                waitUntil: 'domcontentloaded',
              });
              const [upstream] = await Promise.race([
                Promise.all([
                  upstreamRequest,
                  page.waitForSelector('#loading', {
                    visible: true,
                    timeout: 15_000,
                  }),
                ]),
                navigation.then(response => {
                  throw new Error(
                    `Navigation finished before the loading shell (HTTP ${response?.status()})`,
                  );
                }),
              ]);
              expect(await page.$('#data')).toBeNull();
              upstream.end(suffix);
              expect((await navigation)?.status()).toBe(200);
              const data = await page.waitForSelector('#data', {
                visible: true,
              });
              expect(await data?.evaluate(el => el.textContent)).toBe(
                `name: ${name}${suffix}, age: 18`,
              );
              expect(await page.$('#loading')).toBeNull();
            });
          },
          { env },
        ),
      );
    });

    test('loads server data during in-app navigation without reloading the document', async () => {
      await withDataServer((env, nextRequest) =>
        withApp(
          form,
          origin =>
            withNavigationPage(async page => {
              const initial = await page.goto(`${origin}/user`, {
                waitUntil: 'networkidle0',
              });
              expect(initial?.status()).toBe(200);
              const original = await page.$('body');
              const link = await page.waitForSelector('#home-btn', {
                visible: true,
              });
              const destination = new URL('/?name=modernjs', origin);
              const suffix = `-${randomUUID()}`;
              const [dataResponse] = await Promise.all([
                page.waitForResponse(response => {
                  const url = new URL(response.url());
                  return (
                    url.origin === destination.origin &&
                    url.pathname === destination.pathname &&
                    url.searchParams.get('name') === 'modernjs'
                  );
                }),
                link!.click(),
                nextRequest().then(upstream => upstream.end(suffix)),
              ]);
              expect(dataResponse.request().resourceType()).toBe('fetch');
              expect(dataResponse.status()).toBe(200);
              expect(dataResponse.headers()['content-type']).not.toMatch(
                /text\/html/i,
              );
              const name = `modernjs${suffix}`;
              expect(await dataResponse.text()).toContain(
                JSON.stringify({ name, age: 18 }),
              );
              const data = await page.waitForSelector('#data', {
                visible: true,
              });
              expect(await data?.evaluate(el => el.textContent)).toBe(
                `name: ${name}, age: 18`,
              );
              expect(await original?.evaluate(el => el === document.body)).toBe(
                true,
              );
              expect(page.url()).toBe(destination.href);
            }),
          { env },
        ),
      );
    });

    test('serves BFF JSON from ESM dependencies, a TS alias and request context', async () => {
      await withApp(form, async origin => {
        const response = await fetch(`${origin}/api/info`);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toMatch(
          /application\/json/i,
        );
        expect(await response.json()).toEqual({
          company: 'bytedance',
          addRes: 3,
          url: '/api/info',
          user: 'modern.js',
        });
      });
    });
  });
}

test('resolves both extensionless relative imports and aliases from data modules', async () => {
  await withApp(
    'dev',
    async origin => {
      const response = await fetch(`${origin}/api/module-resolution`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        relative: 'modern.js',
        aliasFromData: 'modern.js',
      });
    },
    { fixture: 'module-resolution.ts' },
  );
});

test('runs TypeScript enums, parameter properties and JS imports of TS services', async () => {
  await withApp(
    'dev',
    async origin => {
      const response = await fetch(`${origin}/api/ts-syntax`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: '1-svc-modern.js' });
    },
    { fixture: 'ts-syntax.ts' },
  );
});
