import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures/streaming');

type Report = {
  routeChunks?: (string | number)[];
  declarations: {
    file: string;
    line: number;
    request: string;
    stage: string;
    level: string[];
    chunks: { id: string | number; files: string[]; size: number }[];
  }[];
};

const stageLayoutSource = `import { Outlet, useLocation } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';
// 提及面板：multi-byte text before the stage marker in the source.
const loadMention = stagedImport.interaction(() => import('./Mention'));
export default function Layout() {
  const { pathname } = useLocation();
  return <div>{pathname === '/stages' && <input aria-label="Mention" id="mention-trigger" ref={loadMention.trigger} />}<Outlet /></div>;
}`;

const pageSource = `import { Suspense, lazy, useEffect, useState } from 'react';
import { Link } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';

const Critical = lazy(stagedImport.critical(() => import('./Critical')));
const loadVisible = stagedImport.visible(() => import('./Visible'));
// Declared after './Visible', named to sort before it.
const loadAside = stagedImport.visible(() => import('./Aside').then(module => module.default));
const loadIdle = stagedImport.idle(async () => {
  return await import('./Idle');
});
const loadReply = stagedImport.firstReply(() => import('./Reply'));
export default function Page() {
  const [ready, setReady] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <>
      <Suspense fallback="loading"><Critical /></Suspense>
      <Link id="about" aria-disabled={!hydrated} prefetch="intent" to="/about">about</Link>
      <button id="load" type="button" disabled={!hydrated} onClick={async () => {
        await Promise.all([loadVisible(), loadAside(), loadIdle(), loadReply()]);
        setReady(true);
      }}>Load catalog panels</button>
      {ready && <output>Catalog panels ready</output>}
    </>
  );
}
`;

const component = (name: string, css = false) =>
  `${css ? `import './${name}.css';\n` : ''}export default function ${name}() {
  return <div id="${name.toLowerCase()}">${name} component</div>;
}
`;

const writeApp = async (appDir: string) => {
  await copyFile(
    path.join(appDir, 'modern.resource-stages.config.ts'),
    path.join(appDir, 'modern.config.ts'),
  );
  const dir = path.join(appDir, 'src/routes/stages');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'page.tsx'), pageSource);
  for (const name of ['Aside', 'Idle', 'Reply']) {
    await writeFile(path.join(dir, `${name}.tsx`), component(name));
  }
  for (const name of ['Critical', 'Visible']) {
    await writeFile(path.join(dir, `${name}.tsx`), component(name, true));
    await writeFile(
      path.join(dir, `${name}.css`),
      `#${name.toLowerCase()} { color: red; }`,
    );
  }
  // Keep the panel out of the nested route's ordinary SSR stylesheet links:
  // this declaration is in the root, and only its trigger needs the panel.
  const root = path.dirname(dir);
  await writeFile(path.join(root, 'layout.tsx'), stageLayoutSource);
  await writeFile(path.join(root, 'Mention.css'), '#mention { color: red; }');
  await writeFile(
    path.join(root, 'Mention.tsx'),
    `document.documentElement.dataset.mentionModule = 'evaluated';\n${component('Mention', true)}`,
  );
};

