import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/rsc-closing-tags');
const catalogTitle = 'Delivered catalog';

test.each(['development', 'production'])(
  'keeps all delivered RSC data within a single complete document in %s',
  async mode => {
    const app = await createIsolatedTestApp(fixture);
    let server: Awaited<ReturnType<typeof launchApp>> | undefined;
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

    try {
      const port = await getPort();
      if (mode === 'production') {
        const build = await modernBuild(app.appDir);
        expect(build.code, build.stderr || build.stdout).toBe(0);
        server = await modernServe(app.appDir, port);
      } else {
        server = await launchApp(app.appDir, port);
      }
      const origin = `http://localhost:${port}`;
      const response = await fetch(origin);
      expect(response.status).toBe(200);
      const html = await response.text();

      expect([...html.matchAll(/<\/body>/gi)]).toHaveLength(1);
      expect([...html.matchAll(/<\/html>/gi)]).toHaveLength(1);
      const end = /<\/body>\s*<\/html>\s*$/i.exec(html);
      expect(end).not.toBeNull();
      const bodyOpen = /<body\b[^>]*>/i.exec(html);
      expect(bodyOpen).not.toBeNull();

      // The CSR document carries the server component's content as data, not
      // rendered markup. Locate that application-owned content in the scripts
      // without depending on the framework's Flight global or chunk encoding.
      const payloads = [
        ...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi),
      ].filter(script => script[0].includes(catalogTitle));
      expect(payloads.length).toBeGreaterThan(0);
      for (const script of payloads) {
        expect(script.index).toBeGreaterThanOrEqual(
          bodyOpen!.index + bodyOpen![0].length,
        );
        expect(script.index! + script[0].length).toBeLessThanOrEqual(
          end!.index,
        );
      }

      browser = await puppeteer.launch(launchOptions);
      const page = await browser.newPage();
      try {
        expect((await page.goto(origin))?.status()).toBe(200);
        const heading = await page.waitForSelector('main h1', {
          visible: true,
        });
        expect(await heading?.evaluate(element => element.textContent)).toBe(
          catalogTitle,
        );
      } finally {
        await page.close();
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          if (server) await killApp(server);
        } finally {
          await app.cleanup();
        }
      }
    }
  },
);
