import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fs as fse } from '@modern-js/utils';
import puppeteer from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  runModernCommand,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const appDir = path.resolve(__dirname, '../');

async function expectBffResponse(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('x-id')).toBe('1');
  expect(await response.json()).toEqual({ message: 'Hello Modern.js' });
}

function scriptPaths(html: string, pageUrl: string) {
  const page = new URL(pageUrl);
  return [...html.matchAll(/<script\b[^>]*\ssrc\s*=\s*["']([^"']+)["']/gi)]
    .map(([, src]) => new URL(src, page))
    .filter(url => url.origin === page.origin)
    .map(url => url.pathname);
}

async function checkStaticCacheControl(host: string, outputDirectory: string) {
  const page = await fetch(`${host}/one`);
  expect(page.status).toBe(200);
  expect(page.headers.get('cache-control')).toBeNull();
  const script = scriptPaths(await page.text(), page.url).find(url =>
    /[.-][0-9a-f]{8,}\.js$/i.test(url),
  );
  expect(script, 'the delivered page references a hashed script').toBeDefined();
  for (const [url, file, cacheControl] of [
    [script!, script!.slice(1), 'public, max-age=86400'],
    ['/robots.txt', 'public/robots.txt', 'public, max-age=300'],
  ]) {
    const body = await fse.readFile(path.join(outputDirectory, file));
    const response = await fetch(host + url);
    expect(response.status, url).toBe(200);
    expect(response.headers.get('cache-control'), url).toBe(cacheControl);
    expect(Buffer.from(await response.arrayBuffer()), url).toEqual(body);
    const etag = response.headers.get('etag');
    expect(etag, url).toBeTruthy();

    const unchanged = await fetch(host + url, {
      headers: { 'If-None-Match': etag! },
    });
    expect(unchanged.status, url).toBe(304);
    expect(await unchanged.text(), url).toBe('');

    const changed = await fetch(host + url, {
      headers: { 'If-None-Match': '"other-version"' },
    });
    expect(changed.status, url).toBe(200);
    expect(Buffer.from(await changed.arrayBuffer()), url).toEqual(body);
  }
}

// `fetch` decodes compressed bodies, so read the bytes as sent.
function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {},
) {
  return new Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
  }>((resolve, reject) => {
    http
      .request(url, options, res => {
        const chunks: Buffer[] = [];
        res
          .on('data', chunk => chunks.push(chunk))
          .on('end', () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          )
          .on('error', reject);
      })
      .on('error', reject)
      .end();
  });
}

function decode(encoding: string | undefined, body: Buffer) {
  if (encoding === 'br') {
    return zlib.brotliDecompressSync(body);
  }
  return encoding === 'gzip' ? zlib.gunzipSync(body) : body;
}

function varyNames(headers: http.IncomingHttpHeaders) {
  return (headers.vary ?? '')
    .split(',')
    .map(name => name.trim().toLowerCase())
    .filter(Boolean);
}

async function checkCompression(host: string, outputDirectory: string) {
  const page = await rawRequest(`${host}/one`, {
    headers: { 'Accept-Encoding': 'br, gzip' },
  });
  expect(page.status).toBe(200);
  expect(page.headers['content-encoding']).toBeUndefined();
  expect(varyNames(page.headers)).not.toContain('accept-encoding');
  // Large enough to be compressed if it were a static file.
  expect(page.body.byteLength).toBeGreaterThan(1024);

  const scripts = await Promise.all(
    scriptPaths(page.body.toString(), `${host}/one`).map(async url => ({
      url,
      content: await fse.readFile(path.join(outputDirectory, url)),
    })),
  );
  const [script] = scripts.sort(
    (a, b) => b.content.byteLength - a.content.byteLength,
  );
  expect(script?.content.byteLength).toBeGreaterThan(1024);
  const url = host + script.url;

  for (const [acceptEncoding, encoding] of [
    ['br', 'br'],
    ['gzip', 'gzip'],
    ['identity', undefined],
    // In the order of `server.compress.encodings`.
    ['br, gzip', 'gzip'],
  ]) {
    const headers = { 'Accept-Encoding': acceptEncoding! };
    const res = await rawRequest(url, { headers });
    expect(res.status, acceptEncoding).toBe(200);
    expect(res.headers['content-encoding'], acceptEncoding).toBe(encoding);
    expect(varyNames(res.headers), acceptEncoding).toContain('accept-encoding');
    expect(decode(encoding, res.body), acceptEncoding).toEqual(script.content);

    const head = await rawRequest(url, { method: 'HEAD', headers });
    expect(head.status, acceptEncoding).toBe(200);
    expect(varyNames(head.headers), acceptEncoding).toContain(
      'accept-encoding',
    );

    const notModified = await rawRequest(url, {
      headers: { ...headers, 'If-None-Match': res.headers.etag! },
    });
    expect(notModified.status, acceptEncoding).toBe(304);
    expect(varyNames(notModified.headers), acceptEncoding).toContain(
      'accept-encoding',
    );
  }
}