const documentLinks = (html: string) =>
  [...html.matchAll(/<link\b[^>]*>/gi)].map(([tag]) =>
    Object.fromEntries(
      [...tag.matchAll(/\s([\w-]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)].map(
        ([, key, quoted, single, bare]) => [
          key.toLowerCase(),
          quoted ?? single ?? bare,
        ],
      ),
    ),
  );

const preloads = (html: string) =>
  documentLinks(html)
    .filter(link => link.rel === 'preload')
    .map(link => link.href);

const stagesRouteAsset = /\/stages\/page(?:\.[^/]+)?\.js$/;

describe.each(['stream', 'string', 'csr'] as const)(
  'resource stages (%s)',
  mode => {
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let app: ChildProcess | undefined;
    let port: number;
    let html: string;
    let report: Report;
    let browser: Browser;

    const declaration = (request: string) => {
      const entry = report.declarations.find(item => item.request === request);
      expect(
        entry,
        `Missing published declaration for ${request}`,
      ).toBeDefined();
      return entry!;
    };
    const jsFiles = (request: string) =>
      declaration(request).chunks.flatMap(chunk =>
        chunk.files.filter(file => file.endsWith('.js')),
      );
    const chunkIds = (request: string) =>
      declaration(request).chunks.map(chunk => String(chunk.id));

    beforeAll(async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      await writeApp(fixture.appDir);
      if (mode !== 'stream') {
        await rm(path.join(fixture.appDir, 'src/entry.server.tsx'));
      }
      port = await getPort();
      const env = {
        TEST_RESOURCE_RENDER_MODE: mode,
        TEST_RESOURCE_CHUNK_WITNESS: 'true',
      };
      const result = await modernBuild(fixture.appDir, [], { env });
      expect(result.code, result.stderr || result.stdout).toBe(0);
      app = await modernServe(fixture.appDir, port, {
        env: { ...env, PORT: String(port), NODE_ENV: 'production' },
      });
      const response = await fetch(`http://127.0.0.1:${port}/stages`);
      expect(response.status).toBe(200);
      html = await response.text();
      const reportFile = path.join(fixture.appDir, 'dist/resource-stages.json');
      report = existsSync(reportFile)
        ? JSON.parse(await readFile(reportFile, 'utf-8'))
        : { declarations: [] };
      browser = await puppeteer.launch(launchOptions as any);
    });

    afterAll(async () => {
      await browser?.close();
      if (app) {
        await killApp(app);
      }
      await fixture?.cleanup?.();
    });

    test('publishes stage declaration locations and emitted files', async () => {
      for (const [name, marker, stage] of [
        ['Critical', 'const Critical', 'critical'],
        ['Visible', 'const loadVisible', 'visible'],
        ['Aside', 'const loadAside', 'visible'],
        ['Idle', 'const loadIdle', 'idle'],
        ['Reply', 'const loadReply', 'firstReply'],
        ['Mention', 'const loadMention', 'interaction'],
      ]) {
        const resource = declaration(`./${name}`);
        const isEntry = name === 'Mention';
        const source = isEntry ? stageLayoutSource : pageSource;
        const expectedSource = path.join(
          'src',
          'routes',
          ...(isEntry ? ['layout.tsx'] : ['stages', 'page.tsx']),
        );
        expect(
          path.relative(
            fixture.appDir,
            path.resolve(fixture.appDir, resource.file),
          ),
        ).toBe(expectedSource);
        expect(resource.line).toBe(
          source.split('\n').findIndex(line => line.startsWith(marker)) + 1,
        );
        expect(resource.stage).toBe(stage);
        expect(resource.level).toEqual([
          isEntry ? 'entry:index' : 'route:stages/page',
        ]);
        expect(resource.chunks.length).toBeGreaterThan(0);
        for (const chunk of resource.chunks) {
          expect(chunk.files.length).toBeGreaterThan(0);
          let compressedSize = 0;
          for (const file of chunk.files) {
            const asset = new URL(file, 'http://localhost').pathname.slice(1);
            const released = await readFile(
              path.join(fixture.appDir, 'dist', asset),
            );
            expect(released.length).toBeGreaterThan(0);
            compressedSize += gzipSync(released).length;
          }
          expect(chunk.size).toBe(compressedSize);
        }
      }
    });

    test('preloads only resources for the matched route and never duplicates stylesheets', async () => {
      const origin = `http://127.0.0.1:${port}`;
      const pathname = (url: string) => new URL(url, origin).pathname;
      const tags = documentLinks(html).filter(link => link.href);
      const hints = tags.filter(link => link.rel === 'preload');
      const stylesheets = new Set(
        tags
          .filter(link => link.rel === 'stylesheet')
          .map(link => pathname(link.href)),
      );
      const stylesheetHints = hints
        .filter(link => link.as === 'style')
        .map(link => pathname(link.href));
      expect(new Set(stylesheetHints).size).toBe(stylesheetHints.length);
      expect(stylesheetHints.filter(href => stylesheets.has(href))).toEqual([]);

      const critical = declaration('./Critical')
        .chunks.flatMap(chunk => chunk.files)
        .map(pathname);
      const criticalScripts = critical.filter(file => file.endsWith('.js'));
      expect(criticalScripts.length).toBeGreaterThan(0);
      if (mode === 'csr') {
        expect(
          hints.filter(link => critical.includes(pathname(link.href))),
        ).toEqual([]);
      } else {
        for (const script of criticalScripts) {
          expect(
            hints.some(
              link => link.as === 'script' && pathname(link.href) === script,
            ),
          ).toBe(true);
        }
        for (const css of critical.filter(file => file.endsWith('.css'))) {
          expect(stylesheets.has(css) || stylesheetHints.includes(css)).toBe(
            true,
          );
        }
      }
      const laterScripts = [
        './Visible',
        './Aside',
        './Idle',
        './Reply',
        './Mention',
      ]
        .flatMap(jsFiles)
        .map(pathname)
        .filter(file => !critical.includes(file));
      expect(
        hints.filter(link => laterScripts.includes(pathname(link.href))),
      ).toEqual([]);
      const routeHints = hints.filter(link =>
        stagesRouteAsset.test(pathname(link.href)),
      );
      if (mode === 'stream') {
        expect(routeHints.length).toBeGreaterThan(0);
        for (const hint of routeHints) {
          expect(hint).toMatchObject({ as: 'script', fetchpriority: 'low' });
        }
        expect(
          hints.filter(
            link => link.fetchpriority === 'low' && link.as !== 'script',
          ),
        ).toEqual([]);
      } else {
        expect(routeHints).toEqual([]);
      }

      const other = await fetch(`${origin}/about`);
      expect(other.status).toBe(200);
      const foreignHints = preloads(await other.text()).map(pathname);
      expect(
        foreignHints.filter(
          url => critical.includes(url) || stagesRouteAsset.test(url),
        ),
      ).toEqual([]);
    });

    test('prefetches stage assets in browser order without evaluating interaction-only code', async () => {
      const origin = `http://127.0.0.1:${port}`;
      const page = await browser.newPage();
      const requests: string[] = [];
      const transfers: { type: 'start' | 'finish'; pathname: string }[] = [];
      const errors: string[] = [];
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname;
        requests.push(pathname);
        transfers.push({ type: 'start', pathname });
      });
      page.on('requestfinished', request => {
        if (request.response()?.ok()) {
          transfers.push({
            type: 'finish',
            pathname: new URL(request.url()).pathname,
          });
        }
      });
      page.on('pageerror', error => errors.push(error.message));
      try {
        expect((await page.goto(`${origin}/stages`))?.status()).toBe(200);
        await page.waitForSelector('#critical', { visible: true });
        expect(report.declarations.length).toBeGreaterThan(0);
        await page.waitForFunction(
          () =>
            (window as any).__MODERN_RS__?.report?.().stages.idle !== undefined,
          { timeout: 15000 },
        );
        const occurrences = (files: string[]) =>
          files.map(file => requests.findIndex(url => url.endsWith(file)));
        const ordered = [
          ['./Visible', 'visible'],
          ['./Aside', 'visible'],
          ['./Idle', 'idle'],
          ['./Reply', 'firstReply'],
        ];
        for (const [request, stage] of ordered) {
          await page.waitForFunction(
            (ids, expectedStage) =>
              (window as any).__MODERN_RS__
                .report()
                .records.some(
                  (record: any) =>
                    ids.includes(String(record.chunkId)) &&
                    record.stage === expectedStage &&
                    record.prefetchStatus === 'ok',
                ),
            { timeout: 10000 },
            chunkIds(request),
            stage,
          );
          const indexes = occurrences(jsFiles(request));
          expect(indexes.length, request).toBeGreaterThan(0);
          expect(
            indexes.every(index => index >= 0),
            request,
          ).toBe(true);
        }
        const visible = jsFiles('./Visible').filter(
          file => !jsFiles('./Aside').includes(file),
        );
        const aside = jsFiles('./Aside').filter(
          file => !jsFiles('./Visible').includes(file),
        );
        expect(visible.length).toBeGreaterThan(0);
        expect(aside.length).toBeGreaterThan(0);
        expect(Math.max(...occurrences(visible))).toBeLessThan(
          Math.min(...occurrences(aside)),
        );
        const visibleScripts = [...visible, ...aside];
        const afterVisible = [
          ...jsFiles('./Reply'),
          ...jsFiles('./Idle'),
        ].filter(file => !visibleScripts.includes(file));
        const transferIndex = (type: 'start' | 'finish', file: string) =>
          transfers.findIndex(
            event => event.type === type && event.pathname.endsWith(file),
          );
        const visibleFinished = visibleScripts.map(file =>
          transferIndex('finish', file),
        );
        const laterStarted = afterVisible.map(file =>
          transferIndex('start', file),
        );
        expect(visibleFinished.every(index => index >= 0)).toBe(true);
        expect(laterStarted.length).toBeGreaterThan(0);
        expect(laterStarted.every(index => index >= 0)).toBe(true);
        expect(Math.max(...visibleFinished)).toBeLessThan(
          Math.min(...laterStarted),
        );

        const otherStageFiles = new Set(
          report.declarations
            .filter(item => item.request !== './Mention')
            .flatMap(item => item.chunks.flatMap(chunk => chunk.files)),
        );
        const mentionFiles = declaration('./Mention')
          .chunks.flatMap(chunk => chunk.files)
          .filter(file => !otherStageFiles.has(file));
        expect(mentionFiles.some(file => file.endsWith('.css'))).toBe(true);
        expect(mentionFiles.some(file => file.endsWith('.js'))).toBe(true);
        const early = mentionFiles.filter(file =>
          requests.some(url => url.endsWith(file)),
        );
        const earlyDetails = await Promise.all(
          early.map(async file => ({
            file,
            tags: html
              .match(/<link\b[^>]*>/g)
              ?.filter(tag => tag.includes(file)),
            css: file.endsWith('.css')
              ? await readFile(path.join(fixture.appDir, 'dist', file), 'utf8')
              : undefined,
          })),
        );
        expect(earlyDetails).toEqual([]);
        await page.hover('#mention-trigger');
        await page.waitForFunction(
          ids =>
            (window as any).__MODERN_RS__
              .report()
              .records.some(
                (record: any) =>
                  ids.includes(String(record.chunkId)) &&
                  record.stage === 'interaction' &&
                  record.prefetchStatus === 'ok',
              ),
          { timeout: 10000 },
          chunkIds('./Mention'),
        );
        expect(occurrences(mentionFiles).every(index => index >= 0)).toBe(true);
        expect(
          await page.evaluate(
            () => document.documentElement.dataset.mentionModule,
          ),
        ).toBeUndefined();

        const stages: Record<string, number> = await page.evaluate(
          () => (window as any).__MODERN_RS__.report().stages,
        );
        expect(stages.visible).toBeLessThanOrEqual(stages.interactive);
        expect(stages.interactive).toBeLessThanOrEqual(stages.firstReply);
        expect(stages.firstReply).toBeLessThanOrEqual(stages.idle);
        await page.locator('#load').click();
        await page.waitForSelector('text/Catalog panels ready', {
          visible: true,
        });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    });

    test('reports browser link prefetch separately from application use', async () => {
      const reportedIds = report.routeChunks?.map(String) ?? [];
      expect(reportedIds.length).toBeGreaterThan(0);
      const compiledIds: Record<string, string> = JSON.parse(
        await readFile(
          path.join(fixture.appDir, 'dist/fixture-chunk-ids.json'),
          'utf8',
        ),
      );
      const origin = `http://127.0.0.1:${port}`;
      const page = await browser.newPage();
      const routeDownloads: string[] = [];
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname;
        if (/\/about\/page(?:\.[^/]+)?\.js$/.test(pathname))
          routeDownloads.push(pathname);
      });
      try {
        expect((await page.goto(`${origin}/stages`))?.status()).toBe(200);
        const link = '#about[aria-disabled="false"]';
        await page.waitForSelector(link, { visible: true });
        expect(routeDownloads).toEqual([]);
        await page.evaluate(() => {
          document.body.dataset.visit = 'original';
        });
        await page.hover(link);
        await expect
          .poll(() => routeDownloads.length, { timeout: 10000 })
          .toBeGreaterThan(0);
        const ids = [...new Set(routeDownloads)].map(file => {
          const id = compiledIds[file.slice(1)];
          expect(id, file).toBeDefined();
          expect(reportedIds).toContain(id);
          return id;
        });
        await page.waitForFunction(
          routeIds =>
            (window as any).__MODERN_RS__
              .report()
              .records.some(
                (record: any) =>
                  routeIds.includes(String(record.chunkId)) &&
                  record.linkRequested !== undefined &&
                  record.requested === undefined,
              ),
          { timeout: 10000 },
          ids,
        );
        expect(page.url()).toBe(`${origin}/stages`);
        expect(await page.$('.about')).toBeNull();
        const prefetched: { id: string; time: number }[] = await page.evaluate(
          routeIds =>
            (window as any).__MODERN_RS__
              .report()
              .records.filter(
                (record: any) =>
                  routeIds.includes(String(record.chunkId)) &&
                  record.linkRequested !== undefined &&
                  record.requested === undefined,
              )
              .map((record: any) => ({
                id: String(record.chunkId),
                time: record.linkRequested,
              })),
          ids,
        );
        expect(prefetched.length).toBeGreaterThan(0);

        await page.click(link);
        const about = await page.waitForSelector('.about', { visible: true });
        expect(await about?.evaluate(el => el.textContent)).toContain(
          'About content',
        );
        expect(page.url()).toBe(`${origin}/about`);
        expect(await page.evaluate(() => document.body.dataset.visit)).toBe(
          'original',
        );
        await page.waitForFunction(
          before =>
            (window as any).__MODERN_RS__
              .report()
              .records.some(
                (record: any) =>
                  before.some(
                    previous =>
                      String(record.chunkId) === previous.id &&
                      record.linkRequested === previous.time,
                  ) &&
                  record.requested >= record.linkRequested &&
                  record.loaded >= record.requested,
              ),
          { timeout: 10000 },
          prefetched,
        );
      } finally {
        await page.close();
      }
    });
  },
);

