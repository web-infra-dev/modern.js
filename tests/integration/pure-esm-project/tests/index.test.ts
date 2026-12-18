import path from 'node:path';
import { fs as fse } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';
import {
  expectHomeData,
  expectHomeNavigation,
  openServerRenderedHome,
  withBrowser,
} from './browser';

rstest.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const sourceAppDir = path.resolve(__dirname, '..');

for (const mode of ['dev', 'serve'] as const) {
  describe(`pure ESM in ${mode}`, () => {
    let appDir: string;
    let app: Awaited<ReturnType<typeof launchApp>>;
    let origin: string;

    beforeAll(async () => {
      ({ appDir } = await createIsolatedTestApp(sourceAppDir, {
        prefix: `.pure-esm-${mode}-`,
      }));
      const port = await getPort();
      origin = `http://127.0.0.1:${port}`;
      if (mode === 'dev') {
        for (const fixture of ['module-resolution.ts', 'ts-syntax.ts']) {
          await fse.copyFile(
            path.join(__dirname, 'fixtures', fixture),
            path.join(appDir, 'api/lambda', fixture),
          );
        }
        app = await launchApp(appDir, port);
        // The dev URL can be printed before the HTTP listener accepts requests.
        await rstest.waitFor(
          () => fetch(`${origin}/user`, { method: 'HEAD' }),
          { timeout: 15_000 },
        );
      } else {
        const build = await modernBuild(appDir);
        expect(build.code, build.stderr || build.stdout).toBe(0);
        app = await modernServe(appDir, port);
      }
    });

    afterAll(async () => {
      try {
        if (app) await killApp(app);
      } finally {
        if (appDir) await fse.remove(appDir);
      }
    });

    test('delivers the user page in HTML and displays request-specific deferred data', async () => {
      await withBrowser(async browser => {
        await openServerRenderedHome(browser, `${origin}/?name=first-visitor`);
        for (const name of ['first-visitor', 'second-visitor']) {
          await expectHomeData(browser, origin, name);
        }
      });
    });

    test('follows the hydrated home link in the same document with its target data', async () => {
      await withBrowser(browser => expectHomeNavigation(browser, origin));
    });

    test('serves request context and ESM dependency results as business JSON', async () => {
      const url = new URL('/api/info', origin);
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toMatch(
        /application\/json/i,
      );
      expect(await response.json()).toMatchObject({
        company: 'bytedance',
        addRes: 3,
        url: url.pathname,
        user: 'modern.js',
      });
    });

    if (mode === 'dev') {
      test('serves values imported by a relative path and a data module alias', async () => {
        const response = await fetch(`${origin}/api/module-resolution`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          relative: 'modern.js',
          aliasFromData: 'modern.js',
        });
      });

      test('serves the enum, instance and imported service values from a TypeScript handler', async () => {
        const response = await fetch(`${origin}/api/ts-syntax`);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ result: '1-svc-modern.js' });
      });
    }
  });
}
