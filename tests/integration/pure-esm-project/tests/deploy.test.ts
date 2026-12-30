import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execa, fs } from '@modern-js/utils';
import puppeteer, { type HTTPResponse } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '..');

async function expectLocalLinks(root: string, directory = root) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await fs.realpath(file);
      const relative = path.relative(root, target);
      expect(path.isAbsolute(relative), file).toBe(false);
      expect(relative.split(path.sep)[0], file).not.toBe('..');
    } else if (entry.isDirectory()) {
      await expectLocalLinks(root, file);
    }
  }
}

async function expectDeployedPages(origin: string) {
  const browser = await puppeteer.launch({ ...launchOptions, headless: true });
  try {
    const home = await browser.newPage();
    const userAgent = (await browser.userAgent()).replace(
      'HeadlessChrome/',
      'Chrome/',
    );
    await home.setUserAgent({ userAgent });
    const scriptResponses = new Map<string, HTTPResponse>();
    home.on('response', response => {
      if (response.request().resourceType() === 'script') {
        scriptResponses.set(response.url(), response);
      }
    });
    const documentResponse = await home.goto(`${origin}/?name=deployed-user`, {
      waitUntil: 'load',
      timeout: 30_000,
    });
    expect(documentResponse?.status()).toBe(200);
    expect(await documentResponse!.text()).toMatch(/<div[^>]*>User info:/);
    const directData = await home.waitForSelector('#data', {
      visible: true,
      timeout: 15_000,
    });
    expect(await directData!.evaluate(node => node.textContent)).toBe(
      'name: deployed-user, age: 18',
    );
    const scripts = await home.$$eval('script[src]', nodes =>
      nodes.map(node => node.src),
    );
    expect(scripts.length).toBeGreaterThan(0);
    await expect
      .poll(() => scripts.filter(url => !scriptResponses.has(url)), {
        timeout: 15_000,
      })
      .toEqual([]);
    for (const url of scripts) {
      expect(new URL(url).origin).toBe(origin);
      const script = scriptResponses.get(url);
      expect(script?.status(), url).toBe(200);
      expect(script?.headers()['content-type'], url).toMatch(
        /(?:java|ecma)script/i,
      );
      expect((await script!.text()).trim().length, url).toBeGreaterThan(0);
    }

    const page = await browser.newPage();
    await page.setUserAgent({ userAgent });
    const user = await page.goto(`${origin}/user`, {
      waitUntil: 'domcontentloaded',
      timeout: 15_000,
    });
    expect(user?.status()).toBe(200);
    const link = await page.waitForSelector('[data-ready="true"] a', {
      visible: true,
      timeout: 15_000,
    });
    const marker = await page.evaluate(() => {
      const value = crypto.randomUUID();
      document.documentElement.dataset.visit = value;
      return value;
    });
    const destination = new URL('/?name=modernjs', origin);
    const [dataResponse] = await Promise.all([
      page.waitForResponse(
        response => {
          const url = new URL(response.url());
          return (
            url.origin === destination.origin &&
            url.pathname === destination.pathname &&
            url.searchParams.get('name') === 'modernjs'
          );
        },
        { timeout: 15_000 },
      ),
      link!.click(),
    ]);
    expect(dataResponse.status()).toBe(200);
    expect(dataResponse.headers()['content-type']).not.toMatch(/text\/html/i);
    const data = await page.waitForSelector('#data', {
      visible: true,
      timeout: 15_000,
    });
    expect(await data!.evaluate(node => node.textContent)).toBe(
      'name: modernjs, age: 18',
    );
    expect(page.url()).toBe(destination.href);
    expect(await page.$eval('html', node => node.dataset.visit)).toBe(marker);
  } finally {
    await browser.close();
  }
}

async function expectBuiltApi(origin: string) {
  const api = await fetch(`${origin}/api/info`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(api.status).toBe(200);
  expect(api.headers.get('content-type')).toMatch(/application\/json/i);
  expect(await api.json(), 'deploy must reuse the original build').toEqual({
    company: 'bytedance',
    addRes: 3,
    url: '/api/info',
    user: 'modern.js',
  });
}

async function expectBundledSsrRuntime(deployed: string) {
  // Preserve #8875: the direct BFF dependency can hide a bare require in the
  // emitted SSR bundle even when the relocated deployment runs successfully.
  const bundles = path.join(deployed, 'bundles');
  const scripts = (await readdir(bundles, { recursive: true })).filter(file =>
    /\.(?:c?js|mjs)$/.test(file),
  );
  for (const file of scripts) {
    const content = await fs.readFile(path.join(bundles, file), 'utf-8');
    expect(content, file).not.toMatch(
      /require\(["']@modern-js\/server-runtime["']\)/,
    );
  }
}

async function expectStandaloneDeployment(deployed: string) {
  const port = await getPort();
  const origin = `http://127.0.0.1:${port}`;
  const app = spawn(
    process.execPath,
    ['--no-global-search-paths', 'index.js'],
    {
      cwd: deployed,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NODE_PATH: '',
        PORT: String(port),
      },
      stdio: 'inherit',
    },
  );
  const exited = once(app, 'close');
  try {
    await Promise.race([
      exited.then(([code, signal]) => {
        throw new Error(`Deployment exited early (${signal ?? code})`);
      }),
      expect
        .poll(
          async () => {
            try {
              const response = await fetch(`${origin}/user`, {
                method: 'HEAD',
                signal: AbortSignal.timeout(1_000),
              });
              return response.ok;
            } catch {
              return false;
            }
          },
          { timeout: 15_000 },
        )
        .toBe(true),
    ]);
    await expectDeployedPages(origin);
    await expectBuiltApi(origin);
    await expectBundledSsrRuntime(deployed);
  } finally {
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      await killApp(app, true);
    }
    await exited.catch(() => {});
  }
}

test('serves the previously built ESM app from a standalone Node deployment', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(sourceAppDir);
  const deployed = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-esm-node-'));
  try {
    const env = {
      TEST_DIST: 'dist-deploy',
      NODE_ENV: 'production',
      MODERNJS_DEPLOY: 'node',
    };
    const build = await modernBuild(appDir, [], { env });
    expect(build.code, build.stderr || build.stdout).toBe(0);

    await fs.writeFile(
      path.join(appDir, 'api/service/user.ts'),
      "export const getUser = () => ({ name: 'changed after build' });\n",
    );
    await execa('npm', ['run', 'deploy'], {
      cwd: appDir,
      env,
      stdio: 'inherit',
    });
    await cp(path.join(appDir, '.output'), deployed, {
      recursive: true,
      verbatimSymlinks: true,
    });
    await cleanup();
    expect(await fs.pathExists(appDir)).toBe(false);
    await expectLocalLinks(await fs.realpath(deployed));
    await expectStandaloneDeployment(deployed);
  } finally {
    await cleanup();
    await fs.remove(deployed);
  }
}, 120_000);