test.each(['sri', 'builder', 'ssr'] as const)(
  'applies the configured policy to actual staged resource hints: %s',
  async policy => {
    const fixture = await createIsolatedTestApp(fixtureDir);
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    const port = await getPort();
    const origin = `http://127.0.0.1:${port}`;
    const cdn =
      policy === 'sri'
        ? undefined
        : createServer(async (request, response) => {
            try {
              const upstream = new URL(request.url ?? '/', origin);
              if (upstream.origin !== origin)
                return void response.writeHead(404).end();
              const asset = await fetch(upstream);
              response.writeHead(asset.status, {
                'content-type':
                  asset.headers.get('content-type') ??
                  'application/octet-stream',
                'access-control-allow-origin': origin,
                'access-control-allow-credentials': 'true',
              });
              response.end(Buffer.from(await asset.arrayBuffer()));
            } catch (error) {
              response.destroy(
                error instanceof Error ? error : new Error(String(error)),
              );
            }
          });
    try {
      let assetOrigin = origin;
      if (cdn) {
        await new Promise<void>((resolve, reject) => {
          cdn.once('error', reject);
          cdn.listen(0, '127.0.0.1', resolve);
        });
        const address = cdn.address();
        if (!address || typeof address === 'string')
          throw new Error('No asset proxy port');
        assetOrigin = `http://127.0.0.1:${address.port}`;
      }
      await copyFile(
        path.join(fixture.appDir, 'modern.resource-policy.config.ts'),
        path.join(fixture.appDir, 'modern.config.ts'),
      );
      const root = path.join(fixture.appDir, 'src/routes');
      const dir = path.join(root, 'stages');
      await mkdir(dir, { recursive: true });
      const criticalDirectory = policy === 'ssr' ? dir : root;
      const criticalDeclaration = `const loadPolicy = stagedImport.critical(() => import('./PolicyAsset'));`;
      await writeFile(
        path.join(root, 'layout.tsx'),
        `import { Outlet } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';
${policy !== 'ssr' ? criticalDeclaration : ''}
export default function Layout() { return <div>${policy !== 'ssr' ? '<button type="button" onClick={() => loadPolicy()}>Use policy asset</button>' : ''}<Outlet /></div>; }`,
      );
      await writeFile(
        path.join(criticalDirectory, 'PolicyAsset.tsx'),
        component('PolicyAsset'),
      );
      await writeFile(path.join(dir, 'Visible.tsx'), component('Visible'));
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import { useEffect, useState } from 'react';
import { stagedImport } from '@modern-js/runtime/resources';
${policy === 'ssr' ? criticalDeclaration : ''}
const loadVisible = stagedImport.visible(() => import('./Visible'));
export default function Page() {
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <main>${policy === 'ssr' ? '<button type="button" onClick={() => loadPolicy()}>Use policy asset</button>' : ''}<button id="load" type="button" disabled={!ready} onClick={async () => { await loadVisible(); setLoaded(true); }}>Load visible content</button>{loaded && <output>Catalog content ready</output>}</main>;
}`,
      );
      const env = {
        TEST_RESOURCE_POLICY: policy,
        ...(cdn ? { TEST_RESOURCE_ASSET_ORIGIN: assetOrigin } : {}),
      };
      const result = await modernBuild(fixture.appDir, [], { env });
      expect(result.code, result.stderr || result.stdout).toBe(0);
      app = await modernServe(fixture.appDir, port, {
        env: { ...env, PORT: String(port), NODE_ENV: 'production' },
      });
      const report: Report = JSON.parse(
        await readFile(
          path.join(fixture.appDir, 'dist/resource-stages.json'),
          'utf8',
        ),
      );
      const files = (name: string) =>
        report.declarations
          .find(item => item.request === name)!
          .chunks.flatMap(chunk => chunk.files)
          .filter(file => file.endsWith('.js'))
          .map(file => new URL(file, assetOrigin).href);
      const critical = files('./PolicyAsset');
      const visible = files('./Visible');
      expect(critical.length).toBeGreaterThan(0);
      expect(visible.length).toBeGreaterThan(0);
      const response = await fetch(`${origin}/stages`);
      expect(response.status).toBe(200);
      const hints = documentLinks(await response.text()).filter(
        link => link.rel === 'preload' && link.as === 'script',
      );
      for (const assetUrl of critical) {
        const hint = hints.find(
          link => new URL(link.href, origin).href === assetUrl,
        );
        expect(hint, assetUrl).toBeDefined();
        expect(hint!.crossorigin, assetUrl).toBe(
          policy === 'ssr' ? 'use-credentials' : 'anonymous',
        );
        if (policy === 'sri') {
          expect(hint!.integrity).toMatch(
            /^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/,
          );
          const [algorithm, expected] = hint!.integrity.split('-', 2);
          const delivered = await fetch(assetUrl);
          expect(delivered.status).toBe(200);
          expect(
            createHash(algorithm)
              .update(Buffer.from(await delivered.arrayBuffer()))
              .digest('base64'),
          ).toBe(expected);
        }
      }
      browser = await puppeteer.launch(launchOptions);
      const page = await browser.newPage();
      try {
        const delivered = new Set<string>();
        page.on('requestfinished', request => {
          if (request.response()?.ok()) delivered.add(request.url());
        });
        expect((await page.goto(`${origin}/stages`))?.status()).toBe(200);
        await page.waitForFunction(
          urls =>
            [
              ...document.querySelectorAll<HTMLLinkElement>(
                'link[rel="prefetch"]',
              ),
            ].some(link => urls.includes(link.href)),
          { timeout: 10000 },
          visible,
        );
        const lateHints = await page.$$eval('link[rel="prefetch"]', links =>
          links.map(link => [
            (link as HTMLLinkElement).href,
            link.getAttribute('crossorigin'),
          ]),
        );
        for (const asset of visible)
          expect(lateHints).toContainEqual([asset, 'anonymous']);
        await expect
          .poll(() => visible.every(asset => delivered.has(asset)), {
            timeout: 10000,
          })
          .toBe(true);
        await page.locator('#load').click();
        await page.waitForSelector('text/Catalog content ready', {
          visible: true,
        });
      } finally {
        await page.close();
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          if (app) await killApp(app);
          if (cdn)
            await new Promise<void>(resolve => {
              cdn.close(() => resolve());
              cdn.closeAllConnections();
            });
        } finally {
          await fixture.cleanup();
        }
      }
    }
  },
);

async function expectVisiblePrefetch(
  url: string,
  ids: (string | number)[],
  files: string[],
  expected: boolean,
) {
  expect(files.length).toBeGreaterThan(0);
  const targets = files.map(file => new URL(file, url).href);
  const browser = await puppeteer.launch(launchOptions);
  try {
    const page = await browser.newPage();
    const delivered = new Set<string>();
    page.on('requestfinished', request => {
      if (request.response()?.ok()) delivered.add(request.url());
    });
    expect((await page.goto(url))?.status()).toBe(200);
    await page.waitForFunction(
      () => (window as any).__MODERN_RS__?.report?.().stages.idle !== undefined,
      { timeout: 15000 },
    );
    if (expected) {
      await page.waitForFunction(
        chunks =>
          (window as any).__MODERN_RS__
            .report()
            .records.some(
              (record: any) =>
                chunks.includes(String(record.chunkId)) &&
                record.stage === 'visible' &&
                record.prefetchStatus === 'ok',
            ),
        { timeout: 10000 },
        ids.map(String),
      );
      await expect
        .poll(() => targets.every(file => delivered.has(file)), {
          timeout: 10000,
        })
        .toBe(true);
    } else {
      expect(
        await page.evaluate(
          chunks =>
            (window as any).__MODERN_RS__
              .report()
              .records.some(
                (record: any) =>
                  chunks.includes(String(record.chunkId)) &&
                  record.stage === 'visible',
              ),
          ids.map(String),
        ),
      ).toBe(false);
    }
  } finally {
    await browser.close();
  }
}

describe.each([
  [3, false],
  [2, true],
] as const)(
  'resource stages (critical budget of layout and page, %s requests)',
  (requests, overBudget) => {
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let app: ChildProcess | undefined;

    afterAll(async () => {
      if (app) {
        await killApp(app);
      }
      await fixture?.cleanup?.();
    });

    test('combines the entry, the layout and the page into one budget', async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      await copyFile(
        path.join(fixture.appDir, 'modern.resource-stages.config.ts'),
        path.join(fixture.appDir, 'modern.config.ts'),
      );
      const root = path.join(fixture.appDir, 'src/routes');
      await writeFile(
        path.join(root, 'layout.tsx'),
        `import { Outlet } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';
const loadEntryAsset = stagedImport.critical(() => import('./EntryAsset'));
export default function Layout() { return <><button onClick={() => loadEntryAsset()}>Entry tools</button><Outlet /></>; }
`,
      );
      await writeFile(
        path.join(root, 'EntryAsset.tsx'),
        component('EntryAsset'),
      );
      const dir = path.join(root, 'stages');
      await mkdir(dir, { recursive: true });
      const declare = (name: string) =>
        `const loadResource = stagedImport.critical(() => import('./${name}'));`;
      await writeFile(
        path.join(dir, 'layout.tsx'),
        `import { Outlet } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';
${declare('Shell')}
export default function Layout() {
  return <div><button onClick={() => loadResource()}>Layout tools</button><Outlet /></div>;
}
`,
      );
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import { stagedImport } from '@modern-js/runtime/resources';
${declare('Critical')}
export default function Page() {
  return <button onClick={() => loadResource()}>Page tools</button>;
}
`,
      );
      for (const name of ['Shell', 'Critical']) {
        await writeFile(path.join(dir, `${name}.tsx`), component(name, true));
        await writeFile(
          path.join(dir, `${name}.css`),
          `#${name.toLowerCase()} { color: red; }`,
        );
      }
      const port = await getPort();
      const env = {
        TEST_RESOURCE_RENDER_MODE: 'stream',
        TEST_RESOURCE_CRITICAL_REQUESTS: String(requests),
      };
      const result = await modernBuild(fixture.appDir, [], { env });
      expect(result.code, result.stderr || result.stdout).toBe(0);
      app = await modernServe(fixture.appDir, port, {
        env: { ...env, PORT: String(port), NODE_ENV: 'production' },
      });
      const url = `http://127.0.0.1:${port}/stages`;
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const html = await response.text();
      const report: Report = JSON.parse(
        await readFile(
          path.join(fixture.appDir, 'dist/resource-stages.json'),
          'utf-8',
        ),
      );
      const scriptHints = documentLinks(html)
        .filter(link => link.rel === 'preload' && link.as === 'script')
        .map(link => link.href);
      const jsOf = (request: string) =>
        report.declarations
          .find(item => item.request === request)!
          .chunks.flatMap(chunk =>
            chunk.files.filter(file => file.endsWith('.js')),
          );
      const output = `${result.stdout}\n${result.stderr}`;
      // Entry and layout declarations consume the shared budget before the page.
      for (const request of ['./EntryAsset', './Shell']) {
        const files = jsOf(request);
        expect(files.length, request).toBeGreaterThan(0);
        expect(scriptHints).toEqual(expect.arrayContaining(files));
      }
      const pageScripts = jsOf('./Critical');
      expect(pageScripts.length).toBeGreaterThan(0);
      if (overBudget) {
        // Each target fits on its own; only the page as a whole does not.
        expect(output).toContain(
          'page "stages/page": the entry, its layouts and the page together exceed the critical budget',
        );
        for (const file of pageScripts) {
          expect(preloads(html)).not.toContain(file);
        }
      } else {
        // Stylesheets already in the document do not consume preload slots.
        expect(scriptHints).toEqual(expect.arrayContaining(pageScripts));
        expect(output).not.toContain('together exceed the critical budget');
      }
      const pageResource = report.declarations.find(
        item => item.request === './Critical',
      )!;
      await expectVisiblePrefetch(
        url,
        pageResource.chunks.map(chunk => chunk.id),
        pageScripts,
        overBudget,
      );
    });
  },
);

