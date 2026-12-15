import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fs as fse } from '@modern-js/utils';
import puppeteer from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
  runModernCommand,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
const dist = path.join(appDir, 'dist');
const outputRoot = path.join(dist, 'foo');
const entryHtml = 'html/index/index.html';

beforeEach(async () => {
  fs.rmSync(dist, { recursive: true, force: true });
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr || build.stdout).toBe(0);
});

async function visitHomepage(port: number) {
  const browser = await puppeteer.launch({ ...launchOptions, headless: true });
  try {
    const page = await browser.newPage();
    const response = await page.goto(`http://127.0.0.1:${port}/`);
    expect(response?.status()).toBe(200);
    const heading = await page.waitForSelector('h1', { visible: true });
    expect(await heading?.evaluate(el => el.innerText)).toBe(
      'Custom output home',
    );
    return await page.$$eval('script[src]', scripts =>
      scripts
        .map(script => new URL(script.src))
        .filter(url => url.origin === location.origin)
        .map(url => url.pathname),
    );
  } finally {
    await browser.close();
  }
}

function expectOnlyInOutputRoot(file: string) {
  expect(fs.existsSync(path.join(outputRoot, file)), file).toBe(true);
  expect(fs.existsSync(path.join(dist, file)), file).toBe(false);
}

test('previews the production build from the absolute output root', async () => {
  expectOnlyInOutputRoot('modern.config.json');
  expectOnlyInOutputRoot(entryHtml);

  const port = await getPort();
  const server = await modernServe(appDir, port);
  try {
    const scripts = await visitHomepage(port);
    expect(scripts.length).toBeGreaterThan(0);
    for (const file of scripts) expectOnlyInOutputRoot(file);
  } finally {
    if (server) await killApp(server);
  }
});

test('deploys the absolute output root as a standalone Node app', async () => {
  // A previous release in the default location must not become the deployed home.
  await fse.outputFile(path.join(dist, entryHtml), '<h1>Previous release</h1>');
  const deploy = await runModernCommand(['deploy', '--skip-build'], {
    cwd: appDir,
    env: { MODERNJS_DEPLOY: 'node', NODE_ENV: 'production' },
    stderr: true,
  });
  expect(deploy.code, deploy.stderr || deploy.stdout).toBe(0);

  const hostDir = await fse.mkdtemp(
    path.join(os.tmpdir(), 'modern-node-deploy-'),
  );
  try {
    const site = path.join(hostDir, 'site');
    await fse.move(path.join(appDir, '.output'), site);
    await fse.remove(dist);

    const port = await getPort();
    // Do not let pnpm's NODE_PATH supply dependencies missing from the package.
    const server = spawn(
      process.execPath,
      ['--no-global-search-paths', 'site/index.js'],
      {
        cwd: hostDir,
        env: { ...process.env, PORT: String(port), NODE_ENV: 'production' },
        stdio: 'inherit',
      },
    );
    const exited = once(server, 'exit');
    try {
      await Promise.race([
        exited.then(([code, signal]) => {
          throw new Error(
            `Deployed server exited before serving the home page: ${code ?? signal}`,
          );
        }),
        expect
          .poll(
            async () => {
              const response = await fetch(`http://127.0.0.1:${port}/`, {
                method: 'HEAD',
              });
              return response.status;
            },
            { timeout: 10_000 },
          )
          .toBe(200),
      ]);
      await visitHomepage(port);
    } finally {
      if (server.kill()) await exited;
    }
  } finally {
    await fse.remove(hostDir);
  }
});
