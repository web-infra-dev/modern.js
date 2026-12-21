import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/fallback');
const title = 'Product catalog';

type Visit = { name: string; path: string; headers?: Record<string, string> };

const ordinary = { name: 'ordinary request', path: '/' };
const middleware = { name: 'middleware', path: '/?fallback=true' };
const clientTriggers: Visit[] = [
  {
    name: 'client header',
    path: '/',
    headers: { 'x-modern-ssr-fallback': '1' },
  },
  { name: 'client query', path: '/?csr=true' },
];

test('falls back to CSR only for requests that are allowed to do so', async () => {
  const browser = await puppeteer.launch(launchOptions);

  try {
    for (const permitted of [true, false]) {
      const app = await createIsolatedTestApp(fixture);
      let server: Awaited<ReturnType<typeof launchApp>> | undefined;
      try {
        const port = await getPort();
        server = await launchApp(
          app.appDir,
          port,
          {},
          {
            ALLOW_CLIENT_FALLBACK: String(permitted),
          },
        );
        const origin = `http://localhost:${port}`;

        async function checkDocument(visit: Visit, rendered: boolean) {
          const context = `${visit.name}, client permission=${permitted}`;
          const url = `${origin}${visit.path}`;
          const page = await browser.newPage();
          try {
            await page.setExtraHTTPHeaders(visit.headers ?? {});
            await page.setJavaScriptEnabled(false);
            expect((await page.goto(url))?.status(), context).toBe(200);
            const visibleHeadings = await page.$$eval('main h1', headings =>
              headings
                .filter(heading =>
                  heading.checkVisibility({ visibilityProperty: true }),
                )
                .map(heading => heading.textContent),
            );
            expect(visibleHeadings, context).toEqual(rendered ? [title] : []);

            if (!rendered) {
              await page.setJavaScriptEnabled(true);
              expect((await page.goto(url))?.status(), context).toBe(200);
              await page.waitForSelector('main h1', { visible: true });
              expect(await page.$eval('main h1', el => el.textContent)).toBe(
                title,
              );
            }
          } finally {
            await page.close();
          }
        }

        await checkDocument(ordinary, true);
        for (const visit of clientTriggers) {
          await checkDocument(visit, !permitted);
        }
        await checkDocument(middleware, false);
        await checkDocument(ordinary, true);
      } finally {
        try {
          if (server) {
            await killApp(server);
          }
        } finally {
          await app.cleanup();
        }
      }
    }
  } finally {
    await browser.close();
  }
});