describe.each([
  // Streaming SSR does not output the entry CSS as a stylesheet: both entry
  // preloads are requests of their own and fill the budget of 2.
  ['stream', false],
  // loadable outputs the entry CSS as a stylesheet: its preload is left out
  // and takes no place, so the page JS fits.
  ['string', true],
] as const)(
  'resource stages (entry critical CSS, %s)',
  (mode, pageJsPreloaded) => {
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let app: ChildProcess | undefined;

    afterAll(async () => {
      if (app) {
        await killApp(app);
      }
      await fixture?.cleanup?.();
    });

    test('counts an entry stylesheet once and keeps route JS in the budget', async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      const { appDir } = fixture;
      await copyFile(
        path.join(appDir, 'modern.resource-stages.config.ts'),
        path.join(appDir, 'modern.config.ts'),
      );
      if (mode !== 'stream') {
        await rm(path.join(appDir, 'src/entry.server.tsx'));
      }
      // The root layout is part of the entry: its declaration is entry level.
      await writeFile(
        path.join(appDir, 'src/routes/layout.tsx'),
        `import { Suspense, lazy } from 'react';
import loadable from '@modern-js/runtime/loadable';
import { Outlet } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';

const Banner = ${mode === 'stream' ? 'lazy' : 'loadable'}(stagedImport.critical(() => import('./Banner')));

export default function Layout() {
  return (
    <div>
      <Suspense fallback="loading">
        <Banner />
      </Suspense>
      <Outlet />
    </div>
  );
}
`,
      );
      await writeFile(
        path.join(appDir, 'src/routes/Banner.tsx'),
        component('Banner', true),
      );
      await writeFile(
        path.join(appDir, 'src/routes/Banner.css'),
        '#banner { color: red; }',
      );
      const dir = path.join(appDir, 'src/routes/stages');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import { stagedImport } from '@modern-js/runtime/resources';

const loadDialog = stagedImport.critical(() => import('./Dialog'));

export default function Page() {
  return <button id="open" type="button" onClick={() => loadDialog()}>open</button>;
}
`,
      );
      await writeFile(path.join(dir, 'Dialog.tsx'), component('Dialog'));
      const env = {
        TEST_RESOURCE_RENDER_MODE: mode,
        TEST_RESOURCE_CRITICAL_REQUESTS: '2',
      };
      const result = await modernBuild(appDir, [], { env });
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const port = await getPort();
      app = await modernServe(appDir, port, {
        env: { ...env, PORT: String(port), NODE_ENV: 'production' },
      });
      const url = `http://127.0.0.1:${port}/stages`;
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const html = await response.text();
      const report: Report = JSON.parse(
        await readFile(path.join(appDir, 'dist/resource-stages.json'), 'utf-8'),
      );
      expect(html).toMatch(/<div id="banner">Banner component<\/div>/);

      const tags = documentLinks(html);
      const stylesheets = tags
        .filter(link => link.rel === 'stylesheet')
        .map(link => link.href);
      const stylePreloads = tags
        .filter(link => link.rel === 'preload' && link.as === 'style')
        .map(link => link.href);
      const bannerCss = report.declarations
        .find(item => item.request === './Banner')!
        .chunks.flatMap(chunk => chunk.files)
        .filter(file => file.endsWith('.css'));
      expect(bannerCss.length).toBeGreaterThan(0);
      for (const href of bannerCss) {
        // An applied stylesheet consumes no additional preload slot.
        expect(stylesheets.filter(item => item === href)).toHaveLength(
          mode === 'string' ? 1 : 0,
        );
        expect(stylePreloads.filter(item => item === href)).toHaveLength(
          mode === 'string' ? 0 : 1,
        );
      }

      const dialog = report.declarations.find(
        item => item.request === './Dialog',
      )!;
      const dialogJs = dialog.chunks.flatMap(chunk =>
        chunk.files.filter(file => file.endsWith('.js')),
      );
      expect(dialogJs.length).toBeGreaterThan(0);
      if (pageJsPreloaded) {
        const scriptHints = tags
          .filter(link => link.rel === 'preload' && link.as === 'script')
          .map(link => link.href);
        expect(scriptHints).toEqual(expect.arrayContaining(dialogJs));
      } else {
        for (const file of dialogJs) {
          expect(preloads(html)).not.toContain(file);
        }
      }
      await expectVisiblePrefetch(
        url,
        dialog.chunks.map(chunk => chunk.id),
        dialogJs,
        !pageJsPreloaded,
      );
    });
  },
);

