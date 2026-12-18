import { readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fs as fse } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
  runContinuousTask,
  runModernCommand,
} from '../../../utils/modernTestUtils';
import {
  expectHomeData,
  expectHomeNavigation,
  openServerRenderedHome,
  withBrowser,
} from './browser';

const sourceAppDir = path.resolve(__dirname, '..');

async function checkDeploymentFiles(dir: string) {
  const root = await realpath(dir);
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await realpath(file);
      expect(
        target.startsWith(root + path.sep),
        `deployment link ${file} points to ${target}`,
      ).toBe(true);
    }
    // #8875: this fixture declares server-runtime itself, so a successful
    // startup alone cannot detect the old bare require in application bundles.
    if (
      entry.isFile() &&
      /\.(c?js|mjs)$/.test(entry.name) &&
      !path.relative(root, file).split(path.sep).includes('node_modules')
    ) {
      const content = await fse.readFile(file, 'utf-8');
      expect(content).not.toContain('require("@modern-js/server-runtime")');
      expect(content).not.toContain("require('@modern-js/server-runtime')");
    }
  }
}

async function checkPublishedApp(origin: string) {
  const api = await fetch(`${origin}/api/info`);
  expect(api.status).toBe(200);
  expect(await api.json()).toMatchObject({
    company: 'bytedance',
    addRes: 3,
    url: '/api/info',
    user: 'modern.js',
  });

  await withBrowser(async browser => {
    const shell = await openServerRenderedHome(
      browser,
      `${origin}/?name=deployed-visitor`,
    );
    const scripts = await shell.$$eval('script[src]', nodes => [
      ...new Set(nodes.map(node => node.src)),
    ]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(new URL(script).origin).toBe(origin);
      const asset = await fetch(script);
      expect(asset.status, script).toBe(200);
      expect(asset.headers.get('content-type'), script).toMatch(/javascript/i);
      const source = (await asset.text()).trim();
      expect(source.length, script).toBeGreaterThan(0);
      expect(source, script).not.toMatch(/^</);
    }
    await expectHomeData(browser, origin, 'deployed-visitor');
    await expectHomeNavigation(browser, origin);
  });
}

test('serves the pure ESM Node deployment outside the workspace', async () => {
  const { appDir } = await createIsolatedTestApp(sourceAppDir, {
    prefix: '.pure-esm-deploy-',
  });
  const release = await fse.mkdtemp(
    path.join(os.tmpdir(), 'pure-esm-release-'),
  );
  try {
    const env = { TEST_DIST: 'dist-deploy' };
    const build = await modernBuild(appDir, [], { env });
    expect(build.code, build.stderr || build.stdout).toBe(0);
    // A rebuild would now serve the changed user instead of the built one.
    await fse.writeFile(
      path.join(appDir, 'api/service/user.ts'),
      "export const getUser = () => ({ name: 'changed-after-build' });\n",
    );
    const deploy = await runModernCommand(['deploy', '--skip-build'], {
      cwd: appDir,
      env: { ...env, MODERNJS_DEPLOY: 'node' },
      stderr: true,
    });
    expect(deploy.code, deploy.stderr || deploy.stdout).toBe(0);

    const dir = path.join(release, 'app');
    await fse.move(path.join(appDir, '.output'), dir);
    await fse.remove(appDir);
    await checkDeploymentFiles(dir);
    const port = await getPort();
    const app = await runContinuousTask(
      ['--no-global-search-paths', 'index.js'],
      undefined,
      {
        cwd: dir,
        env: { NODE_ENV: 'production', PORT: String(port) },
        waitMessage: /Server is listening on/i,
      },
    );
    try {
      await checkPublishedApp(`http://127.0.0.1:${port}`);
    } finally {
      await killApp(app, true);
    }
  } finally {
    await Promise.all([fse.remove(appDir), fse.remove(release)]);
  }
});
