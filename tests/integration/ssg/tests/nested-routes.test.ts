import { readdir } from 'node:fs/promises';
import path, { join } from 'path';
import { fs } from '@modern-js/utils';
import puppeteer, { type LaunchOptions, type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
  runModernCommandDev,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 1000 * 60 * 3, hookTimeout: 1000 * 60 * 3 });

const fixtureDir = path.resolve(__dirname, '../fixtures');
const appDir = join(fixtureDir, 'nested-routes');

const visibleBody = (page: Page) =>
  page.evaluate(() => document.body.innerText.trim().replace(/\s+/g, ' '));

async function withStaticPage(visit: (page: Page) => Promise<void>) {
  const browser = await puppeteer.launch(launchOptions as LaunchOptions);
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await visit(page);
  } finally {
    await browser.close();
  }
}

describe('SSG by entry', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let build: Awaited<ReturnType<typeof modernBuild>>;
  let distDir: string;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(appDir);
    distDir = join(fixture.appDir, 'dist');
    build = await modernBuild(fixture.appDir);
    expect(build.code, build.stdout + build.stderr).toBe(0);
  });

  afterAll(async () => {
    await fixture?.cleanup();
  });

  test('publishes the configured nested pages with their own first-screen data', async () => {
    const port = await getPort();
    const server = await modernServe(fixture.appDir, port);
    try {
      await withStaticPage(async staticPage => {
        const livePage = await staticPage.browser().newPage();
        for (const [url, text] of [
          ['/', 'Hello, Home'],
          ['/user', 'Hello, User'],
          ['/user/1', 'User 1: John Doe User ID: 1'],
        ]) {
          await staticPage.setContent(
            await fs.readFile(
              join(distDir, 'html/index', url, 'index.html'),
              'utf8',
            ),
          );
          expect(await visibleBody(staticPage), url).toBe(text);
          const address = `http://localhost:${port}${url}`;
          expect((await staticPage.goto(address))?.status(), url).toBe(200);
          expect(await visibleBody(staticPage), url).toBe(text);
          await livePage.goto(address);
          expect(await visibleBody(livePage), url).toBe(text);
        }
      });
    } finally {
      await killApp(server);
    }
  });

  test('matches static paths exactly and preserves the query on redirects', async () => {
    const port = await getPort();
    const origin = `http://localhost:${port}`;
    const server = await modernServe(fixture.appDir, port);
    try {
      for (const [url, content] of [
        ['/user', 'Hello, User'],
        ['/user/1', 'User 1: John Doe'],
      ]) {
        const response = await fetch(origin + url);
        expect(response.status, url).toBe(200);
        expect(await response.text(), url).toContain(`>${content}<`);
      }
      const redirect = await fetch(`${origin}/user/?preview=1`, {
        redirect: 'manual',
      });
      expect(redirect.status).toBe(308);
      expect(new URL(redirect.headers.get('location')!, origin).href).toBe(
        `${origin}/user?preview=1`,
      );
      // The root is also static, so it cannot serve as a CSR fallback.
      const unknown = await fetch(`${origin}/user/2`);
      expect(unknown.status).toBe(404);
      expect(await unknown.text()).not.toContain('>Hello, User<');
    } finally {
      await killApp(server);
    }
  });

  test('does not publish a loader 404 and still serves a valid sibling', async () => {
    const port = await getPort();
    const server = await modernServe(fixture.appDir, port);
    try {
      const user = await fetch(`http://localhost:${port}/user/1`);
      expect(user.status).toBe(200);
      expect(await user.text()).toContain('>User 1: John Doe<');
      const missing = await fetch(`http://localhost:${port}/user/missing`);
      expect(missing.status).toBe(404);
      // A registered static path redirects its trailing slash even if its HTML is missing.
      const slash = await fetch(`http://localhost:${port}/user/missing/`, {
        redirect: 'manual',
      });
      expect(slash.status).toBe(404);
      expect(
        await fs.pathExists(
          join(distDir, 'html/index/user/missing/index.html'),
        ),
      ).toBe(false);
      expect(build.stdout + build.stderr).toMatch(
        /\/user\/missing[^\n]*\b404\b/,
      );
    } finally {
      await killApp(server);
    }
  });
});

