import fs from 'node:fs';
import path from 'node:path';
import puppeteer, { type Page } from 'puppeteer';

import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  runModernCommandDev,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');
const mountId = 'document-app';
const mount = `#${mountId}`;

async function build(args: string[] = [], dist = 'dist') {
  fs.rmSync(path.join(appDir, dist), { recursive: true, force: true });
  const result = await modernBuild(appDir, args);
  expect(result.code, result.stderr || result.stdout).toBe(0);
}

function readHtml(entry: string) {
  return fs.readFileSync(
    path.join(appDir, 'dist', 'html', entry, 'index.html'),
    'utf8',
  );
}

async function withPage(check: (page: Page) => Promise<void>) {
  const browser = await puppeteer.launch(launchOptions);
  try {
    await check(await browser.newPage());
  } finally {
    await browser.close();
  }
}

async function withDev(check: (url: string) => Promise<void>) {
  const port = await getPort();
  const app = await launchApp(appDir, port);
  try {
    await check(`http://127.0.0.1:${port}`);
  } finally {
    await killApp(app);
  }
}

async function withProduction(
  check: (url: string) => Promise<void>,
  args: string[] = [],
) {
  const port = await getPort();
  const app = await runModernCommandDev(['serve', ...args], undefined, {
    cwd: appDir,
    env: { PORT: port, NODE_ENV: 'production' },
    modernServe: true,
  });
  try {
    await check(`http://127.0.0.1:${port}`);
  } finally {
    await killApp(app);
  }
}

// This separately guards build performance, not the user's HTML contract.
test('does not emit a second Document bundle for the server target', async () => {
  await build();
  expect(fs.existsSync(path.join(appDir, 'dist/document/_sub.html.js'))).toBe(
    true,
  );
  expect(
    fs.existsSync(path.join(appDir, 'dist/bundles/document/_sub.html.js')),
  ).toBe(false);
});

test('keeps the custom Document usable and scoped to its entry', async () => {
  await build();
  await withPage(async page => {
    const shell = await page.evaluate(html => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const root = doc.querySelector('body > div[id]');
      const footer = doc.querySelector('body > footer');
      return {
        lang: doc.documentElement.lang,
        headClass: doc.head.className,
        dir: doc.body.dir,
        titles: [...doc.querySelectorAll('title')].map(title => ({
          inHead: title.parentElement === doc.head,
          text: title.textContent,
        })),
        mountId: root?.id,
        rootClass: root?.className,
        mountCount: [...doc.querySelectorAll('[id]')].filter(
          el => el.id === root?.id,
        ).length,
        hasLoadingContent: Boolean(root?.querySelector('[role="status"]')),
        hasFooterOutsideRoot: Boolean(footer?.textContent?.trim()),
      };
    }, readHtml('sub'));
    const defaultShell = (html: string) =>
      page.evaluate(
        (html, id) => {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const roots = [...doc.querySelectorAll('[id]')].filter(
            el => el.id === id,
          );
          return {
            rootCount: roots.length,
            titles: [...doc.querySelectorAll('title')].map(title => ({
              inHead: title.parentElement === doc.head,
              text: title.textContent,
            })),
            rootText: roots[0]?.textContent?.trim(),
            heading: roots[0]?.querySelector('h1')?.textContent,
            hasCustomLang: doc.documentElement.lang.toLowerCase() === 'zh-cn',
            hasCustomBodyDir: doc.body.dir.toLowerCase() === 'ltr',
            hasCustomShell: Boolean(
              doc.querySelector('head.head, body > .root, footer'),
            ),
          };
        },
        html,
        mountId,
      );
    const defaultCsrShell = {
      rootCount: 1,
      titles: [{ inHead: true, text: 'test-title' }],
      rootText: '',
      heading: undefined,
      hasCustomLang: false,
      hasCustomBodyDir: false,
      hasCustomShell: false,
    };
    const defaultSsrShell = {
      ...defaultCsrShell,
      rootText: 'A',
      heading: 'A',
    };
    expect(await defaultShell(readHtml('differentProperities'))).toEqual(
      defaultCsrShell,
    );
    await withProduction(async url => {
      const response = await fetch(`${url}/test`);
      expect(response.status).toBe(200);
      expect(await defaultShell(await response.text())).toEqual(
        defaultSsrShell,
      );
    });

    // Exercise the custom entry and both default templates in the same app.
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await withDev(async url => {
      expect((await page.goto(`${url}/sub`))?.status()).toBe(200);
      const expectLink = async (href: string, label: string) => {
        const link = await page.waitForSelector(`${mount} a[href="${href}"]`, {
          visible: true,
        });
        expect(await link?.evaluate(el => el.textContent)).toBe(label);
      };
      const expectHomeLinks = async () => {
        await expectLink('/sub/a', '去 A');
        await expectLink('/sub/b', '去 B');
      };
      await expectHomeLinks();
      const footer = async () =>
        page.evaluate(
          () => document.querySelector('body > footer')?.textContent,
        );
      const homeFooter = await footer();
      const loadingAfterMount = await page.$(`${mount} [role="status"]`);
      await page.click(`${mount} a[href="/sub/a"]`);
      const pageA = async () => {
        const heading = await page.waitForSelector(
          `${mount} h1:not([role="status"])`,
          { visible: true },
        );
        expect(await heading?.evaluate(el => el.textContent)).toBe(
          'Here is page A',
        );
        expect(new URL(page.url()).pathname).toBe('/sub/a');
        await expectLink('/sub', '返回 Home');
        return footer();
      };
      const navigatedFooter = await pageA();
      await page.click(`${mount} a[href="/sub"]`);
      await expectHomeLinks();
      expect((await page.goto(`${url}/sub/a`))?.status()).toBe(200);
      const directFooter = await pageA();

      const ssr = await page.goto(`${url}/test`, {
        waitUntil: ['load', 'networkidle0'],
      });
      if (!ssr || !ssr.ok()) {
        throw new Error(`Expected /test to load, got ${ssr?.status()}`);
      }
      const heading = await page.waitForSelector(`${mount} h1`, {
        visible: true,
      });
      expect(await heading?.evaluate(el => el.textContent)).toBe('A');
      expect(await defaultShell(await ssr.text())).toEqual(defaultSsrShell);

      const csr = await page.goto(`${url}/differentProperities`, {
        waitUntil: ['load', 'networkidle0'],
      });
      if (!csr || !csr.ok()) {
        throw new Error(
          `Expected /differentProperities to load, got ${csr?.status()}`,
        );
      }
      expect(await defaultShell(await csr.text())).toEqual(defaultCsrShell);
      await expectLink('/differentProperities/a', '去 A');

      expect(shell).toEqual({
        lang: 'zh-CN',
        headClass: 'head',
        dir: 'ltr',
        titles: [{ inHead: true, text: 'test-title' }],
        mountId,
        rootClass: 'root',
        mountCount: 1,
        hasLoadingContent: true,
        hasFooterOutsideRoot: true,
      });
      expect(loadingAfterMount).toBeNull();
      expect([homeFooter, navigatedFooter, directFooter]).toEqual([
        'Document footer',
        'Document footer',
        'Document footer',
      ]);
      expect(pageErrors).toEqual([]);
    });
  });
});