type VercelRoute = {
  src?: string;
  dest?: string;
  continue?: boolean;
  handle?: string;
  headers?: Record<string, string>;
};

async function readVercelOutput() {
  const root = path.join(appDir, '.vercel/output');
  const { version, routes } = (await fse.readJson(
    path.join(root, 'config.json'),
  )) as {
    version: number;
    routes: VercelRoute[];
  };
  expect(version).toBe(3);
  return { root, routes, publishDir: path.join(root, 'static') };
}

// Interpret only the Build Output API rules exercised by these requests.
async function resolveVercelRequest(
  publishDir: string,
  routes: VercelRoute[],
  url: string,
) {
  const headers = new Headers();
  for (const rule of routes) {
    if (rule.handle) {
      expect(rule, url).toEqual({ handle: 'filesystem' });
      if (await fse.pathExists(path.join(publishDir, url))) {
        return { kind: 'file', destination: url, headers };
      }
    }
    if (rule.src && new RegExp(`^(?:${rule.src})$`).test(url)) {
      const supportedKeys = ['src', 'dest', 'headers', 'continue'];
      expect(
        Object.keys(rule).filter(key => !supportedKeys.includes(key)),
        url,
      ).toEqual([]);
      for (const [name, value] of Object.entries(rule.headers ?? {})) {
        headers.set(name, value);
      }
      if (!rule.continue)
        return { kind: 'rewrite', destination: rule.dest, headers };
    }
  }
  throw new Error(`No Vercel deployment route matched ${url}`);
}

