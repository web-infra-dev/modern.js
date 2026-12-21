import type { ChildProcess } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const sdkPath = '/order-sdk.js';
const businessScript = (pathname: string, entry: string) =>
  pathname.startsWith(`/static/js/${entry}.`) && pathname.endsWith('.js');

async function holdOneAsset(
  origin: string,
  shouldHold: (pathname: string) => boolean,
) {
  let release!: () => void;
  let notify!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const requested = new Promise<void>(resolve => {
    notify = resolve;
  });
  const proxy = createServer(async (request, response) => {
    try {
      const upstream = new URL(request.url ?? '/', origin);
      if (upstream.origin !== origin) return void response.writeHead(404).end();
      const delivered =
        upstream.pathname === sdkPath
          ? new Response('document.documentElement.dataset.sdkReady = "yes";', {
              headers: { 'content-type': 'application/javascript' },
            })
          : await fetch(upstream);
      if (shouldHold(upstream.pathname)) {
        notify();
        await gate;
      }
      response.writeHead(delivered.status, {
        'content-type':
          delivered.headers.get('content-type') ?? 'application/octet-stream',
        'cache-control': 'no-store',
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
    throw new Error('No asset proxy port');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requested,
    release,
    close: () =>
      new Promise<void>((resolve, reject) => {
        proxy.close(error => (error ? reject(error) : resolve()));
        proxy.closeAllConnections();
      }),
  };
}

describe.each([
  ['native', true],
  ['native', false],
  ['js', true],
  ['js', false],
] as const)(
  'mixed SSR scripts (%s, separate runtime: %s)',
  (implementation, separateRuntime) => {
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    let origin: string;

    beforeAll(async () => {
      fixture = await createIsolatedTestApp(
        path.resolve(__dirname, '../fixtures/streaming'),
        { exclude: ['src'] },
      );
      await copyFile(
        path.join(fixture.appDir, 'modern.mixed-scripts.config.ts'),
        path.join(fixture.appDir, 'modern.config.ts'),
      );
      await writeFile(
        path.join(fixture.appDir, 'template.html'),
        '<!doctype html><html><head><script defer src="/order-sdk.js"></script></head><body><p id="sdk-status">Waiting for SDK</p><ul id="readiness-events"></ul><div id="root"><!--<?- html ?>--></div><!--<?- chunksMap.js ?>--><!--<?- SSRDataScript ?>--><!--<?- bottomTemplate ?>--></body></html>',
      );
      for (const entry of ['csr', 'string', 'stream']) {
        const dir = path.join(fixture.appDir, 'src', entry, 'routes');
        await mkdir(dir, { recursive: true });
        await writeFile(
          path.join(dir, 'layout.tsx'),
          "import { Outlet } from '@modern-js/runtime/router'; export default function Layout() { return <Outlet />; }",
        );
        await writeFile(
          path.join(dir, 'page.tsx'),
          `import { useState } from 'react';
export default function App() {
  const [count, setCount] = useState(0);
  return <button id="counter" type="button" onClick={() => setCount(count + 1)}>count:{count}</button>;
}`,
        );
      }
      await writeFile(
        path.join(fixture.appDir, 'src/probe.ts'),
        `if (typeof document !== 'undefined') {
  const status = document.querySelector('#sdk-status');
  if (status) status.textContent = document.documentElement.dataset.sdkReady === 'yes' ? 'SDK is ready' : 'SDK was not ready';
  document.addEventListener('DOMContentLoaded', () => {
    const event = document.createElement('li');
    event.textContent = 'Document ready';
    document.querySelector('#readiness-events')?.append(event);
  });
}`,
      );
      const result = await modernBuild(fixture.appDir, [], {
        env: {
          TEST_HTML_IMPLEMENTATION: implementation,
          TEST_STREAM_RUNTIME: separateRuntime ? 'separate' : 'combined',
        },
      });
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
      const port = await getPort();
      origin = `http://127.0.0.1:${port}`;
      app = await modernServe(fixture.appDir, port);
      browser = await puppeteer.launch(launchOptions);
    }, 120000);

    afterAll(async () => {
      try {
        await browser?.close();
      } finally {
        try {
          if (app) await killApp(app);
        } finally {
          await fixture?.cleanup();
        }
      }
    });

    test.each(['csr', 'string', 'stream'])(
      'keeps the %s entry script in its own rendering layout',
      async entry => {
        const reader = await browser!.newPage();
        try {
          await reader.setJavaScriptEnabled(false);
          const response = await reader.goto(`${origin}/${entry}`);
          expect(response?.status()).toBe(200);
          expect(
            await reader.$$eval('#counter', nodes =>
              nodes.map(node => node.textContent),
            ),
          ).toEqual(entry === 'csr' ? [] : ['count:0']);
          const html = await response!.text();
          const scripts = [
            ...html.matchAll(/<script\b[^>]*\ssrc="([^\"]+)"[^>]*>/g),
          ].filter(match => match[1].startsWith('/static/'));
          expect(scripts.length).toBeGreaterThan(0);
          for (const script of scripts) {
            const runtimeInBody =
              /\/builder-runtime(?:\.[^/]+)?\.js$/.test(script[1]) ||
              (!separateRuntime && businessScript(script[1], entry));
            if (entry === 'stream') {
              expect(script[0]).toMatch(/\sasync(?:[\s=>])/);
              expect(script[0]).not.toMatch(/\sdefer(?:[\s=>])/);
              if (!runtimeInBody)
                expect(script.index).toBeLessThan(html.indexOf('</head>'));
            } else {
              expect(script[0]).toMatch(/\sdefer(?:[\s=>])/);
              expect(script[0]).not.toMatch(/\sasync(?:[\s=>])/);
              expect(script.index).toBeGreaterThan(html.indexOf('<body>'));
            }
          }
          if (!separateRuntime && entry !== 'stream') {
            const preloads = await reader.$$eval(
              'link[rel="preload"], link[rel="modulepreload"]',
              links =>
                links.map(
                  link => new URL((link as HTMLLinkElement).href).pathname,
                ),
            );
            expect(
              preloads.some(url =>
                ['csr', 'string', 'stream'].some(name =>
                  businessScript(url, name),
                ),
              ),
            ).toBe(false);
          }
        } finally {
          await reader.close();
        }
      },
    );

    test.each([
      ['csr', 'entry'],
      ['csr', 'sdk'],
      ['string', 'entry'],
      ['string', 'sdk'],
    ] as const)(
      'preserves SDK order and DOMContentLoaded for %s with a held %s script',
      async (entry, heldScript) => {
        const page = await browser!.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        const isHeld = (url: string) =>
          heldScript === 'sdk' ? url === sdkPath : businessScript(url, entry);
        const asset = await holdOneAsset(origin, isHeld);
        let navigation: Promise<unknown> | undefined;
        try {
          await page.evaluateOnNewDocument(() => {
            document.addEventListener('DOMContentLoaded', () => {
              document.documentElement.dataset.documentReady = 'yes';
            });
          });
          const otherScript = page.waitForResponse(response => {
            const pathname = new URL(response.url()).pathname;
            return heldScript === 'sdk'
              ? businessScript(pathname, entry)
              : pathname === sdkPath;
          });
          void otherScript.catch(() => {});
          navigation = page.goto(`${asset.origin}/${entry}`);
          void navigation.catch(() => {});
          await Promise.race([
            asset.requested,
            navigation.then(() => {
              throw new Error('Expected one script to remain blocked');
            }),
          ]);
          const peer = await otherScript;
          expect(peer.status()).toBe(200);
          expect(await peer.text()).not.toBe('');
          await page.waitForFunction(() => document.readyState !== 'loading');
          await page.waitForSelector('#sdk-status', { visible: true });
          expect(await page.$eval('#sdk-status', el => el.textContent)).toBe(
            'Waiting for SDK',
          );
          expect(
            await page.evaluate(
              () => document.documentElement.dataset.documentReady,
            ),
          ).toBeUndefined();
          expect(await page.$('#readiness-events li')).toBeNull();

          asset.release();
          await navigation;
          await page.locator('#counter').click();
          await page.waitForFunction(
            () => document.querySelector('#counter')?.textContent === 'count:1',
          );
          expect(await page.$eval('#sdk-status', el => el.textContent)).toBe(
            'SDK is ready',
          );
          expect(
            await page.$$eval('#readiness-events li', nodes =>
              nodes.map(node => node.textContent),
            ),
          ).toEqual(['Document ready']);
          expect(
            await page.evaluate(
              () => document.documentElement.dataset.documentReady,
            ),
          ).toBe('yes');
          expect(errors).toEqual([]);
        } finally {
          asset.release();
          try {
            await page.close();
            await navigation?.catch(() => {});
          } finally {
            await asset.close();
          }
        }
      },
    );
  },
);