describe('resource stages (client rendered, declared in the route only)', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  // The only declaration is in the lazy module of the route; the lists of the
  // route are in the HTML and are used when the route is matched.
  test('preloads critical files of the route before its module arrives', async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    await rm(path.join(fixture.appDir, 'src/entry.server.tsx'));
    await copyFile(
      path.join(fixture.appDir, 'modern.resource-stages.config.ts'),
      path.join(fixture.appDir, 'modern.config.ts'),
    );
    const dir = path.join(fixture.appDir, 'src/routes/stages');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'page.tsx'),
      `import { Suspense, lazy } from 'react';
import { stagedImport } from '@modern-js/runtime/resources';
const Critical = lazy(stagedImport.critical(() => import('./Critical')));
export default function Page() {
  return <Suspense fallback="loading"><Critical /></Suspense>;
}
`,
    );
    await writeFile(path.join(dir, 'Critical.tsx'), component('Critical'));
    const port = await getPort();
    const env = { TEST_RESOURCE_RENDER_MODE: 'csr' };
    const result = await modernBuild(fixture.appDir, [], { env });
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const report: Report = JSON.parse(
      await readFile(
        path.join(fixture.appDir, 'dist/resource-stages.json'),
        'utf-8',
      ),
    );
    const origin = `http://127.0.0.1:${port}`;
    const criticalFiles = report.declarations
      .find(item => item.request === './Critical')!
      .chunks.flatMap(chunk => chunk.files)
      .map(file => new URL(file, origin).pathname);
    expect(criticalFiles.length).toBeGreaterThan(0);
    app = await modernServe(fixture.appDir, port, {
      env: { ...env, PORT: String(port), NODE_ENV: 'production' },
    });
    const document = await fetch(`${origin}/stages`);
    expect(document.status).toBe(200);
    expect(
      preloads(await document.text())
        .map(file => new URL(file, origin).pathname)
        .filter(file => criticalFiles.includes(file)),
    ).toEqual([]);

    const events: string[] = [];
    const requests: string[] = [];
    let releaseRoute!: () => void;
    const resourceRequested = new Promise<void>(resolve => {
      releaseRoute = resolve;
    });
    const proxy = createServer(async (request, response) => {
      try {
        const upstream = new URL(request.url ?? '/', origin);
        if (upstream.origin !== origin)
          return void response.writeHead(404).end();
        requests.push(upstream.pathname);
        if (criticalFiles.includes(upstream.pathname)) {
          events.push('critical requested');
          releaseRoute();
        }
        const delivered = await fetch(upstream);
        if (stagesRouteAsset.test(upstream.pathname)) {
          await resourceRequested;
          events.push('route module released');
        }
        response.writeHead(delivered.status, {
          'content-type':
            delivered.headers.get('content-type') ?? 'application/octet-stream',
          'cache-control': upstream.pathname.startsWith('/static/')
            ? 'public, max-age=60'
            : 'no-store',
        });
        response.end(Buffer.from(await delivered.arrayBuffer()));
      } catch (error) {
        response.destroy(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        proxy.once('error', reject);
        proxy.listen(0, '127.0.0.1', resolve);
      });
      const address = proxy.address();
      if (!address || typeof address === 'string')
        throw new Error('No route asset proxy port');
      browser = await puppeteer.launch(launchOptions);
      const page = await browser.newPage();
      try {
        expect(
          (
            await page.goto(`http://127.0.0.1:${address.port}/stages`)
          )?.status(),
        ).toBe(200);
        const content = await page.waitForSelector('#critical', {
          visible: true,
        });
        expect(await content?.evaluate(el => el.textContent)).toBe(
          'Critical component',
        );
        expect(events).toEqual(['critical requested', 'route module released']);
        for (const file of criticalFiles)
          expect(requests.filter(request => request === file)).toHaveLength(1);
      } finally {
        await page.close();
      }
    } finally {
      releaseRoute();
      await new Promise<void>(resolve => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
      });
    }
  });
});

