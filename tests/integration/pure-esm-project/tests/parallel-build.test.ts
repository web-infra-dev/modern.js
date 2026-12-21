import path from 'node:path';
import { fs as fse } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';
import { expectHomeData, openServerRenderedHome, withBrowser } from './browser';

const sourceAppDir = path.resolve(__dirname, '..');

// Building the home page loads a BFF module which imports a TS service by alias.
test('serves SSR and BFF from a parallel build of the pure ESM app', async () => {
  const { appDir } = await createIsolatedTestApp(sourceAppDir, {
    prefix: '.pure-esm-parallel-build-',
  });
  const env = { TEST_DIST: 'dist-parallel', TEST_PARALLEL_BUILD: 'true' };
  try {
    const build = await modernBuild(appDir, [], { env });
    expect(build.code, build.stderr || build.stdout).toBe(0);
    const port = await getPort();
    const origin = `http://127.0.0.1:${port}`;
    const app = await modernServe(appDir, port, {
      env: { ...env, PORT: String(port), NODE_ENV: 'production' },
    });
    try {
      const info = await fetch(`${origin}/api/info`);
      expect(info.status).toBe(200);
      expect(await info.json()).toMatchObject({ user: 'modern.js', addRes: 3 });

      await withBrowser(async browser => {
        await openServerRenderedHome(browser, `${origin}/?name=build-visitor`);
        await expectHomeData(browser, origin, 'build-visitor');
      });
    } finally {
      await killApp(app);
    }
  } finally {
    await fse.remove(appDir);
  }
});
