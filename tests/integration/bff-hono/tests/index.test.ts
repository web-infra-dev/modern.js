import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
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

rstest.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const appDir = path.resolve(__dirname, '..');
const prefix = '/bff-api';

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

// Use a fresh page for each visit so one client's configuration cannot leak into another.
function useBrowser() {
  let browser: Browser | undefined;
  afterAll(async () => browser?.close());
  return async (run: (page: Page) => Promise<void>) => {
    browser ??= await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();
    try {
      await run(page);
    } finally {
      await page.close();
    }
  };
}

for (const mode of ['dev', 'production'] as const) {
  describe(`Hono BFF in ${mode}`, () => {
    let origin: string;
    let app: Awaited<ReturnType<typeof launchApp>>;
    const withPage = useBrowser();

    beforeAll(async () => {
      const port = await getPort();
      origin = `http://localhost:${port}`;
      if (mode === 'dev') {
        app = await launchApp(appDir, port, {}, { BFF_MOCK: 'false' });
      } else {
        await fs.rm(path.join(appDir, 'dist'), {
          recursive: true,
          force: true,
        });
        const build = await modernBuild(appDir, [], {});
        expect(build.code, `${build.stdout}${build.stderr}`).toBe(0);
        // Even when its fixture opt-in is set, a development mock must never ship.
        app = await modernServe(appDir, port, {
          env: { PORT: port, NODE_ENV: 'production', BFF_MOCK: 'true' },
        });
      }
    });
    afterAll(async () => {
      if (app) await killApp(app);
    });

    test('reads the real greeting and echoes the submitted form name', async () => {
      await withPage(async page => {
        await page.goto(`${origin}/base`);
        await expectText(page, '.hello', 'Hello Modern.js');
        const username = '  Sam + Kim & Co  ';
        await page.type('input[name="username"]', username);
        const [response] = await Promise.all([
          page.waitForResponse(
            res =>
              res.request().method() === 'POST' &&
              res.request().postData()?.includes('username=') === true,
          ),
          page.click('button[type="submit"]'),
        ]);
        expect(response.status()).toBe(200);
        expect(await response.json()).toMatchObject({
          formUrlencoded: { username },
          confirmation: `Saved: ${username}`,
        });
        await expectText(page, '.username', `Saved: ${username}`);
      });
    });

    test('delivers BFF data before JavaScript runs', async () => {
      await withPage(async page => {
        await page.setJavaScriptEnabled(false);
        const response = await page.goto(`${origin}/ssr`);
        expect(response?.status()).toBe(200);
        expect(await page.$eval('body', body => body.innerText)).toContain(
          'Hello Modern.js',
        );
      });
    });

    test('round-trips declared route inputs and rejects invalid queries', async () => {
      const postPath = `${prefix}/hello/1111`;
      const getPath = `${prefix}/hello/get`;
      await withPage(async page => {
        const [post, get] = await Promise.all([
          page.waitForResponse(res => new URL(res.url()).pathname === postPath),
          page.waitForResponse(res => new URL(res.url()).pathname === getPath),
          page.goto(`${origin}/base`),
        ]);
        expect(post.status()).toBe(200);
        expect(post.headers()['x-bff-fn-middleware']).toBe('1');
        expect(post.headers()['x-bff-api']).toBe(postPath);
        expect(await post.json()).toMatchObject({
          path: postPath,
          params: { id: '1111' },
          query: {
            user: 'modern@email.com',
            ext: [{ from: '123' }],
            arr: ['1', '2'],
            obj: { a: '1' },
          },
          data: { message: 'msg: 3333' },
          headers: { 'x-header': '3333' },
        });
        expect(get.status()).toBe(200);
        expect(get.headers()['x-bff-api']).toBe(getPath);
        expect(get.headers()['x-bff-fn-middleware']).toBeUndefined();
        expect(await get.json()).toEqual({
          query: { user: 'modern@email.com' },
        });
      });
      const invalid = await fetch(`${origin}${getPath}?user=not-an-email`);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({
        message: expect.any(String),
      });
    });

    test('passes middleware values and route-specific response headers', async () => {
      for (const userid of ['reader-a', 'reader-b']) {
        const res = await fetch(`${origin}${prefix}/context`, {
          headers: { 'x-reader': userid },
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('x-id')).toBe('1');
        expect(await res.json()).toEqual({
          message: 'Hello Modern.js',
          userid,
        });
      }
      const otherPath = `${prefix}/hello/get`;
      const other = await fetch(
        `${origin}${otherPath}?user=reader@example.com`,
      );
      expect(other.status).toBe(200);
      expect(other.headers.get('x-bff-api')).toBe(otherPath);
      expect(other.headers.has('x-id')).toBe(false);
      expect(await other.json()).toEqual({
        query: { user: 'reader@example.com' },
      });
    });

    test('transforms the BFF reply only in the configured client', async () => {
      await withPage(async page => {
        for (const name of ['River', 'Ocean']) {
          await page.setExtraHTTPHeaders({ 'x-greeting-name': name });
          const [response] = await Promise.all([
            page.waitForResponse(res => new URL(res.url()).pathname === prefix),
            page.goto(`${origin}/custom-sdk`),
          ]);
          expect(response.status()).toBe(200);
          const raw = await response.json();
          expect(raw.message).toBe(`Hello ${name}`);
          await expectText(page, '.hello', `Custom SDK: ${raw.message}`);
        }
      });
    });

    test('uploads the file selected by the user', async () => {
      await withPage(async page => {
        await page.goto(`${origin}/upload`);
        expect(await page.$eval('output', el => el.textContent)).toBe('');
        const picker = await page.waitForSelector('input[type="file"]:enabled');
        if (!picker) throw new Error('Missing file picker');
        const network = await page.createCDPSession();
        const uploadUrl = `${origin}${prefix}/upload`;
        await network.send('Fetch.enable', {
          patterns: [{ urlPattern: uploadUrl, requestStage: 'Response' }],
        });
        let previous = '';
        for (const name of ['package.json', 'tsconfig.json']) {
          await picker.uploadFile(path.join(appDir, name));
          await page.waitForSelector('button[type="submit"]:enabled');
          expect(await page.$eval('output', el => el.textContent)).toBe(
            previous,
          );
          const paused = new Promise<string>(resolve =>
            network.once('Fetch.requestPaused', e => resolve(e.requestId)),
          );
          const [response] = await Promise.all([
            page.waitForResponse(
              res =>
                res.url() === uploadUrl && res.request().method() === 'POST',
            ),
            (async () => {
              await page.click('button[type="submit"]');
              const requestId = await paused;
              try {
                // The real server has answered, but the page has not received its reply.
                expect(await page.$eval('output', el => el.textContent)).toBe(
                  previous,
                );
              } finally {
                await network.send('Fetch.continueResponse', { requestId });
              }
            })(),
          ]);
          expect(response.status()).toBe(200);
          expect(await response.json()).toMatchObject({
            data: {
              file_name: name,
              size: (await fs.stat(path.join(appDir, name))).size,
            },
          });
          await expectText(page, 'output', name);
          previous = name;
        }
      });
    });

    test('displays the PNG delivered by the BFF', async () => {
      await withPage(async page => {
        const [response] = await Promise.all([
          page.waitForResponse(
            res => new URL(res.url()).pathname === `${prefix}/hello/image`,
          ),
          page.goto(`${origin}/base`),
        ]);
        expect(response.status()).toBe(200);
        expect(response.headers()['content-type']).toBe('image/png');
        expect(response.headers()['cache-control']).toBe('no-store');
        await page.waitForFunction(() => {
          const image =
            document.querySelector<HTMLImageElement>('.captcha-img');
          return image?.complete && image.naturalWidth > 0;
        });
        const { header, size } = await page.$eval(
          'img.captcha-img',
          async image => {
            const bytes = await (await fetch(image.currentSrc)).arrayBuffer();
            return {
              header: Array.from(new Uint8Array(bytes).slice(0, 24)),
              size: [image.naturalWidth, image.naturalHeight],
            };
          },
        );
        const png = Buffer.from(header);
        expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(size).toEqual([png.readUInt32BE(16), png.readUInt32BE(20)]);
        await page.waitForSelector('img.captcha-img', { visible: true });
      });
    });

    test('keeps custom development mocks out of the real BFF response', async () => {
      for (const [route, message] of [
        ['/mock/hello', 'mock v3'],
        ['/mock/fn', 'mock fn v1'],
      ]) {
        const res = await fetch(origin + route);
        // An application can serve a fallback page rather than a 404.
        expect(await res.text()).not.toContain(message);
      }
      const res = await fetch(origin + prefix);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        message: 'Hello Modern.js',
        userid: 42,
      });
    });

    test('distinguishes default and managed BFF errors', async () => {
      const managed = { error: 'Handled by the application' };
      const errors = [
        ['get', '/error', 500, { message: 'Intentional error in get' }],
        ['exception', '/exception', 401, { message: 'exception with 401' }],
        ['getManaged', '/error/managed', 501, managed],
        ['exceptionManaged', '/managed/exception', 501, managed],
      ] as const;
      await withPage(async page => {
        await page.goto(`${origin}/error`);
        for (const [name, route, status, data] of errors) {
          const response = await fetch(origin + prefix + route);
          expect(response.status).toBe(status);
          expect(response.headers.get('content-type')).toContain(
            'application/json',
          );
          expect(await response.json()).toEqual(data);
          const selector = `.${name} pre`;
          await page.waitForFunction(
            s => {
              const text = document.querySelector(s)?.textContent;
              return text && text !== 'null';
            },
            {},
            selector,
          );
          const visibleError = await page.$eval(selector, el =>
            JSON.parse(el.textContent!),
          );
          expect(visibleError).toMatchObject({ status, data });
        }
      });
    });

    if (mode === 'production') {
      test('delivers debuggable BFF handlers from the conventional server tsconfig', async () => {
        const response = await fetch(`${origin}${prefix}/error`);
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          message: 'Intentional error in get',
        });

        // Reproduce the served failure in Node without publishing a stack trace to HTTP clients.
        const stack = execFileSync(
          process.execPath,
          [
            '--enable-source-maps',
            '--no-experimental-require-module',
            '-e',
            "require('./api/lambda/error/index.js').default().catch(error => console.log(error.stack))",
          ],
          { cwd: path.join(appDir, 'dist'), encoding: 'utf8' },
        );
        expect(stack).toContain('Intentional error in get');
        expect(stack.replaceAll('\\', '/')).toMatch(
          /\/api\/lambda\/error\/index\.ts:\d+:\d+/,
        );
      });
    }
  });
}

describe('Hono BFF with development mocks', () => {
  const withPage = useBrowser();
  test('serves custom development mocks without hiding other BFF handlers', async () => {
    const port = await getPort();
    const origin = `http://localhost:${port}`;
    const app = await launchApp(appDir, port, {}, { BFF_MOCK: 'true' });
    try {
      for (const [route, expected] of [
        [prefix, { message: 'Hello Modern.js from Mock', userid: 'mock-user' }],
        ['/mock/hello', { message: 'mock v3' }],
        ['/mock/fn', { message: 'mock fn v1' }],
        [`${prefix}/context`, { message: 'Hello Modern.js', userid: 42 }],
      ] as const) {
        const res = await fetch(origin + route);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(expected);
      }
      await withPage(async page => {
        await page.goto(`${origin}/base`);
        await expectText(page, '.hello', 'Hello Modern.js from Mock');
        await page.type('input[name="username"]', 'real-post');
        await page.click('button[type="submit"]');
        await expectText(page, '.username', 'Saved: real-post');
      });
    } finally {
      await killApp(app);
    }
  });
});