describe('default production build', () => {
  beforeAll(async () => {
    await build();
  });

  test('compiles Document without minifying function names or emitting source maps', () => {
    expect(readHtml('sub')).toContain(
      '<meta name="document-name-probe" content="DocumentNameProbe"',
    );
    expect(
      fs.existsSync(path.join(appDir, 'dist/document/_sub.html.js.map')),
    ).toBe(false);
  });

  test('preserves Document comments in the head without exposing their text', async () => {
    await withPage(async page => {
      const { comments, text } = await page.evaluate(html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const walker = doc.createTreeWalker(doc, NodeFilter.SHOW_COMMENT);
        const comments: { text: string; inHead: boolean }[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent?.trim() ?? '';
          if (text.startsWith('Document:')) {
            comments.push({ text, inHead: node.parentNode === doc.head });
          }
        }
        return { comments, text: doc.documentElement.textContent };
      }, readHtml('sub'));
      expect(comments).toEqual([
        { text: 'Document: explicit comment', inHead: true },
        { text: 'Document: standalone prop', inHead: true },
      ]);
      expect(text).not.toContain('Document:');
    });
  });

  test('applies the inline style and executes the inline script once', async () => {
    await withProduction(url =>
      withPage(async page => {
        expect((await page.goto(`${url}/sub`))?.status()).toBe(200);
        const state = await page.evaluate(selector => {
          const footer = document.querySelector('body > footer');
          const app = document.querySelector(selector);
          return {
            footerColor: footer && getComputedStyle(footer).color,
            appColor: app && getComputedStyle(app).color,
            hasHeadStyle: Boolean(document.head.querySelector('style')),
            runs: document.documentElement.dataset.documentScriptRuns,
            scripts: [
              ...document.querySelectorAll('script#document-script'),
            ].map(script => ({
              inHead: script.parentNode === document.head,
              async: script.hasAttribute('async'),
              defer: script.hasAttribute('defer'),
            })),
          };
        }, mount);
        expect(state.footerColor).toBe('rgb(0, 128, 0)');
        expect(state.appColor).not.toBeNull();
        expect(state.appColor).not.toBe(state.footerColor);
        expect(state.hasHeadStyle).toBe(true);
        expect(state.scripts).toEqual([
          { inHead: true, async: true, defer: true },
        ]);
        expect(state.runs).toBe('1');
      }),
    );
  });

  test('injects ordered HTML partials only into the selected entry', async () => {
    for (const entry of ['sub', 'test', 'differentProperities']) {
      // Check the entire delivered markup, including comments and encoded text.
      const html = readHtml(entry).replace(/%([\da-f]{2})/gi, (_, byte) =>
        String.fromCharCode(Number.parseInt(byte, 16)),
      );
      expect(html, entry).not.toMatch(
        /(?:<|&lt;)\?[-=]\s*partials\.(?:top|head|body)\s*\?(?:>|&gt;)/i,
      );
    }
    await withProduction(url =>
      withPage(async page => {
        const visit = async (entry: string) => {
          const response = await page.goto(`${url}/${entry}`, {
            waitUntil: ['load', 'networkidle0'],
          });
          expect(response?.status()).toBe(200);
          await page.waitForSelector(`${mount} :is(a, h1)`, { visible: true });
          return page.evaluate(() => {
            const partials = [
              ...document.querySelectorAll('script[data-document-partial]'),
            ];
            const body = [...document.body.children];
            const footer = document.body.querySelector('footer');
            const strayText = [...document.body.childNodes]
              .filter(node => node.nodeType === Node.TEXT_NODE)
              .map(node => node.textContent?.trim())
              .filter(Boolean);
            return {
              partials: partials.map(script => ({
                slot: script.getAttribute('data-document-partial'),
                parent: script.parentElement?.localName,
                afterFooter: Boolean(
                  footer &&
                  body.includes(script) &&
                  body.indexOf(script) > body.indexOf(footer),
                ),
              })),
              order: document.documentElement.dataset.partialOrder,
              strayText,
            };
          });
        };
        const target = await visit('sub');
        const siblings = [
          await visit('test'),
          await visit('differentProperities'),
        ];
        expect(target).toEqual({
          partials: [
            { slot: 'top', parent: 'head', afterFooter: false },
            { slot: 'head', parent: 'head', afterFooter: false },
            { slot: 'body', parent: 'body', afterFooter: true },
          ],
          order: 'THB',
          strayText: [],
        });
        for (const sibling of siblings) {
          expect(sibling).toEqual({
            partials: [],
            order: undefined,
            strayText: [],
          });
        }
      }),
    );
  });

  test('renders the entry parameters and configured alias in the initial HTML', async () => {
    await withPage(async page => {
      const initial = await page.evaluate(html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const root = doc.querySelector('body > .root[id]');
        return {
          mountId: root?.id,
          details: [...(root?.querySelectorAll('dl > dd') ?? [])].map(detail =>
            detail.textContent?.trim(),
          ),
        };
      }, readHtml('sub'));
      expect(initial).toEqual({
        mountId,
        details: ['sub', mountId, 'Alias module works!'],
      });
    });
  });
});