test.each(['omitted', 'disabled'] as const)(
  'loads declarations only on demand when scheduling is %s',
  async variant => {
    const fixture = await createIsolatedTestApp(fixtureDir);
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    const manualAsset = /\/manual-widget(?:\.[^/]+)?\.js$/;
    try {
      await copyFile(
        path.join(fixture.appDir, 'modern.resource-stages.config.ts'),
        path.join(fixture.appDir, 'modern.config.ts'),
      );
      const dir = path.join(fixture.appDir, 'src/routes/stages');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import { useEffect, useState, type ComponentType } from 'react';
import { stagedImport } from '@modern-js/runtime/resources';
const loadWidget = stagedImport.visible(() => import(/* webpackChunkName: 'manual-widget' */ './Widget'));
export default function Page() {
  const [Widget, setWidget] = useState<ComponentType | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <main><h1>Catalog</h1><button type="button" disabled={!ready} onClick={async () => { const module = await loadWidget(); setWidget(() => module.default); }}>Show widget</button>{Widget && <Widget />}</main>;
}`,
      );
      await writeFile(path.join(dir, 'Widget.tsx'), component('Widget'));
      const env = { TEST_RESOURCE_DISABLED_VARIANT: variant };
      const result = await modernBuild(fixture.appDir, [], { env });
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const port = await getPort();
      app = await modernServe(fixture.appDir, port, {
        env: { ...env, PORT: String(port), NODE_ENV: 'production' },
      });
      browser = await puppeteer.launch(launchOptions);
      const page = await browser.newPage();
      try {
        const requests: string[] = [];
        page.on('request', request => {
          const pathname = new URL(request.url()).pathname;
          if (manualAsset.test(pathname)) requests.push(pathname);
        });
        const response = await page.goto(`http://127.0.0.1:${port}/stages`);
        expect(response?.status()).toBe(200);
        const html = await response!.text();
        expect(html).not.toContain('__MODERN_RS__');
        const hints = documentLinks(html).filter(link =>
          ['preload', 'modulepreload', 'prefetch'].includes(link.rel),
        );
        expect(hints.filter(link => manualAsset.test(link.href))).toEqual([]);
        await page.waitForSelector('button:not(:disabled)', { visible: true });
        await page.waitForNetworkIdle();
        expect(requests).toEqual([]);
        expect(await page.$('#widget')).toBeNull();
        expect(await page.evaluate(() => '__MODERN_RS__' in window)).toBe(
          false,
        );
        await page.locator('aria/Show widget').click();
        const widget = await page.waitForSelector('#widget', { visible: true });
        expect(await widget?.evaluate(el => el.textContent)).toBe(
          'Widget component',
        );
        expect(requests).toHaveLength(1);
        expect(
          existsSync(path.join(fixture.appDir, 'dist/resource-stages.json')),
        ).toBe(false);
        // The documented report surface must not be shipped in a client asset either.
        const scriptDir = path.join(fixture.appDir, 'dist/static/js');
        const scripts = (await readdir(scriptDir, { recursive: true })).filter(
          file => file.endsWith('.js'),
        );
        expect(scripts.length).toBeGreaterThan(0);
        for (const file of scripts) {
          expect(
            await readFile(path.join(scriptDir, file), 'utf8'),
            file,
          ).not.toContain('__MODERN_RS__');
        }
      } finally {
        await page.close();
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          if (app) await killApp(app);
        } finally {
          await fixture.cleanup();
        }
      }
    }
  },
);