describe('route-level ssgParams', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let paramsDistDir: string;
  let callsFile: string;
  let rendersFile: string;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(appDir);
    paramsDistDir = join(fixture.appDir, 'dist-ssg');
    callsFile = join(fixture.appDir, 'calls.txt');
    rendersFile = join(fixture.appDir, 'rendered-paths.txt');
  });

  afterAll(async () => {
    await fixture?.cleanup();
  });

  const paramsEnv = (scenario: string) => ({
    SSG_PARAMS_SCENARIO: scenario,
    SSG_PARAMS_CALLS: callsFile,
    SSG_RENDERED_PATHS: rendersFile,
  });

  const buildParams = async (scenario: string) => {
    await Promise.all(
      [callsFile, rendersFile, paramsDistDir].map(file => fs.remove(file)),
    );
    return modernBuild(
      fixture.appDir,
      ['--config', 'modern.params.config.ts'],
      { env: paramsEnv(scenario) },
    );
  };

  const withParamsServer = async (
    scenario: string,
    visit: (origin: string) => Promise<void>,
  ) => {
    const port = await getPort();
    const app = await runModernCommandDev(
      ['serve', '--config', 'modern.params.config.ts'],
      undefined,
      {
        cwd: fixture.appDir,
        modernServe: true,
        env: { NODE_ENV: 'production', PORT: port, ...paramsEnv(scenario) },
      },
    );
    try {
      await visit(`http://localhost:${port}`);
    } finally {
      await killApp(app);
    }
  };

  test('publishes only the pages enumerated by route params and ordinary static pages', async () => {
    const build = await buildParams('automatic');
    expect(build.code, build.stdout + build.stderr).toBe(0);
    const pages = [
      ['', 'Static home'],
      ['about', 'About this site'],
      ['blog/en/hello', 'en: hello'],
      ['blog/en/release.v1', 'en: release.v1'],
      ['optional', 'Category: all'],
      ['optional/news', 'Category: news'],
      ['files/guides/hello-world', 'File: guides/hello-world'],
    ];
    const root = join(paramsDistDir, 'html/index');
    const htmlFiles = (await readdir(root, { recursive: true })).filter(file =>
      file.endsWith('.html'),
    );
    const rendered = (await fs.readFile(rendersFile, 'utf8'))
      .trim()
      .split('\n')
      .sort();
    expect(rendered).toEqual([
      '/prefix/blog/en/hello',
      '/prefix/blog/en/release.v1',
      '/prefix/optional',
      '/prefix/optional/news',
    ]);
    await withStaticPage(async page => {
      await withParamsServer('automatic', async origin => {
        for (const [route, text] of pages) {
          await page.setContent(
            await fs.readFile(join(root, route, 'index.html'), 'utf8'),
          );
          expect(await visibleBody(page), route).toBe(text);
          const url = route ? `/prefix/${route}` : '/prefix';
          expect((await page.goto(origin + url))?.status(), url).toBe(200);
          expect(await visibleBody(page), url).toBe(text);
        }
        for (const route of [
          'blog/en/scheduled',
          'blog/en/not-generated',
          'empty/missing',
          'excluded',
          'files/guides/missing',
        ]) {
          expect((await fetch(`${origin}/prefix/${route}`)).status, route).toBe(
            404,
          );
        }
      });
    });
    expect(new Set(htmlFiles)).toEqual(
      new Set(pages.map(([route]) => join(route, 'index.html'))),
    );
  });

  test('keeps the parameter generator and its dependencies on the build server', async () => {
    const build = await buildParams('automatic');
    expect(build.code, build.stdout + build.stderr).toBe(0);
    const buildCalls = (await fs.pathExists(callsFile))
      ? await fs.readFile(callsFile, 'utf8')
      : '';
    const root = join(paramsDistDir, 'static');
    const scripts = (await readdir(root, { recursive: true })).filter(file =>
      file.endsWith('.js'),
    );
    expect(scripts.length).toBeGreaterThan(0);
    for (const file of scripts) {
      const js = await fs.readFile(join(root, file), 'utf8');
      expect(js.includes('SSG_PARAMS_SERVER_ONLY'), file).toBe(false);
      expect(js.includes('node:fs'), file).toBe(false);
    }
    await withParamsServer('automatic', async origin => {
      const res = await fetch(`${origin}/prefix/blog/en/hello`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('>en: hello<');
    });
    expect(buildCalls).toBe('SSG_PARAMS_SERVER_ONLY\n');
    expect(await fs.readFile(callsFile, 'utf8')).toBe(buildCalls);
  });

  test('combines explicit and generated paths, with explicit options taking priority', async () => {
    const build = await buildParams('explicit');
    expect(build.code, build.stdout + build.stderr).toBe(0);
    expect(await fs.readFile(callsFile, 'utf8')).toBe(
      'SSG_PARAMS_SERVER_ONLY\n',
    );
    await withParamsServer('explicit', async origin => {
      for (const [url, content] of [
        ['/about', 'About this site'],
        ['/blog/en/explicit', 'Explicit route'],
        ['/blog/en/hello', 'en: hello (preview)'],
        ['/blog/en/release.v1', 'en: release.v1'],
      ]) {
        const res = await fetch(`${origin}/prefix${url}`);
        expect(res.status, url).toBe(200);
        expect(await res.text(), url).toContain(`>${content}<`);
      }
    });
    expect(
      await fs.readFile(join(paramsDistDir, 'custom/hello.html'), 'utf8'),
    ).toContain('>en: hello (preview)<');
    expect(
      await fs.pathExists(
        join(paramsDistDir, 'html/index/blog/en/hello/index.html'),
      ),
    ).toBe(false);
    // The ordinary home is still a deployable CSR shell, not a prerendered page.
    expect(
      await fs.readFile(join(paramsDistDir, 'html/index/index.html'), 'utf8'),
    ).not.toContain('>Static home<');
    expect(
      (await fs.readFile(rendersFile, 'utf8'))
        .trim()
        .split('\n')
        .filter(url => url.replace(/\/$/, '') === '/prefix/blog/en/hello'),
    ).toHaveLength(1);
  });

  test('prerenders multiple entries with global SSG enabled', async () => {
    const build = await buildParams('multi-entry');
    expect(build.code, build.stdout + build.stderr).toBe(0);
    await withStaticPage(async page => {
      await withParamsServer('multi-entry', async origin => {
        for (const [url, file, content] of [
          [
            '/prefix/blog/en/hello',
            'html/index/blog/en/hello/index.html',
            'en: hello',
          ],
          [
            '/prefix/secondary/start',
            'html/secondary/start/index.html',
            'Secondary: start',
          ],
        ]) {
          expect((await page.goto(origin + url))?.status(), url).toBe(200);
          expect(await visibleBody(page), url).toBe(content);
          await page.setContent(
            await fs.readFile(join(paramsDistDir, file), 'utf8'),
          );
          expect(await visibleBody(page), file).toBe(content);
        }
      });
    });
  });

  test('disabling SSG does not execute parameter generators', async () => {
    const result = await buildParams('disabled');
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const renderedAtBuild = await fs.pathExists(rendersFile);
    await withParamsServer('disabled', async origin => {
      const article = await fetch(`${origin}/prefix/blog/en/hello`);
      expect(article.status).toBe(200);
      expect(await article.text()).toContain('>en: hello<');
    });
    expect(await fs.pathExists(callsFile)).toBe(false);
    expect(renderedAtBuild).toBe(false);
    expect(await fs.readFile(rendersFile, 'utf8')).toBe(
      '/prefix/blog/en/hello\n',
    );
    const htmlFiles = (
      await readdir(paramsDistDir, { recursive: true })
    ).filter(file => file.endsWith('.html'));
    expect(htmlFiles).toEqual([join('html', 'index', 'index.html')]);
    await withStaticPage(async page => {
      await page.setContent(
        await fs.readFile(join(paramsDistDir, htmlFiles[0]), 'utf8'),
      );
      expect(await visibleBody(page)).toBe('');
    });
  });

  test.each([
    ['invalid', 'array of parameter objects'],
    ['encoded-path', 'path segments must use only ASCII letters'],
    ['throws', 'CMS unavailable during ssgParams'],
  ])(
    'reports the route and reason when the %s parameter generator fails',
    async (scenario, reason) => {
      const result = await buildParams(scenario);
      expect(result.code).not.toBe(0);
      const diagnostic = result.stdout + result.stderr;
      expect(diagnostic).toContain('ssgParams');
      expect(diagnostic).toContain('/blog/:language/:slug');
      expect(diagnostic).toContain(reason);
    },
  );
});