async function readNetlifyRedirects(publishDir: string) {
  const redirects = await fse.readFile(
    path.join(publishDir, '_redirects'),
    'utf8',
  );
  return redirects.split(/\r?\n/).flatMap(line => {
    const text = line.trim();
    if (!text || text.startsWith('#')) return [];
    const [source, destination, status, ...conditions] = text.split(/\s+/);
    // The generated rules use literal paths or a trailing splat.
    expect(source, text).toMatch(/^\/[^:*?#]*\*?$/);
    return [{ source, destination, status, conditions }];
  });
}

type NetlifyRoutes = Awaited<ReturnType<typeof readNetlifyRedirects>>;

function matchesNetlifyPath(source: string, url: string) {
  return source.endsWith('*')
    ? url.startsWith(source.slice(0, -1))
    : source === url;
}

function netlifyRewrite(routes: NetlifyRoutes, url: string) {
  const route = routes.find(({ source }) => matchesNetlifyPath(source, url));
  expect(route?.status, url).toBe('200');
  expect(route?.conditions, url).toEqual([]);
  return route!.destination;
}

async function expectNetlifyPublishedScript(
  publishDir: string,
  routes: NetlifyRoutes,
  script: string,
) {
  // An existing publish file wins unless a rule forces a rewrite or redirect.
  const forced = routes.filter(
    ({ source, status }) =>
      status?.endsWith('!') && matchesNetlifyPath(source, script),
  );
  expect(forced, script).toEqual([]);
  await expectPublishedScript(publishDir, script);
}

const entryDeepLinks = [
  ['/one/user', 'one'],
  ['/two/settings/profile', 'two'],
] as const;

async function publishedPageScripts(
  publishDir: string,
  page: string,
  url: string,
  entry: string,
) {
  const html = await fse.readFile(path.join(publishDir, page), 'utf8');
  expect(html, url).toContain(`<title>Deploy site: ${entry}</title>`);
  const scripts = scriptPaths(
    html,
    new URL(url, 'https://deploy.example').href,
  );
  expect(scripts.length, url).toBeGreaterThan(0);
  return scripts;
}

async function expectPublishedScript(publishDir: string, script: string) {
  const body = await fse.readFile(path.join(publishDir, script), 'utf8');
  expect(body.trim().length, script).toBeGreaterThan(0);
  expect(body, script).not.toMatch(/^\s*<(?:!doctype|html)/i);
}

async function expectRenderedHomepage(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/html\b/i);
  const html = await response.text();
  expect(html).toContain('<div id="item">Hello Modern.js</div>');
  return html;
}

type Mode = 'csr' | 'server' | 'ssr';
type Target = 'node' | 'vercel' | 'netlify' | 'ghPages';

async function cleanOutputs() {
  await Promise.all(
    ['dist', 'dist-netlify', '.output', '.vercel', '.netlify'].map(dir =>
      fse.remove(path.join(appDir, dir)),
    ),
  );
}

async function deploy(mode: Mode, target: Target, publishDirectory?: string) {
  const rebuild = mode === 'ssr' || publishDirectory !== undefined;
  const result = await runModernCommand(
    ['deploy', ...(rebuild ? [] : ['--skip-build'])],
    {
      cwd: appDir,
      stderr: true,
      env: {
        NODE_ENV: 'production',
        DEPLOY_MODE: mode,
        MODERNJS_DEPLOY: target,
        TEST_DIST: publishDirectory,
      },
    },
  );
  expect(result.code, result.stderr || result.stdout).toBe(0);
}

function withStandaloneNodeOutput(
  visit: (host: string, deployDirectory: string) => Promise<void>,
) {
  return withDeploymentServer(
    path.join(appDir, '.output'),
    ['index.js'],
    visit,
  );
}

async function withDeploymentServer(
  outputDirectory: string,
  args: string[],
  visit: (host: string, deployDirectory: string) => Promise<void>,
) {
  const deployDirectory = await fse.mkdtemp(
    path.join(os.tmpdir(), 'modern-deploy-'),
  );
  try {
    await fse.copy(outputDirectory, deployDirectory);
    const port = await getPort();
    const host = `http://127.0.0.1:${port}`;
    const app = spawn(process.execPath, ['--no-global-search-paths', ...args], {
      cwd: deployDirectory,
      env: { ...process.env, NODE_ENV: 'production', PORT: String(port) },
      stdio: 'inherit',
    });
    const exited = once(app, 'close');
    try {
      await Promise.race([
        exited.then(([code, signal]) => {
          throw new Error(
            `Deployment exited before serving HTTP (${signal ?? code})`,
          );
        }),
        expect
          .poll(
            async () => {
              try {
                await fetch(`${host}/one`, {
                  method: 'HEAD',
                  signal: AbortSignal.timeout(1_000),
                });
                return true;
              } catch {
                return false;
              }
            },
            { timeout: 10_000 },
          )
          .toBe(true),
      ]);
      await visit(host, deployDirectory);
    } finally {
      if (app.pid && app.exitCode === null && app.signalCode === null) {
        await killApp(app, true);
      }
      await exited.catch(() => {});
    }
  } finally {
    await fse.remove(deployDirectory);
  }
}

describe.sequential('deploy csr', () => {
  beforeAll(async () => {
    await cleanOutputs();
    const build = await modernBuild(appDir, [], {
      env: { DEPLOY_MODE: 'csr' },
    });
    expect(build.code, build.stderr || build.stdout).toBe(0);
  });

  afterAll(cleanOutputs);

  test('serves multi-entry CSR from a standalone Node deployment', async () => {
    await deploy('csr', 'node');
    await withStandaloneNodeOutput(async host => {
      const browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      try {
        const page = await browser.newPage();
        for (const [url, selector, text] of [
          ['/one', '#item', 'Hello Modern.js'],
          ['/two', '#item', 'Hello from entry two'],
          ['/one/user', '#home-btn', 'To Home Page'],
        ]) {
          const response = await page.goto(host + url);
          expect(response?.status(), url).toBe(200);
          const content = await page.waitForSelector(selector, {
            visible: true,
          });
          expect(await content?.evaluate(el => el.textContent), url).toBe(text);
        }
        const api = await fetch(`${host}/api/context`);
        expect(api.status).toBe(404);
      } finally {
        await browser.close();
      }
    });
  });

  test('publishes Vercel CSR deep links for the correct entries', async () => {
    await deploy('csr', 'vercel');
    const { root, routes, publishDir } = await readVercelOutput();
    for (const [url, entry] of entryDeepLinks) {
      const page = await resolveVercelRequest(publishDir, routes, url);
      expect(page.kind, url).toBe('rewrite');
      expect(page.destination, url).toBeDefined();
      expect(page.headers.get('cache-control'), url).toBe('s-maxage=0');
      for (const script of await publishedPageScripts(
        publishDir,
        page.destination!,
        url,
        entry,
      )) {
        const asset = await resolveVercelRequest(publishDir, routes, script);
        expect(asset.kind, script).toBe('file');
        expect(asset.headers.get('cache-control'), script).toBe(
          's-maxage=31536000, immutable',
        );
        await expectPublishedScript(publishDir, script);
      }
    }
    expect(await fse.pathExists(path.join(root, 'functions'))).toBe(false);
  });

  test('publishes Netlify CSR deep links for the correct entries', async () => {
    await deploy('csr', 'netlify');
    const publishDir = path.join(appDir, 'dist');
    const routes = await readNetlifyRedirects(publishDir);
    for (const [url, entry] of entryDeepLinks) {
      const destination = netlifyRewrite(routes, url);
      for (const script of await publishedPageScripts(
        publishDir,
        destination,
        url,
        entry,
      )) {
        await expectNetlifyPublishedScript(publishDir, routes, script);
      }
    }
    expect(await fse.pathExists(path.join(appDir, '.netlify/functions'))).toBe(
      false,
    );
  });
});

describe.sequential('deploy server', () => {
  beforeAll(async () => {
    await cleanOutputs();
    const build = await modernBuild(appDir, [], {
      env: { DEPLOY_MODE: 'server' },
    });
    expect(build.code, build.stderr || build.stdout).toBe(0);
  });

  afterAll(cleanOutputs);

  test('serves SSR navigation and BFF from a standalone Node deployment', async () => {
    await deploy('server', 'node');
    await withStandaloneNodeOutput(async host => {
      await expectBffResponse(await fetch(`${host}/api/context`));
      const browser = await puppeteer.launch({
        ...launchOptions,
        headless: true,
      });
      try {
        const ssr = await browser.newPage();
        await ssr.setJavaScriptEnabled(false);
        const document = await ssr.goto(`${host}/one`);
        expect(document?.status()).toBe(200);
        expect(await ssr.$eval('#item', el => el.textContent)).toBe(
          'Hello Modern.js',
        );

        const page = await browser.newPage();
        const entry = await page.goto(`${host}/one/user`);
        expect(entry?.status()).toBe(200);
        const home = await page.waitForSelector('#home-btn', { visible: true });
        const destination = new URL(`${host}/one?name=modernjs`);
        const [data] = await Promise.all([
          page.waitForResponse(response => {
            const url = new URL(response.url());
            return (
              url.origin === destination.origin &&
              url.pathname === destination.pathname &&
              url.searchParams.get('name') ===
                destination.searchParams.get('name')
            );
          }),
          home!.click(),
        ]);
        expect(data.request().resourceType()).toBe('fetch');
        expect(data.status()).toBe(200);
        expect(data.headers()['content-type']).not.toMatch(/text\/html/i);
        const greeting = await page.waitForSelector('#item', { visible: true });
        expect(await greeting?.evaluate(el => el.textContent)).toBe(
          'Hello modernjs',
        );
        expect(page.url()).toBe(destination.href);
      } finally {
        await browser.close();
      }
    });
  });

  test('preserves static cache control in the deployed Node server', async () => {
    await deploy('server', 'node');
    await withStandaloneNodeOutput(async (host, deployDirectory) => {
      await checkStaticCacheControl(host, deployDirectory);
      // Shares this deployment instead of building the app again.
      await checkCompression(host, deployDirectory);
    });
  });
});

const loadPackagedFunction = `
  const path = require('node:path');
  const { realpathSync } = require('node:fs');
  const entry = process.argv[1];
  if (path.isAbsolute(entry)) throw new Error('Expected a relative function entry');
  const resolved = realpathSync(entry);
  const relative = path.relative(realpathSync('.'), resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Function entry resolves outside the deployment package');
  }
  const packagedFunction = require(resolved);
`;

describe.sequential('deploy platform functions', () => {
  beforeAll(cleanOutputs);
  afterAll(cleanOutputs);

  test('routes Vercel SSR pages to the packaged function', async () => {
    await deploy('ssr', 'vercel');
    const url = '/one';
    const { root, routes, publishDir } = await readVercelOutput();
    const page = await resolveVercelRequest(publishDir, routes, url);
    expect(page.kind, url).toBe('rewrite');
    expect(page.destination, url).toBeDefined();
    const functionDirectory = path.join(
      root,
      'functions',
      `${page.destination}.func`,
    );
    const { handler, launcherType, runtime } = await fse.readJson(
      path.join(functionDirectory, '.vc-config.json'),
    );
    expect(launcherType).toBe('Nodejs');
    expect(runtime).toBe(`nodejs${process.versions.node.split('.')[0]}.x`);
    expect(typeof handler).toBe('string');

    // Vercel calls a Node HTTP handler. Run the declared entry out of the workspace.
    const serve = `${loadPackagedFunction}
      require('node:http').createServer(packagedFunction).listen(Number(process.env.PORT), '127.0.0.1');
    `;
    await withDeploymentServer(
      functionDirectory,
      ['-e', serve, handler],
      async host => {
        const response = await fetch(host + url);
        const html = await expectRenderedHomepage(response);
        const scripts = scriptPaths(html, response.url);
        expect(scripts.length).toBeGreaterThan(0);
        for (const script of scripts) {
          const asset = await resolveVercelRequest(publishDir, routes, script);
          expect(asset.kind, script).toBe('file');
          await expectPublishedScript(publishDir, script);
        }
      },
    );
  });

  test('publishes Netlify SSR and BFF through a standalone function', async () => {
    const publishDirectory = 'dist-netlify';
    await deploy('server', 'netlify', publishDirectory);
    const publishDir = path.join(appDir, publishDirectory);
    const routes = await readNetlifyRedirects(publishDir);
    const page = '/one';
    const api = '/api/context';
    const destination = netlifyRewrite(routes, page);
    expect(netlifyRewrite(routes, api)).toBe(destination);
    const functionPrefix = '/.netlify/functions/';
    expect(destination).toMatch(/^\/\.netlify\/functions\/[^/]+$/);
    const entry = `${destination.slice(functionPrefix.length)}.js`;
    for (const privatePath of ['.netlify', 'api', 'bundles', 'node_modules']) {
      expect(
        await fse.pathExists(path.join(publishDir, privatePath)),
        privatePath,
      ).toBe(false);
    }

    // Netlify passes a Web Request to the function's default export.
    const serve = `${loadPackagedFunction}
      const handler = packagedFunction.default;
      require('node:http').createServer(async (req, res) => {
        try {
          const response = await handler(new Request(new URL(req.url, 'http://' + req.headers.host), {
            method: req.method,
            headers: req.headers,
          }), {});
          const body = Buffer.from(await response.arrayBuffer());
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(body);
        } catch (error) {
          res.writeHead(500);
          res.end(String(error));
        }
      }).listen(Number(process.env.PORT), '127.0.0.1');
    `;
    await withDeploymentServer(
      path.join(appDir, '.netlify/functions'),
      ['-e', serve, entry],
      async host => {
        const response = await fetch(host + page);
        const html = await expectRenderedHomepage(response);
        const scripts = scriptPaths(html, response.url);
        expect(scripts.length).toBeGreaterThan(0);
        for (const script of scripts) {
          await expectNetlifyPublishedScript(publishDir, routes, script);
        }
        await expectBffResponse(await fetch(host + api));
      },
    );
  });
});