describe('resource stages (multiple entries)', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser;
  let port: number;
  let report: Report;

  const entryPage = (
    name: string,
  ) => `import { stagedImport } from '@modern-js/runtime/resources';
import { shared } from '../../shared-lib';

const load = stagedImport.idle(() => import(/* webpackChunkName: '${name.toLowerCase()}-owned-widget' */ './${name}'));

export default function Page() {
  return <button id="load" type="button" onClick={() => load()}>{shared('${name}')}</button>;
}
`;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const { appDir } = fixture;
    await copyFile(
      path.join(appDir, 'modern.resource-multi-entry.config.ts'),
      path.join(appDir, 'modern.config.ts'),
    );
    await rm(path.join(appDir, 'src/routes'), { recursive: true });
    await rm(path.join(appDir, 'src/entry.server.tsx'));
    await writeFile(
      path.join(appDir, 'src/shared-lib.ts'),
      // A function, so the bundler cannot inline the export and drop the module.
      `export const shared = (name: string) => ['shared', name].join(' ');\n`,
    );
    for (const entry of ['first', 'second']) {
      const name = entry === 'first' ? 'First' : 'Second';
      const dir = path.join(appDir, 'src', entry, 'routes');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'layout.tsx'),
        `import { Outlet } from '@modern-js/runtime/router';
export default () => <Outlet />;
`,
      );
      await writeFile(path.join(dir, 'page.tsx'), entryPage(name));
      await writeFile(path.join(dir, `${name}.tsx`), component(name, true));
      await writeFile(
        path.join(dir, `${name}.css`),
        `#${name.toLowerCase()} { color: red; }`,
      );
    }
    port = await getPort();
    const result = await modernBuild(appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const reportFile = path.join(appDir, 'dist/resource-stages.json');
    report = existsSync(reportFile)
      ? JSON.parse(await readFile(reportFile, 'utf-8'))
      : { declarations: [] };
    app = await modernServe(appDir, port);
    browser = await puppeteer.launch(launchOptions);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  const chunksOf = (name: string) => {
    const declaration = report.declarations.find(
      item => item.request === `./${name}`,
    );
    expect(declaration, `Missing stage declaration for ${name}`).toBeDefined();
    return declaration!.chunks;
  };

  async function visitEntry(name: 'First' | 'Second') {
    const origin = `http://127.0.0.1:${port}`;
    const page = await browser.newPage();
    const requested: string[] = [];
    const delivered: string[] = [];
    const failed: string[] = [];
    page.on('request', request =>
      requested.push(new URL(request.url()).pathname),
    );
    page.on('requestfailed', request => failed.push(request.url()));
    page.on('response', response => {
      if (response.status() >= 400) failed.push(response.url());
      if (response.ok()) delivered.push(new URL(response.url()).pathname);
    });
    try {
      expect(
        (await page.goto(`${origin}/${name.toLowerCase()}`))?.status(),
      ).toBe(200);
      const link = await page.waitForSelector('#load', { visible: true });
      expect(await link?.evaluate(el => el.textContent)).toBe(`shared ${name}`);
      const wanted = chunksOf(name).flatMap(chunk => chunk.files);
      await page.waitForFunction(
        () => {
          const runtime = (window as any).__MODERN_RS__?.report?.();
          const staged = runtime?.records.filter((record: any) => record.stage);
          return (
            runtime?.stages.idle !== undefined &&
            staged.some((record: any) => record.stage === 'idle') &&
            staged.every((record: any) => record.prefetchEnd !== undefined)
          );
        },
        { timeout: 15000 },
      );
      await expect
        .poll(
          () => wanted.every(file => delivered.some(url => url.endsWith(file))),
          { timeout: 10000 },
        )
        .toBe(true);
      const prefetched = await page.$$eval('link[rel="prefetch"]', links =>
        links.map(link => new URL((link as HTMLLinkElement).href).pathname),
      );
      return { requested, delivered, failed, prefetched };
    } finally {
      await page.close();
    }
  }

  test('downloads only the resources owned by each active entry', async () => {
    const files = (name: string) =>
      new Set(chunksOf(name).flatMap(chunk => chunk.files));
    const first = files('First');
    const second = files('Second');
    for (const [name, wanted, other] of [
      ['First', first, second],
      ['Second', second, first],
    ] as const) {
      const exclusive = [...wanted].filter(file => !other.has(file));
      const foreign = [...other].filter(file => !wanted.has(file));
      expect(exclusive.length).toBeGreaterThan(0);
      expect(foreign.length).toBeGreaterThan(0);
      const observed = await visitEntry(name);
      expect(observed.failed).toEqual([]);
      const chunkPattern = (entry: string) =>
        new RegExp(`/` + entry + `-owned-widget(?:\\.[^/]+)?\\.js$`);
      const ownChunk = chunkPattern(name.toLowerCase());
      const foreignChunk = chunkPattern(name === 'First' ? 'second' : 'first');
      expect(observed.delivered.some(file => ownChunk.test(file))).toBe(true);
      expect(
        observed.requested.filter(file => foreignChunk.test(file)),
      ).toEqual([]);
      for (const file of wanted)
        expect(
          observed.delivered.some(url => url.endsWith(file)),
          file,
        ).toBe(true);
      expect(
        observed.requested.filter(url =>
          foreign.some(file => url.endsWith(file)),
        ),
      ).toEqual([]);
    }
  });

  test('requests the exact CSS-only chunk without a JavaScript request', async () => {
    const cssOnly = chunksOf('Second').filter(
      chunk =>
        chunk.files.length && chunk.files.every(file => file.endsWith('.css')),
    );
    expect(cssOnly.length).toBeGreaterThan(0);
    const observed = await visitEntry('Second');
    expect(observed.failed).toEqual([]);
    for (const file of cssOnly.flatMap(chunk => chunk.files)) {
      expect(
        observed.delivered.some(url => url.endsWith(file)),
        file,
      ).toBe(true);
      expect(
        observed.prefetched.some(url => url.endsWith(file)),
        file,
      ).toBe(true);
    }
    const staticDir = path.join(fixture.appDir, 'dist/static');
    const published = new Set(
      (await readdir(staticDir, { recursive: true })).map(
        file => `/static/${file.split(path.sep).join('/')}`,
      ),
    );
    expect(observed.prefetched.filter(file => !published.has(file))).toEqual(
      [],
    );
    expect(
      observed.requested.filter(url =>
        /\/only-styles(?:\.[^/]+)?\.js$/.test(url),
      ),
    ).toEqual([]);
  });
});

