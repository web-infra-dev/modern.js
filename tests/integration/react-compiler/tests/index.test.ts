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

const appDir = path.resolve(__dirname, '../');

function readCommits(page: Page) {
  return page.$eval('output[data-testid="commits"]', el => Number(el.value));
}

describe.each(['dev', 'production'])('React Compiler in %s', mode => {
  test.each(['on', 'off'])(
    'updates the cart with the compiler %s',
    async compiler => {
      const env = { TEST_REACT_COMPILER: compiler };
      const port = await getPort();
      if (mode === 'production') {
        const build = await modernBuild(appDir, [], { env });
        expect(build.code).toBe(0);
      }
      const app =
        mode === 'production'
          ? await modernServe(appDir, port, {
              env: { ...env, PORT: port, NODE_ENV: 'production' },
            })
          : await launchApp(appDir, port, {}, env);
      let browser: Browser | undefined;
      try {
        browser = await puppeteer.launch(launchOptions as LaunchOptions);
        const page = await browser.newPage();
        await page.goto(`http://localhost:${port}`);
        await page.waitForSelector('aria/Add item');
        const initialCommits = await readCommits(page);
        expect(initialCommits).toBeGreaterThan(0);
        expect(
          await page.$eval('[data-testid="quantity"]', el => el.textContent),
        ).toBe('1');

        await page.click('aria/Add item');
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="quantity"]')?.textContent ===
            '2',
        );
        const afterAdd = await readCommits(page);
        expect(afterAdd).toBeGreaterThan(initialCommits);

        expect(await page.$('[role="note"]')).toBeNull();
        await page.click('aria/Toggle help');
        await page.waitForSelector('[role="note"]', { visible: true });
        const afterHelp = await readCommits(page);
        if (compiler === 'on') {
          expect(afterHelp).toBe(afterAdd);
        } else {
          expect(afterHelp).toBeGreaterThan(afterAdd);
        }
      } finally {
        try {
          await browser?.close();
        } finally {
          await killApp(app);
        }
      }
    },
  );
});