test('loads the external rem runtime on custom and default pages', async () => {
  const args = ['-c', 'modern-rem.config.ts'];
  const { default: config } = await import('../modern-rem.config');
  const scriptDir = config.output.distPath.js;
  await build(args, 'dist-1');
  await withProduction(
    url =>
      withPage(async page => {
        const loaded = new Map<string, number>();
        page.on('response', response => {
          loaded.set(response.url(), response.status());
        });
        const entries = [
          { path: '/sub', custom: true },
          { path: '/test', custom: false },
        ];
        for (const entry of entries) {
          loaded.clear();
          await page.setViewport({ width: 300, height: 600 });
          const response = await page.goto(`${url}${entry.path}`, {
            waitUntil: ['load', 'networkidle0'],
          });
          expect(response?.status()).toBe(200);
          const state = await page.evaluate(() => ({
            custom: Boolean(document.querySelector('body > footer')),
            externalRem: [...document.scripts]
              .filter(
                script =>
                  script.src &&
                  /\/convert-rem\.[^/]+\.js$/.test(
                    new URL(script.src).pathname,
                  ),
              )
              .map(script => script.src),
            fontSize: getComputedStyle(document.documentElement).fontSize,
          }));
          expect(state.custom).toBe(entry.custom);
          expect(state.externalRem).toHaveLength(1);
          const [remUrl] = state.externalRem;
          expect(new URL(remUrl).pathname).toMatch(
            new RegExp(`^/${scriptDir}/convert-rem\\.[^/]+\\.js$`),
          );
          // The second visit can revalidate the previously loaded script.
          expect([200, 304]).toContain(loaded.get(remUrl));
          expect(state.fontSize).toBe('45px');
          await page.setViewport({ width: 400, height: 600 });
          await page.waitForFunction(
            () =>
              getComputedStyle(document.documentElement).fontSize === '60px',
          );

          // Blocking only this one resource must leave no inline REM fallback.
          const blocked = await page.browser().newPage();
          try {
            const session = await blocked.createCDPSession();
            const blockedRequests: string[] = [];
            blocked.on('requestfailed', request => {
              blockedRequests.push(request.url());
            });
            await session.send('Network.enable');
            await session.send('Network.setBlockedURLs', { urls: [remUrl] });
            await blocked.setViewport({ width: 300, height: 600 });
            const blockedResponse = await blocked.goto(`${url}${entry.path}`, {
              waitUntil: ['load', 'networkidle0'],
            });
            expect(blockedResponse?.status()).toBe(200);
            await blocked.waitForSelector(
              entry.custom ? '#root a[href="/sub/a"]' : '#root h1',
              { visible: true },
            );
            expect(blockedRequests).toEqual([remUrl]);
            expect(
              await blocked.evaluate(
                () => getComputedStyle(document.documentElement).fontSize,
              ),
            ).toBe('16px');
          } finally {
            await blocked.close();
          }
        }
      }),
    args,
  );
});