describe('resource stages (declaration forms)', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let output: string;
  let html: string;
  let origin: string;
  let report: Report;

  // Comment and blank lines first: the reported lines count them.
  const source = `// Declarations in the forms the build recognizes.
// The stage below is not configured.

import { Suspense, lazy, useEffect, useState, type ComponentType } from 'react';
import { stagedImport } from '@modern-js/runtime/resources';

const Named = lazy(
  stagedImport.visible(() => import('./Named').then(m => ({ default: m.Named }))),
);
const loadAwaited = stagedImport.idle(async () => {
  return await import('./Awaited');
});
// @ts-expect-error not a configured stage
const loadUnknown = stagedImport.notConfigured(() => import(/* webpackChunkName: 'unknown-widget' */ './Unknown'));

export default function Page() {
  const [Widget, setWidget] = useState<ComponentType | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return (
    <main>
      <Suspense fallback="loading"><Named /></Suspense>
      <button id="load" type="button" disabled={!ready} onClick={async () => {
        const [module] = await Promise.all([loadUnknown(), loadAwaited()]);
        setWidget(() => module.default);
      }}>Load optional widget</button>
      {Widget && <Widget />}
    </main>
  );
}
`;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const { appDir } = fixture;
    await copyFile(
      path.join(appDir, 'modern.resource-stages.config.ts'),
      path.join(appDir, 'modern.config.ts'),
    );
    const dir = path.join(appDir, 'src/routes/stages');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'page.tsx'), source);
    await writeFile(
      path.join(dir, 'Named.tsx'),
      'export const Named = () => <div id="named">Named component</div>;\n',
    );
    for (const name of ['Awaited', 'Unknown']) {
      await writeFile(path.join(dir, `${name}.tsx`), component(name));
    }
    const env = { TEST_RESOURCE_DECLARATION_PROBE: 'true' };
    const result = await modernBuild(appDir, [], { env });
    output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBe(0);
    report = JSON.parse(
      await readFile(path.join(appDir, 'dist/resource-stages.json'), 'utf-8'),
    );
    const port = await getPort();
    origin = `http://127.0.0.1:${port}`;
    app = await modernServe(appDir, port, {
      env: { ...env, PORT: String(port), NODE_ENV: 'production' },
    });
    const response = await fetch(`${origin}/stages`);
    expect(response.status).toBe(200);
    html = await response.text();
  });

  afterAll(async () => {
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  test('publishes source lines for named and awaited declarations', () => {
    for (const [request, stage, marker] of [
      ['./Named', 'visible', 'stagedImport.visible'],
      ['./Awaited', 'idle', 'stagedImport.idle'],
    ]) {
      const line =
        source.split('\n').findIndex(text => text.includes(marker)) + 1;
      const declaration = report.declarations.find(
        item => item.request === request,
      );
      expect(declaration).toMatchObject({
        stage,
        line,
        level: ['route:stages/page'],
      });
      expect(declaration!.file).toMatch(/stages[/\\]page\.tsx$/);
      expect(declaration!.chunks.length).toBeGreaterThan(0);
    }
  });

  test('warns about an unknown stage but the application can load it on demand', async () => {
    const line =
      source
        .split('\n')
        .findIndex(text => text.includes('const loadUnknown =')) + 1;
    expect(output).toMatch(
      new RegExp(
        `stages[/\\\\]page\\.tsx:${line}:.*unknown resource stage "notConfigured"`,
      ),
    );
    expect(
      report.declarations.find(item => item.request === './Unknown'),
    ).toBeUndefined();
    const unknownAsset = /\/unknown-widget(?:\.[^/]+)?\.js$/;
    expect(preloads(html).filter(url => unknownAsset.test(url))).toEqual([]);

    const browser = await puppeteer.launch(launchOptions);
    try {
      const page = await browser.newPage();
      const requested: string[] = [];
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname;
        if (unknownAsset.test(pathname)) requested.push(pathname);
      });
      expect((await page.goto(`${origin}/stages`))?.status()).toBe(200);
      await page.waitForFunction(
        () => {
          const runtime = (window as any).__MODERN_RS__?.report?.();
          const records = runtime?.records.filter(
            (record: any) => record.stage,
          );
          return (
            runtime?.stages.idle !== undefined &&
            records.some((record: any) => record.stage === 'idle') &&
            records.every((record: any) => record.prefetchEnd !== undefined)
          );
        },
        { timeout: 15000 },
      );
      expect(await page.$('#unknown')).toBeNull();
      await page.waitForSelector('#load:not(:disabled)', {
        visible: true,
        timeout: 15000,
      });
      await page.$eval('#load', button => {
        button.addEventListener(
          'click',
          () => performance.mark('unknown-widget-click'),
          { capture: true, once: true },
        );
      });
      expect(requested).toEqual([]);
      await page.click('#load');
      const widget = await page.waitForSelector('#unknown', { visible: true });
      expect(await widget?.evaluate(el => el.textContent)).toBe(
        'Unknown component',
      );
      expect(requested).toHaveLength(1);
      const timing = await page.evaluate(pathname => {
        const click = performance.getEntriesByName(
          'unknown-widget-click',
          'mark',
        )[0];
        const request = performance
          .getEntriesByType('resource')
          .find(entry => new URL(entry.name).pathname === pathname);
        return {
          clicked: click?.startTime ?? -1,
          requested: request?.startTime ?? -1,
        };
      }, requested[0]);
      expect(timing.clicked).toBeGreaterThanOrEqual(0);
      expect(timing.requested).toBeGreaterThanOrEqual(timing.clicked);
    } finally {
      await browser.close();
    }
  });

  test('does not preload route JS unless streamingRoutePreload is set', () => {
    expect(report.declarations.some(item => item.request === './Named')).toBe(
      true,
    );
    expect(preloads(html).filter(url => stagesRouteAsset.test(url))).toEqual(
      [],
    );
  });
});

test.each(['enabled', 'disabled', 'omitted'] as const)(
  'renders a staged loadable component in the initial document: %s',
  async variant => {
    const fixture = await createIsolatedTestApp(fixtureDir);
    const { appDir } = fixture;
    let app: ChildProcess | undefined;
    let browser: Browser | undefined;
    try {
      await copyFile(
        path.join(appDir, 'modern.resource-stages.config.ts'),
        path.join(appDir, 'modern.config.ts'),
      );
      await rm(path.join(appDir, 'src/entry.server.tsx'));
      const dir = path.join(appDir, 'src/routes/stages');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import loadable from '@modern-js/runtime/loadable';
import { stagedImport } from '@modern-js/runtime/resources';
const Editor = loadable(stagedImport.idle(() => import('./Editor')), { fallback: <div role="status">Loading editor</div> });
export default function Page() {
  return <main><h1>Draft page</h1><Editor /></main>;
}`,
      );
      await writeFile(path.join(dir, 'Editor.tsx'), component('Editor'));
      const env = {
        TEST_RESOURCE_RENDER_MODE: 'string',
        TEST_RESOURCE_LOADABLE_VARIANT: variant,
      };
      const result = await modernBuild(appDir, [], { env });
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const port = await getPort();
      app = await modernServe(appDir, port, {
        env: { ...env, NODE_ENV: 'production', PORT: String(port) },
      });
      browser = await puppeteer.launch(launchOptions);
      const reader = await browser.newPage();
      try {
        await reader.setJavaScriptEnabled(false);
        expect(
          (await reader.goto(`http://127.0.0.1:${port}/stages`))?.status(),
        ).toBe(200);
        const content = await reader.$$eval('main h1, main #editor', nodes =>
          nodes
            .filter(node => node.checkVisibility({ visibilityProperty: true }))
            .map(node => node.textContent),
        );
        expect(content).toEqual(['Draft page', 'Editor component']);
        expect(await reader.$('main [role="status"]')).toBeNull();
      } finally {
        await reader.close();
      }
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          if (app) await killApp(app);
        } finally {
          await fixture.cleanup();
        }
      }
    }
  },
);
