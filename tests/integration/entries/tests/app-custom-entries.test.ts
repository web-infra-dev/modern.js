import { unlink } from 'node:fs/promises';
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
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-custom-entries');

async function withEntries(
  directory: string,
  run: (page: Page, origin: string) => Promise<void>,
) {
  const port = await getPort();
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Browser | undefined;
  try {
    app = await launchApp(directory, port);
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    await run(await browser.newPage(), `http://localhost:${port}`);
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]);
  }
}

function visibleTexts(page: Page, selector: string) {
  return page.$$eval(selector, elements =>
    elements.flatMap(element =>
      element instanceof HTMLElement &&
      element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
        ? [element.innerText.trim()]
        : [],
    ),
  );
}

test('renders the declared component and file route entry documents', async () => {
  await withEntries(appDir, async (page, origin) => {
    await page.setJavaScriptEnabled(false);
    for (const [pathname, heading] of [
      ['/', 'Modern APP'],
      ['/entry-1', 'Modern APP-1'],
      ['/entry-2', 'Modern APP-2'],
    ]) {
      const response = await page.goto(`${origin}${pathname}`);
      expect(response?.status(), `document at ${pathname}`).toBe(200);
      expect(new URL(page.url()).pathname).toBe(pathname);
      expect(await visibleTexts(page, 'h1')).toEqual([heading]);
    }
  });
});

test('hydrates both explicit entries with their own client startup', async () => {
  const isolated = await createIsolatedTestApp(appDir);
  try {
    // The comparison toggles entry-1's customEntry option, which also selects
    // its server handler. Hold its SSR default constant in both runs. Keep
    // entry-2's custom server handler and test both handlers separately below.
    await unlink(path.join(isolated.appDir, 'src/entry-1/entry.server.tsx'));
    await withEntries(isolated.appDir, async (page, origin) => {
      await page.evaluateOnNewDocument(() => {
        // Save the first inserted button even if the client later replaces it.
        const observer = new MutationObserver(records => {
          for (const record of records) {
            if (
              !(record.target instanceof HTMLElement) ||
              !record.target.matches('main')
            )
              continue;
            for (const node of record.addedNodes) {
              if (node instanceof HTMLButtonElement) {
                Reflect.set(window, 'serverRenderedButton', node);
                observer.disconnect();
                return;
              }
            }
          }
        });
        observer.observe(document, { childList: true, subtree: true });
      });

      const titles = [];
      for (const [entry, heading, notices] of [
        ['entry-1', 'Modern APP-1', []],
        ['entry-2', 'Modern APP-2', ['custom entry-2-server']],
      ] as const) {
        const pathname = `/${entry}`;
        const response = await page.goto(`${origin}${pathname}`);
        expect(response?.status(), `document at ${pathname}`).toBe(200);
        const html = await response?.text();
        expect(
          await page.evaluate(source => {
            const initial = new DOMParser().parseFromString(
              source ?? '',
              'text/html',
            );
            return {
              headings: Array.from(initial.querySelectorAll('body h1'), title =>
                title.textContent?.trim(),
              ),
              button: initial.querySelector('main button:disabled')
                ?.textContent,
              notices: Array.from(
                initial.querySelectorAll('body > aside'),
                aside => aside.textContent?.trim(),
              ),
            };
          }, html),
        ).toEqual({ headings: [heading], button: 'Count: 0', notices });
        expect(await visibleTexts(page, 'h1')).toEqual([heading]);
        expect(await visibleTexts(page, 'body > aside')).toEqual(notices);
        await page.waitForSelector('main button:enabled', { visible: true });
        expect(
          await page.$eval('main button', button =>
            button.isSameNode(
              Reflect.get(window, 'serverRenderedButton') ?? null,
            ),
          ),
        ).toBe(true);
        expect(await visibleTexts(page, 'main button')).toEqual(['Count: 0']);
        await page.click('main button');
        await page.waitForFunction(
          () =>
            document.querySelector('main button')?.textContent === 'Count: 1',
        );
        titles.push(await page.title());
      }
      expect(titles).toEqual([
        'Custom component startup',
        'Custom route startup',
      ]);
    });
  } finally {
    await isolated.cleanup();
  }
});

test('delivers each custom server entry response without client scripts', async () => {
  await withEntries(appDir, async (page, origin) => {
    await page.setJavaScriptEnabled(false);
    for (const [entry, heading] of [
      ['entry-1', 'Modern APP-1'],
      ['entry-2', 'Modern APP-2'],
    ]) {
      const response = await page.goto(`${origin}/${entry}`);
      expect(response?.status(), `document for ${entry}`).toBe(200);
      expect(response?.headers()['content-type']).toMatch(/^text\/html\b/i);
      expect(await visibleTexts(page, 'h1')).toEqual([heading]);
      expect(await visibleTexts(page, 'body > aside')).toEqual([
        `custom ${entry}-server`,
      ]);
    }
  });
});
