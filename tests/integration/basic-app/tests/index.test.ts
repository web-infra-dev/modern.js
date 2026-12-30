import fs from 'node:fs';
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

const appDir = path.resolve(__dirname, '..');
const dist = path.join(appDir, 'dist');

// Leave fixture variables unset in the child so dotenv, not the caller's shell,
// supplies their values. Node omits undefined entries when spawning a process.
const fixtureEnv = {
  MODERN_ENV: undefined,
  MODERN_TEST_VAR: undefined,
  MODERN_LOCAL_VAR: undefined,
  MODERN_DEV_ONLY: undefined,
  MODERN_PROD_ONLY: undefined,
  BASIC_APP_PRIVATE: undefined,
};

for (const mode of ['development', 'production'] as const) {
  describe(mode, () => {
    let app: Awaited<ReturnType<typeof launchApp>>;
    let browser: Browser | undefined;
    let page: Page;
    let url: string;

    beforeAll(async () => {
      if (mode === 'production') {
        fs.rmSync(dist, { recursive: true, force: true });
        const build = await modernBuild(appDir, [], { env: fixtureEnv });
        expect(build.code, build.stderr).toBe(0);
      }
      const port = await getPort();
      url = `http://localhost:${port}/`;
      if (mode === 'development') {
        app = await launchApp(appDir, port, {}, fixtureEnv);
      } else {
        app = await modernServe(appDir, port, {
          env: {
            ...fixtureEnv,
            PORT: String(port),
            NODE_ENV: 'production',
            // Serving must not replace the value baked into the client build.
            MODERN_TEST_VAR: 'serve_time_value',
          },
        });
      }
      browser = await puppeteer.launch(launchOptions as LaunchOptions);
      page = await browser.newPage();
    });

    afterAll(async () => {
      await Promise.all([browser?.close(), app && killApp(app)]);
    });

    async function expectHomepage() {
      const response = await page.goto(url);
      expect(response?.status()).toBe(200);
      const heading = await page.waitForSelector('main h1', { visible: true });
      expect(await heading?.evaluate(el => el.innerText)).toBe(
        'Basic app home',
      );
    }

    test('renders the conventional app at the root URL', expectHomepage);

    if (mode === 'production') {
      test('deploys the homepage named by the production route manifest', async () => {
        await expectHomepage();
        const { routes } = JSON.parse(
          fs.readFileSync(path.join(dist, 'route.json'), 'utf8'),
        );
        const home = routes.find(
          (route: { urlPath: string }) => route.urlPath === '/',
        );
        expect(home?.entryPath).toBe('html/index/index.html');
        expect(fs.statSync(path.join(dist, home.entryPath)).isFile()).toBe(
          true,
        );
      });
    }

    test(`exposes only the ${mode} environment to the page`, async () => {
      await page.goto(url);
      const list = await page.waitForSelector(
        'dl[aria-label="Client environment"]',
        { visible: true },
      );
      const values = await list?.evaluate(el =>
        Object.fromEntries(
          Array.from(el.querySelectorAll('dt'), term => [
            term.innerText,
            term.nextElementSibling?.textContent,
          ]),
        ),
      );
      expect(values).toEqual({
        NODE_ENV: mode,
        MODERN_TEST_VAR:
          mode === 'development' ? 'modern_dev_value' : 'modern_prod_value',
        MODERN_LOCAL_VAR: 'local_value',
        MODERN_DEV_ONLY: mode === 'development' ? 'dev_only_value' : 'not set',
        MODERN_PROD_ONLY: mode === 'production' ? 'prod_only_value' : 'not set',
        BASIC_APP_PRIVATE: 'not set',
      });
    });
  });
}
