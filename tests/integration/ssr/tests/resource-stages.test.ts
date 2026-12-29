import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
  declarations: {
    file: string;
    line: number;
    request: string;
    stage: string;
    level: string[];
    chunks: { id: string | number; files: string[] }[];
  }[];
};

type Control = {
  enabled: boolean;
  streamingRoutePreload: boolean;
  r8RemoveEditor: boolean;
  r8Indirect: boolean;
};

const readControl = async (appDir: string): Promise<Control> =>
  JSON.parse(
    await readFile(path.join(appDir, 'resource-stages.control.json'), 'utf-8'),
  );

const readReport = async (appDir: string): Promise<Report> =>
  JSON.parse(
    await readFile(path.join(appDir, 'dist/resource-stages.json'), 'utf-8'),
  );

const linkTags = (html: string) =>
  [...html.matchAll(/<link\b[^>]*>/g)].map(match => match[0]);

const hrefOf = (tag: string) => tag.match(/\bhref="([^"]+)"/)?.[1];

const preloadTags = (html: string) =>
  linkTags(html).filter(tag => /\brel="preload"/.test(tag));

const preloadHrefs = (html: string) =>
  preloadTags(html)
    .map(hrefOf)
    .filter((href): href is string => !!href);

const declarationOf = (report: Report, request: string) =>
  report.declarations.find(item => item.request === request)!;

const filesOf = (report: Report, request: string, ext?: string) =>
  declarationOf(report, request)
    .chunks.flatMap(chunk => chunk.files)
    .filter(file => !ext || file.endsWith(ext));

const chunkIdsOf = (report: Report, request: string) =>
  declarationOf(report, request).chunks.map(chunk => String(chunk.id));

const pageSource = `import { Suspense, lazy } from 'react';
import { Link } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';

const Critical = lazy(stagedImport.critical(() => import('./Critical')));
const loadVisible = stagedImport.visible(() => import('./Visible'));
// Declared after './Visible', named to sort before it.
const loadAside = stagedImport.visible(() => import('./Aside'));
const loadIdle = stagedImport.idle(() => import('./Idle'));
const loadReply = stagedImport.firstReply(() => import('./Reply'));
// 提及面板：multi-byte text before a declaration the build adds a key to.
const loadMention = stagedImport.interaction(() => import('./Mention'));

export default function Page() {
  return (
    <Suspense fallback="loading">
      <Critical />
      <input id="mention" ref={loadMention.trigger} />
      <Link id="about" prefetch="intent" to="/about">about</Link>
      <button id="load" type="button" onClick={() => Promise.all([loadVisible(), loadAside(), loadIdle(), loadReply()])}>load</button>
    </Suspense>
  );
}
`;

const component = (name: string, css = false) =>
  `${css ? `import './${name}.css';\n` : ''}export default function ${name}() {
  return <div id="${name.toLowerCase()}">${name} component</div>;
}
`;

const writeApp = async (appDir: string, ssr: string, control: Control) => {
  const resourceStages = control.enabled
    ? `{
      stages: { firstReply: { after: 'interactive', timeout: 500 } },
      streamingRoutePreload: ${control.streamingRoutePreload},
    }`
    : 'false';
  await writeFile(
    path.join(appDir, 'modern.config.ts'),
    `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: ${ssr} },
  performance: {
    resourceStages: ${resourceStages},
  },
});`,
  );
  const dir = path.join(appDir, 'src/routes/stages');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'page.tsx'), pageSource);
  for (const name of ['Aside', 'Idle', 'Reply']) {
    await writeFile(path.join(dir, `${name}.tsx`), component(name));
  }
  for (const name of ['Critical', 'Visible', 'Mention']) {
    await writeFile(path.join(dir, `${name}.tsx`), component(name, true));
    await writeFile(
      path.join(dir, `${name}.css`),
      `#${name.toLowerCase()} { color: red; }`,
    );
  }
  // Prefetching an element stage must not run the module.
  await writeFile(
    path.join(dir, 'Mention.tsx'),
    `(window as any).__mentionExecuted = true;\n${component('Mention', true)}`,
  );
};

describe.each([
  ['stream', 'true'],
  ['string', `{ mode: 'string' }`],
  ['csr', 'false'],
] as const)('resource stages (%s)', (mode, ssr) => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let port: number;
  let html: string;
  let report: Report;
  let browser: Browser;

  const declaration = (request: string) => declarationOf(report, request);
  const jsFiles = (request: string) => filesOf(report, request, '.js');
  const chunkIds = (request: string) => chunkIdsOf(report, request);

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const control = await readControl(fixture.appDir);
    await writeApp(fixture.appDir, ssr, control);
    if (mode !== 'stream') {
      await rm(path.join(fixture.appDir, 'src/entry.server.tsx'));
    }
    port = await getPort();
    const result = await modernBuild(fixture.appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    app = await modernServe(fixture.appDir, port);
    const response = await fetch(`http://127.0.0.1:${port}/stages`);
    expect(response.status).toBe(200);
    html = await response.text();
    report = await readReport(fixture.appDir);
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  test('maps every declaration to its actual chunks, stage and route', () => {
    const expected: Record<string, [string, number]> = {
      './Critical': ['critical', 5],
      './Visible': ['visible', 6],
      './Aside': ['visible', 8],
      './Idle': ['idle', 9],
      './Reply': ['firstReply', 10],
      './Mention': ['interaction', 12],
    };
    for (const [request, [stage, line]] of Object.entries(expected)) {
      const item = declaration(request);
      expect(item.file.replace(/\\/g, '/')).toMatch(/stages\/page/);
      expect(item.line).toBe(line);
      expect(item.chunks.length).toBeGreaterThan(0);
      expect(item.stage).toBe(stage);
      expect(item.level).toEqual(['route:stages/page']);
      for (const file of item.chunks.flatMap(chunk => chunk.files)) {
        expect(
          existsSync(
            path.join(fixture.appDir, 'dist', file.replace(/^\//, '')),
          ),
          file,
        ).toBe(true);
      }
    }
  });

  test('preloads critical declarations of the matched route', () => {
    const links = preloadHrefs(html);
    const has = (file: string) => links.some(href => href.endsWith(file));
    if (mode === 'csr') {
      for (const file of jsFiles('./Critical')) {
        expect(has(file)).toBe(false);
      }
    } else {
      for (const file of jsFiles('./Critical')) {
        expect(has(file)).toBe(true);
      }
    }
    for (const request of ['./Visible', './Idle', './Reply', './Mention']) {
      for (const file of jsFiles(request)) {
        expect(has(file)).toBe(false);
      }
    }
  });

  test('does not preload a stylesheet the HTML already has', () => {
    const tags = linkTags(html);
    const stylesheets = new Set(
      tags
        .filter(tag => /\brel="stylesheet"/.test(tag))
        .map(hrefOf)
        .filter(Boolean),
    );
    const stylePreloads = tags
      .filter(tag => /\brel="preload"/.test(tag) && /\bas="style"/.test(tag))
      .map(hrefOf)
      .filter((href): href is string => !!href);
    for (const href of stylePreloads) {
      expect(stylesheets.has(href)).toBe(false);
    }
    expect(new Set(stylePreloads).size).toBe(stylePreloads.length);
  });

  test('preloads route JS at low priority and no route CSS', async () => {
    const low = preloadTags(html).filter(tag =>
      /\bfetchpriority="low"/.test(tag),
    );
    if (mode !== 'stream') {
      expect(low).toEqual([]);
      return;
    }
    expect(low.length).toBeGreaterThan(0);
    const manifest = JSON.parse(
      await readFile(
        path.join(fixture.appDir, 'dist/routes-manifest.json'),
        'utf-8',
      ),
    );
    const routeAssets = manifest.routeAssets?.['stages/page']?.assets ?? [];
    const expected = new Set<string>(
      routeAssets.filter((asset: string) => asset.endsWith('.js')),
    );
    expect(expected.size).toBeGreaterThan(0);
    const lowHrefs = low.map(hrefOf).filter((href): href is string => !!href);
    for (const tag of low) {
      expect(tag).toContain('as="script"');
      expect(hrefOf(tag)!.endsWith('.js')).toBe(true);
    }
    const pathOf = (url: string) => new URL(url, 'http://127.0.0.1').pathname;
    expect(new Set(lowHrefs.map(pathOf))).toEqual(
      new Set([...expected].map(pathOf)),
    );
  });

  test('orders same-stage prefetches by source declaration order', async () => {
    const page = await browser.newPage();
    const requested: string[] = [];
    page.on('request', request => requested.push(request.url()));
    try {
      await page.goto(`http://127.0.0.1:${port}/stages`, {
        waitUntil: ['networkidle0'],
      });
      await page.waitForFunction(
        () =>
          (window as any).__MODERN_RS__?.report?.().stages.idle !== undefined,
        { timeout: 15000 },
      );
      const ownFiles = (request: string, other: string) => {
        const otherIds = new Set(chunkIds(other));
        return declaration(request)
          .chunks.filter(chunk => !otherIds.has(String(chunk.id)))
          .flatMap(chunk => chunk.files.filter(file => file.endsWith('.js')));
      };
      const visible = ownFiles('./Visible', './Aside');
      const aside = ownFiles('./Aside', './Visible');
      expect(visible.length).toBeGreaterThan(0);
      expect(aside.length).toBeGreaterThan(0);
      const indexOf = (file: string) =>
        requested.findIndex(url => url.endsWith(file));
      const visibleIndices = visible.map(indexOf);
      const asideIndices = aside.map(indexOf);
      expect(visibleIndices.every(index => index >= 0)).toBe(true);
      expect(asideIndices.every(index => index >= 0)).toBe(true);
      expect(Math.max(...visibleIndices)).toBeLessThan(
        Math.min(...asideIndices),
      );
    } finally {
      await page.close();
    }
  });

  test('prefetches each stage when it arrives and records link navigation separately', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`http://127.0.0.1:${port}/stages`, {
        waitUntil: ['networkidle0'],
      });
      await page.waitForSelector('#critical');
      await page.waitForFunction(
        () =>
          (window as any).__MODERN_RS__?.report?.().stages.idle !== undefined,
        { timeout: 15000 },
      );
      const mentionIds = chunkIds('./Mention').map(String);
      const beforeHover = await page.evaluate(() =>
        (window as any).__MODERN_RS__.report(),
      );
      expect(
        beforeHover.records
          .filter((record: any) => mentionIds.includes(String(record.chunkId)))
          .some((record: any) => record.prefetchEnd !== undefined),
      ).toBe(false);

      await page.hover('#mention');
      await page.waitForFunction(
        ids =>
          (window as any).__MODERN_RS__
            .report()
            .records.some(
              (record: any) =>
                ids.includes(String(record.chunkId)) &&
                record.stage === 'interaction' &&
                record.prefetchEnd !== undefined,
            ),
        { timeout: 5000 },
        mentionIds,
      );
      // The router prefetches the route on hover; recorded apart from the
      // application's requests.
      await page.hover('#about');
      await page.waitForFunction(
        () =>
          (window as any).__MODERN_RS__
            .report()
            .records.some(
              (record: any) =>
                record.linkRequested !== undefined &&
                record.requested === undefined,
            ),
        { timeout: 5000 },
      );
      // Navigating loads the same route chunks for the application: still
      // recorded, after the router's request.
      await page.evaluate(() => {
        document.body.dataset.resourceNavigation = 'same-document';
      });
      await page.click('#about');
      await page.waitForFunction(
        () =>
          location.pathname === '/about' &&
          (window as any).__MODERN_RS__
            .report()
            .records.some(
              (record: any) =>
                record.linkRequested !== undefined &&
                record.requested >= record.linkRequested &&
                record.loaded >= record.requested,
            ),
        { timeout: 5000 },
      );
      const result = await page.evaluate(() =>
        (window as any).__MODERN_RS__.report(),
      );
      const mentionExecuted = await page.evaluate(
        () => (window as any).__mentionExecuted === true,
      );
      expect(mentionExecuted).toBe(false);
      expect(
        await page.evaluate(() => document.body.dataset.resourceNavigation),
      ).toBe('same-document');
      expect(errors).toEqual([]);

      const { stages, records } = result as {
        stages: Record<string, number>;
        records: {
          chunkId: string | number;
          stage?: string;
          prefetchEnd?: number;
        }[];
      };
      expect(stages.visible).toBeLessThanOrEqual(stages.interactive);
      expect(stages.interactive).toBeLessThanOrEqual(stages.firstReply);
      expect(stages.firstReply).toBeLessThanOrEqual(stages.idle);
      const stageOf = (request: string) =>
        chunkIds(request).map(
          id => records.find(record => String(record.chunkId) === id)?.stage,
        );
      expect(stageOf('./Visible')).toContain('visible');
      expect(stageOf('./Reply')).toContain('firstReply');
      expect(stageOf('./Idle')).toContain('idle');
      expect(stageOf('./Mention')).toContain('interaction');
      expect(
        records
          .filter(record => record.stage)
          .every(record => record.prefetchEnd !== undefined),
      ).toBe(true);
      expect(
        records
          .filter(record => record.stage)
          .every((record: any) => record.prefetchStatus === 'ok'),
      ).toBe(true);
    } finally {
      await page.close();
    }
  });
});

describe.each([
  ['Subresource Integrity', `security: { sri: true },`, true],
  [
    'crossOriginLoading from tools.rspack',
    `tools: { rspack(config) { config.output = { ...config.output, crossOriginLoading: 'anonymous' }; } },`,
    false,
  ],
] as const)('resource stages runtime config (%s)', (_, appConfig, useSri) => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let assetServer: Server | undefined;

  afterAll(async () => {
    await browser?.close();
    if (assetServer) {
      await new Promise<void>(resolve => {
        assetServer!.close(() => resolve());
        assetServer!.closeAllConnections();
      });
    }
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  test('writes the final crossorigin settings onto the actual prefetch link', async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const control = await readControl(fixture.appDir);
    const assetPort = useSri ? undefined : await getPort();
    const assetPrefix = assetPort
      ? `http://127.0.0.1:${assetPort}/`
      : undefined;
    await writeFile(
      path.join(fixture.appDir, 'modern.config.ts'),
      `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({ server: { ssr: true }, ${appConfig} ${assetPrefix ? `output: { assetPrefix: '${assetPrefix}' },` : ''} performance: { resourceStages: ${control.enabled ? '{}' : 'false'} } });`,
    );
    const dir = path.join(fixture.appDir, 'src/routes/stages');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'page.tsx'),
      `import { stagedImport } from '@modern-js/runtime/resources';
const loadVisible = stagedImport.visible(() => import('./Visible'));
export default function Page() {
  return <button id="load" type="button" onClick={() => loadVisible()}>load</button>;
}
`,
    );
    await writeFile(path.join(dir, 'Visible.tsx'), component('Visible'));
    const port = await getPort();
    const result = await modernBuild(fixture.appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    if (assetPort) {
      assetServer = createServer(async (request, response) => {
        const pathname = new URL(request.url ?? '/', 'http://127.0.0.1')
          .pathname;
        const file = path.join(
          fixture.appDir,
          'dist',
          decodeURIComponent(pathname),
        );
        try {
          const body = await readFile(file);
          response.writeHead(200, {
            'content-type': pathname.endsWith('.css')
              ? 'text/css'
              : pathname.endsWith('.js')
                ? 'application/javascript'
                : 'application/octet-stream',
            'access-control-allow-origin': '*',
          });
          response.end(body);
        } catch {
          response.writeHead(404);
          response.end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        assetServer!.once('error', reject);
        assetServer!.listen(assetPort, '127.0.0.1', () => resolve());
      });
    }
    app = await modernServe(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    const page = await browser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${port}/stages`, {
        waitUntil: ['networkidle0'],
      });
      const report = await readReport(fixture.appDir);
      const visibleJs = filesOf(report, './Visible', '.js');
      expect(visibleJs.length).toBeGreaterThan(0);
      await page.waitForFunction(
        () =>
          (window as any).__MODERN_RS__?.report?.().stages.visible !==
          undefined,
        { timeout: 15000 },
      );
      await page.waitForFunction(
        file =>
          [...document.querySelectorAll('link[rel="prefetch"]')].some(link =>
            link.href.endsWith(file),
          ),
        { timeout: 10000 },
        visibleJs[0],
      );
      const visibleIds = chunkIdsOf(report, './Visible');
      await page.waitForFunction(
        ids => {
          const report = (window as any).__MODERN_RS__?.report?.();
          return ids.some(id =>
            report?.records.some(
              (record: any) =>
                String(record.chunkId) === id &&
                record.prefetchEnd !== undefined &&
                record.prefetchStatus === 'ok',
            ),
          );
        },
        { timeout: 10000 },
        visibleIds,
      );
      const link = await page.evaluate(file => {
        const element = [
          ...document.querySelectorAll('link[rel="prefetch"]'),
        ].find(link => link.href.endsWith(file)) as HTMLLinkElement;
        return {
          attribute: element.getAttribute('crossorigin'),
          property: element.crossOrigin,
          origin: new URL(element.href).origin,
        };
      }, visibleJs[0]);
      expect(link.attribute).toBe('anonymous');
      expect(link.property).toBe('anonymous');
      expect(link.origin).toBe(
        useSri ? `http://127.0.0.1:${port}` : `http://127.0.0.1:${assetPort}`,
      );
      if (useSri) {
        expect(
          await page.evaluate(() => '__MODERN_RS__' in (window as any)),
        ).toBe(true);
      }
    } finally {
      await page.close();
    }
  });
});

describe.each([
  [2, false],
  [1, true],
] as const)(
  'resource stages (critical budget of layout and page, %s requests)',
  (requests, overBudget) => {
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

    test('combines the entry, the layout and the page into one budget', async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      const control = await readControl(fixture.appDir);
      await writeFile(
        path.join(fixture.appDir, 'modern.config.ts'),
        `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: true },
  performance: { resourceStages: ${control.enabled ? `{ budget: { critical: { requests: ${requests} } } }` : 'false'} },
});`,
      );
      const dir = path.join(fixture.appDir, 'src/routes/stages');
      await mkdir(dir, { recursive: true });
      const declare = (name: string) =>
        `const ${name} = lazy(stagedImport.critical(() => import('./${name}')));`;
      await writeFile(
        path.join(dir, 'layout.tsx'),
        `import { Suspense, lazy } from 'react';
import { Outlet } from '@modern-js/runtime/router';
import { stagedImport } from '@modern-js/runtime/resources';
${declare('Shell')}
export default function Layout() {
  return <Suspense fallback="loading"><Shell /><Outlet /></Suspense>;
}
`,
      );
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import { Suspense, lazy } from 'react';
import { stagedImport } from '@modern-js/runtime/resources';
${declare('Critical')}
export default function Page() {
  return <Suspense fallback="loading"><Critical /></Suspense>;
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
      const result = await modernBuild(fixture.appDir);
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const report = await readReport(fixture.appDir);
      app = await modernServe(fixture.appDir, port);
      const html = await (
        await fetch(`http://127.0.0.1:${port}/stages`)
      ).text();
      expect(html).toContain('Shell component');
      expect(html).toContain('Critical component');
      const links = preloadHrefs(html);
      const jsOf = (request: string) => filesOf(report, request, '.js');
      const has = (file: string) => links.some(href => href.endsWith(file));
      const deliveredStyles = linkTags(html)
        .filter(tag => /\brel="(?:stylesheet|preload)"/.test(tag))
        .map(hrefOf)
        .filter(Boolean);
      for (const request of ['./Shell', './Critical']) {
        for (const css of filesOf(report, request, '.css')) {
          expect(
            deliveredStyles.some(href => href!.endsWith(css)),
            css,
          ).toBe(true);
        }
      }
      const output = `${result.stdout}\n${result.stderr}`;
      // The layout is matched first and keeps its place in the budget.
      for (const file of jsOf('./Shell')) {
        expect(has(file)).toBe(true);
      }
      if (overBudget) {
        // Each target fits on its own; only the page as a whole does not.
        expect(output).toMatch(/stages\/page/);
        expect(output).toMatch(/critical budget/);
        for (const file of jsOf('./Critical')) {
          expect(has(file)).toBe(false);
        }
        // The page resource is still delivered: it moves to the visible stage.
        browser = await puppeteer.launch(launchOptions as any);
        const page = await browser.newPage();
        try {
          await page.goto(`http://127.0.0.1:${port}/stages`, {
            waitUntil: ['networkidle0'],
          });
          const criticalIds = chunkIdsOf(report, './Critical');
          await page.waitForFunction(
            ids =>
              (window as any).__MODERN_RS__?.report?.().stages.visible !==
                undefined &&
              (window as any).__MODERN_RS__
                .report()
                .records.some(
                  (record: any) =>
                    ids.includes(String(record.chunkId)) &&
                    record.stage === 'visible' &&
                    record.prefetchEnd !== undefined,
                ),
            { timeout: 15000 },
            criticalIds,
          );
        } finally {
          await page.close();
        }
      } else {
        // Stylesheets the HTML has are not counted, so both JS files fit.
        for (const file of jsOf('./Critical')) {
          expect(has(file)).toBe(true);
        }
        expect(output).not.toMatch(/stages\/page.*critical budget/);
      }
    });
  },
);

describe.each([
  // Streaming SSR does not output the entry CSS as a stylesheet: both entry
  // preloads are requests of their own and fill the budget of 2.
  ['stream', 'true', false],
  // loadable outputs the entry CSS as a stylesheet: its preload is left out
  // and takes no place, so the page JS fits.
  ['string', `{ mode: 'string' }`, true],
] as const)(
  'resource stages (entry critical CSS, %s)',
  (mode, ssr, pageJsPreloaded) => {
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

    test('counts an entry stylesheet once and keeps route JS in the budget', async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      const { appDir } = fixture;
      const control = await readControl(appDir);
      await writeFile(
        path.join(appDir, 'modern.config.ts'),
        `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: ${ssr} },
  performance: { resourceStages: ${control.enabled ? '{ budget: { critical: { requests: 2 } } }' : 'false'} },
});`,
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
      const result = await modernBuild(appDir);
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const report = await readReport(appDir);
      const port = await getPort();
      app = await modernServe(appDir, port);
      const html = await (
        await fetch(`http://127.0.0.1:${port}/stages`)
      ).text();
      expect(html).toContain('Banner component');

      const tags = linkTags(html);
      const stylesheets = tags
        .filter(tag => /\brel="stylesheet"/.test(tag))
        .map(hrefOf)
        .filter(Boolean);
      const stylePreloads = tags
        .filter(tag => /\brel="preload"/.test(tag) && /\bas="style"/.test(tag))
        .map(hrefOf)
        .filter((href): href is string => !!href);
      const bannerCss = filesOf(report, './Banner', '.css');
      expect(bannerCss.length).toBeGreaterThan(0);
      for (const href of bannerCss) {
        // One tag per file: a stylesheet, or a preload when there is none.
        expect(
          stylesheets.filter(item => item === href).length +
            stylePreloads.filter(item => item === href).length,
        ).toBe(1);
      }

      const dialogJs = filesOf(report, './Dialog', '.js');
      const dialogIds = chunkIdsOf(report, './Dialog');
      const preloads = preloadHrefs(html);
      const hasPreload = (file: string) =>
        preloads.some(href => href.endsWith(file));
      browser = await puppeteer.launch(launchOptions as any);
      const page = await browser.newPage();
      try {
        await page.goto(`http://127.0.0.1:${port}/stages`, {
          waitUntil: ['networkidle0'],
        });
        await page.waitForFunction(
          () =>
            (window as any).__MODERN_RS__?.report?.().stages.visible !==
            undefined,
          { timeout: 15000 },
        );
        if (pageJsPreloaded) {
          for (const file of dialogJs) {
            expect(hasPreload(file)).toBe(true);
          }
          const records = await page.evaluate(
            () => (window as any).__MODERN_RS__.report().records,
          );
          expect(
            records
              .filter((record: any) =>
                dialogIds.includes(String(record.chunkId)),
              )
              .some((record: any) => record.stage === 'visible'),
          ).toBe(false);
        } else {
          for (const file of dialogJs) {
            expect(hasPreload(file)).toBe(false);
          }
          await page.waitForFunction(
            ids =>
              (window as any).__MODERN_RS__
                .report()
                .records.some(
                  (record: any) =>
                    ids.includes(String(record.chunkId)) &&
                    record.stage === 'visible' &&
                    record.prefetchEnd !== undefined,
                ),
            { timeout: 15000 },
            dialogIds,
          );
        }
      } finally {
        await page.close();
      }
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

  test('preloads critical files of the route before its module arrives and reuses them', async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const control = await readControl(fixture.appDir);
    await rm(path.join(fixture.appDir, 'src/entry.server.tsx'));
    await writeFile(
      path.join(fixture.appDir, 'modern.config.ts'),
      `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: false },
  performance: { resourceStages: ${control.enabled ? 'true' : 'false'} },
});`,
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
    const result = await modernBuild(fixture.appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const report = await readReport(fixture.appDir);
    const criticalFiles = filesOf(report, './Critical');
    app = await modernServe(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    const page = await browser.newPage();
    const events: string[] = [];
    let releaseRoute: () => void = () => {};
    const routeGate = new Promise<void>(resolve => {
      releaseRoute = resolve;
    });
    try {
      await page.setRequestInterception(true);
      // The route module is held back; the critical file must not wait for it.
      page.on('request', async request => {
        const url = request.url();
        const isCritical = criticalFiles.some(file => url.endsWith(file));
        const isRouteModule = !isCritical && /\/page\.[^/]*\.js$/.test(url);
        if (isCritical) {
          events.push('critical requested');
        }
        if (isRouteModule) {
          events.push('route module held');
          await routeGate;
          events.push('route module released');
          await request.continue();
        } else {
          await request.continue();
        }
      });
      const criticalRequested = page.waitForRequest(
        request => criticalFiles.some(file => request.url().endsWith(file)),
        { timeout: 15000 },
      );
      const navigation = page.goto(`http://127.0.0.1:${port}/stages`);
      try {
        await criticalRequested;
        releaseRoute();
        await navigation;
        await page.waitForSelector('#critical');
        expect(events).toContain('route module held');
        expect(events).toContain('critical requested');
        expect(events).toContain('route module released');
        expect(events.indexOf('critical requested')).toBeLessThan(
          events.indexOf('route module released'),
        );
        // Executing the declaration later does not request the file again.
        expect(
          await page.evaluate(
            files =>
              performance
                .getEntriesByType('resource')
                .filter(entry => files.some(file => entry.name.endsWith(file)))
                .length,
            criticalFiles,
          ),
        ).toBe(1);
      } finally {
        releaseRoute();
        await navigation.catch(() => {});
      }
    } finally {
      await page.close();
    }
  });
});

describe('resource stages (not used)', () => {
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

  // Off unless `performance.resourceStages` is set: nothing of it is bundled,
  // and a declaration is the `import()` it wraps.
  test('adds nothing to an application without the config', async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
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
    const result = await modernBuild(fixture.appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(
      existsSync(path.join(fixture.appDir, 'dist/resource-stages.json')),
    ).toBe(false);

    app = await modernServe(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    const page = await browser.newPage();
    try {
      const response = await page.goto(`http://127.0.0.1:${port}/about`, {
        waitUntil: ['networkidle0'],
      });
      const text = await response!.text();
      expect(text).not.toContain('__MODERN_RS__');
      // Route JS is only preloaded as part of resource stages.
      expect(text).not.toMatch(/<link\b[^>]*\bas="script"/);
      expect(
        await page.evaluate(() => '__MODERN_RS__' in (window as any)),
      ).toBe(false);
      await page.goto(`http://127.0.0.1:${port}/stages`);
      await page.waitForSelector('#critical');
    } finally {
      await page.close();
    }
  });
});

describe('resource stages (multiple entries)', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let port: number;
  let report: Report;

  const entryPage = (
    name: string,
  ) => `import { stagedImport } from '@modern-js/runtime/resources';
import { shared } from '../../shared-lib';

const load = stagedImport.idle(() => import('./${name}'));

export default function Page() {
  return <button id="load" type="button" onClick={() => load()}>{shared('${name}')}</button>;
}
`;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const { appDir } = fixture;
    const control = await readControl(appDir);
    await writeFile(
      path.join(appDir, 'modern.config.ts'),
      `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  performance: { resourceStages: ${control.enabled ? '{}' : 'false'} },
  tools: {
    rspack(config) {
      const splitChunks = config.optimization?.splitChunks;
      if (splitChunks) {
        splitChunks.cacheGroups = {
          ...splitChunks.cacheGroups,
          // A chunk both entries share, and a chunk with only CSS.
          sharedLib: { test: /shared-lib/, name: 'shared-lib', chunks: 'all', enforce: true },
          onlyStyles: { test: /\\.css$/, name: 'only-styles', chunks: 'async', enforce: true },
        };
      }
      // Some CSS setups emit no JS file for a chunk with only CSS.
      config.plugins?.push({
        apply(compiler) {
          compiler.hooks.thisCompilation.tap('drop-css-chunk-js', compilation => {
            compilation.hooks.processAssets.tap(
              { name: 'drop-css-chunk-js', stage: 1000 },
              assets => {
                for (const name of Object.keys(assets)) {
                  if (/only-styles\\.[^.]+\\.js$/.test(name)) {
                    compilation.deleteAsset(name);
                  }
                }
              },
            );
          });
        },
      });
    },
  },
});`,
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
    report = await readReport(appDir);
    app = await modernServe(appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  const chunksOf = (request: string) => chunkIdsOf(report, request);

  test('keeps route prefetches with the entry that owns the route', async () => {
    const visit = async (entry: string) => {
      const page = await browser!.newPage();
      try {
        await page.goto(`http://127.0.0.1:${port}/${entry}`, {
          waitUntil: ['networkidle0'],
        });
        const request = entry === 'first' ? './First' : './Second';
        await page.waitForFunction(
          ids =>
            (window as any).__MODERN_RS__?.report?.().stages.idle !==
              undefined &&
            (window as any).__MODERN_RS__
              .report()
              .records.some(
                (record: any) =>
                  ids.includes(String(record.chunkId)) &&
                  record.stage === 'idle' &&
                  record.prefetchEnd !== undefined,
              ),
          { timeout: 15000 },
          chunksOf(request),
        );
        return await page.evaluate(() =>
          (window as any).__MODERN_RS__
            .report()
            .records.map((record: any) => String(record.chunkId)),
        );
      } finally {
        await page.close();
      }
    };
    const first = await visit('first');
    const second = await visit('second');
    expect(first).toEqual(expect.arrayContaining(chunksOf('./First')));
    expect(second).toEqual(expect.arrayContaining(chunksOf('./Second')));
    expect(first).not.toEqual(expect.arrayContaining(chunksOf('./Second')));
    expect(second).not.toEqual(expect.arrayContaining(chunksOf('./First')));
  });

  test('does not request a script for a chunk with only CSS', async () => {
    const cssOnly = report.declarations
      .flatMap(item => item.chunks)
      .filter(chunk => !chunk.files.some(file => file.endsWith('.js')))
      .map(chunk => String(chunk.id));
    expect(cssOnly.length).toBeGreaterThan(0);

    const page = await browser!.newPage();
    const failed: string[] = [];
    page.on('response', response => {
      if (response.status() >= 400) {
        failed.push(response.url());
      }
    });
    try {
      await page.goto(`http://127.0.0.1:${port}/second`, {
        waitUntil: ['networkidle0'],
      });
      await page.waitForFunction(
        ids => {
          const report = (window as any).__MODERN_RS__?.report?.();
          return (
            report?.stages.idle !== undefined &&
            ids.some(id =>
              report.records.some(
                (record: any) =>
                  String(record.chunkId) === id &&
                  record.stage === 'idle' &&
                  record.prefetchEnd !== undefined,
              ),
            )
          );
        },
        { timeout: 15000 },
        cssOnly,
      );
      const prefetched = await page.evaluate(() =>
        [...document.querySelectorAll('link[rel="prefetch"]')].map(
          link => (link as HTMLLinkElement).href,
        ),
      );
      expect(failed).toEqual([]);
      expect(prefetched.some(href => href.endsWith('.css'))).toBe(true);
      expect(prefetched.join()).not.toContain('undefined');
    } finally {
      await page.close();
    }
  });
});

describe('resource stages (declaration forms)', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let output: string;
  let html: string;
  let report: Report;

  // Comment and blank lines first: the reported lines count them.
  const source = `// Declarations in the forms the build recognizes.
// The stage below is not configured.

import { Suspense, lazy } from 'react';
import { stagedImport } from '@modern-js/runtime/resources';

const Named = lazy(
  stagedImport.visible(() => import('./Named').then(m => ({ default: m.Named }))),
);
const loadAwaited = stagedImport.idle(async () => {
  return await import('./Awaited');
});
// @ts-expect-error not a configured stage
const loadUnknown = stagedImport.notConfigured(() => import('./Unknown'));
import { stage } from '@modern-js/runtime/stage';
const Sidebar = stage.component(() => import('./Sidebar'), { hydrateOn: 'interaction', prefetch: 'visible' });
const Dialog = stage.component(() => import('./Dialog'), { ssr: false, renderOn: 'idle', prefetch: 'idle' });
const Footer = stage.component(() => import('./Footer'), { hydrateOn: 'never', clientCode: 'omit' });

export default function Page() {
  return (
    <Suspense fallback="loading">
      <Named />
      <Sidebar />
      <Dialog />
      <Footer />
      <button id="load" type="button" onClick={() => Promise.all([loadAwaited(), loadUnknown()])}>load</button>
    </Suspense>
  );
}
`;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const { appDir } = fixture;
    const control = await readControl(appDir);
    await writeFile(
      path.join(appDir, 'modern.config.ts'),
      `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: true },
  performance: { resourceStages: ${control.enabled ? '{ selectiveCss: true, boundaryCheck: "error", leakCheck: "error" }' : 'false'} },
});`,
    );
    const dir = path.join(appDir, 'src/routes/stages');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'page.tsx'), source);
    await writeFile(
      path.join(dir, 'Named.tsx'),
      'export const Named = () => <div id="named">Named component</div>;\n',
    );
    await writeFile(
      path.join(dir, 'Dialog.tsx'),
      `if (typeof window === 'undefined') throw new Error('Dialog is client only');\n${component('Dialog', true)}`,
    );
    await writeFile(path.join(dir, 'Dialog.css'), '#dialog { color: red; }');
    for (const name of ['Awaited', 'Unknown', 'Sidebar', 'Footer']) {
      await writeFile(path.join(dir, `${name}.tsx`), component(name));
    }
    const result = await modernBuild(appDir);
    output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBe(0);
    report = await readReport(appDir);
    const port = await getPort();
    app = await modernServe(appDir, port);
    html = await (await fetch(`http://127.0.0.1:${port}/stages`)).text();
  });

  afterAll(async () => {
    if (app) {
      await killApp(app);
    }
    await fixture?.cleanup?.();
  });

  test('recognizes .then() and async functions, with source lines', () => {
    const find = (request: string) =>
      report.declarations.find(item => item.request === request);
    expect(find('./Named')).toMatchObject({ stage: 'visible', line: 8 });
    expect(find('./Awaited')).toMatchObject({ stage: 'idle', line: 10 });
    expect(find('./Named')!.chunks.length).toBeGreaterThan(0);
    expect(find('./Sidebar')).toMatchObject({ stage: 'visible', line: 16 });
    expect(find('./Dialog')).toMatchObject({ stage: 'idle', line: 17 });
    for (const request of ['./Sidebar', './Dialog']) {
      const scripts = filesOf(report, request, '.js');
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        expect(existsSync(path.join(fixture.appDir, 'dist', script))).toBe(
          true,
        );
      }
    }
    expect(html).toContain('Sidebar component');
    expect(html).toContain('Footer component');
    expect(html).not.toContain('Dialog component');
    const dialogCss = filesOf(report, './Dialog', '.css');
    expect(dialogCss.length).toBeGreaterThan(0);
    for (const file of dialogCss) {
      expect(linkTags(html).some(tag => hrefOf(tag)?.endsWith(file))).toBe(
        false,
      );
    }
  });

  test('warns about an unknown stage without failing the build', () => {
    expect(output).toContain('unknown resource stage "notConfigured"');
    expect(
      report.declarations.find(item => item.request === './Unknown'),
    ).toBeUndefined();
  });

  test('does not preload route JS unless streamingRoutePreload is set', () => {
    expect(html).not.toMatch(/<link\b[^>]*\bfetchpriority="low"/);
    expect(html).toContain('__MODERN_RS__');
  });
});

describe.each([
  ['enabled', `performance: { resourceStages: true },`],
  ['disabled', `performance: { resourceStages: false },`],
  ['not configured', ''],
] as const)(
  'resource stages (loadable with string SSR, %s)',
  (mode, stagesConfig) => {
    let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
    let app: ChildProcess | undefined;

    afterAll(async () => {
      if (app) {
        await killApp(app);
      }
      await fixture?.cleanup?.();
    });

    test('renders a staged loadable component on the server', async () => {
      fixture = await createIsolatedTestApp(fixtureDir);
      const { appDir } = fixture;
      const control = await readControl(appDir);
      await writeFile(
        path.join(appDir, 'modern.config.ts'),
        `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: { mode: 'string' } },
  ${stagesConfig}
});`,
      );
      await rm(path.join(appDir, 'src/entry.server.tsx'));
      const dir = path.join(appDir, 'src/routes/stages');
      await mkdir(dir, { recursive: true });
      const editor = control.r8RemoveEditor ? '' : '<Editor />';
      const declaration = control.r8Indirect
        ? `const loadEditor = stagedImport.idle(() => import('./Editor'));
const Editor = loadable(loadEditor);`
        : `const Editor = loadable(stagedImport.idle(() => import('./Editor')));`;
      await writeFile(
        path.join(dir, 'page.tsx'),
        `import loadable from '@modern-js/runtime/loadable';
import { stagedImport } from '@modern-js/runtime/resources';

${declaration}

export default function Page() {
  return (
    <>
      <div id="shell">Page shell</div>
      ${editor}
    </>
  );
}
`,
      );
      await writeFile(path.join(dir, 'Editor.tsx'), component('Editor'));
      const result = await modernBuild(appDir);
      expect(result.code, result.stderr || result.stdout).toBe(0);
      const port = await getPort();
      app = await modernServe(appDir, port);
      const html = await (
        await fetch(`http://127.0.0.1:${port}/stages`)
      ).text();
      expect(html).toContain('Page shell');
      expect(html).toContain('Editor component');
      if (mode !== 'enabled') {
        expect(existsSync(path.join(appDir, 'dist/resource-stages.json'))).toBe(
          false,
        );
        expect(html).not.toContain('__MODERN_RS__');
      }
    });
  },
);

describe('progressive product page', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser;
  let url: string;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const { appDir } = fixture;
    const { enabled } = await readControl(appDir);
    await writeFile(
      path.join(appDir, 'modern.config.ts'),
      `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: { mode: 'stream' } },
  performance: { eventReplay: ${enabled} },
});`,
    );
    const dir = path.join(appDir, 'src/routes/product');
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'page.tsx'),
      `
import { Suspense, lazy, useEffect, useState } from 'react';
import { Stage, useEarlyAction } from '@modern-js/runtime/progressive';
import { NoSSR } from '@modern-js/runtime/ssr';

function Guide({ product }) {
  const [count, setCount] = useState(0);
  const [bound, setBound] = useState(false);
  useEffect(() => setBound(true), []);
  const action = useEarlyAction({ scope: product, onAction: () => setCount(n => n + 1) });
  return <button {...action.scopeProps} {...action.buttonProps} id="guide" data-bound={bound}>{product}:{count}</button>;
}
const DelayedGuide = lazy(async () => {
  if (typeof window !== 'undefined') {
    await new Promise(resolve => { window.showGuide = resolve; });
  }
  return { default: Guide };
});
function Delivery() {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => setLoaded(true), []);
  return <button id="delivery" type="button">{loaded ? 'available' : 'loading'}</button>;
}
export default function Product() {
  const [product, select] = useState('A');
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <>
    <button type="button" id="switch" disabled={!ready} onClick={() => select('B')}>Switch</button>
    <Stage key={product} hydrateOn="interaction">
      <Suspense fallback={null}><DelayedGuide product={product}/></Suspense>
    </Stage>
    <Stage hydrateOn="interaction"><Delivery/></Stage>
    <div style={{height:'200vh'}} />
    <table><tbody><NoSSR renderOn="viewport"><tr><td id="review">Review</td></tr></NoSSR></tbody></table>
  </>;
}`,
    );
    const result = await modernBuild(appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const port = await getPort();
    app = await modernServe(appDir, port);
    url = `http://127.0.0.1:${port}/product`;
    browser = await puppeteer.launch(launchOptions as any);
  });

  afterAll(async () => {
    await browser?.close();
    if (app) await killApp(app);
    await fixture?.cleanup?.();
  });

  test('keeps one early click until the nested button binds', async () => {
    const page = await browser.newPage();
    try {
      // Hold external JS until the user has clicked the server-rendered button.
      let release!: () => void;
      const scripts = new Promise<void>(resolve => {
        release = resolve;
      });
      await page.setRequestInterception(true);
      page.on('request', async request => {
        if (request.resourceType() === 'script') await scripts;
        await request.continue();
      });
      const navigation = page.goto(url);
      try {
        await page.waitForSelector('#guide');
        await page.click('#guide');
        await page.click('#guide');
      } finally {
        release();
      }
      await navigation;
      await page.waitForSelector('#switch:enabled');
      expect(await page.$eval('#delivery', el => el.textContent)).toBe(
        'loading',
      );
      // Focus also starts hydration if no click was captured.
      await page.focus('#guide');
      await page.waitForFunction(
        () => typeof (window as any).showGuide === 'function',
      );
      await page.evaluate(() => (window as any).showGuide());
      await page.waitForSelector('#guide[data-bound="true"]');
      expect(await page.$eval('#guide', el => el.textContent)).toBe('A:1');
      await page.focus('#delivery');
      await page.waitForFunction(
        () => document.querySelector('#delivery')?.textContent === 'available',
      );
      expect(await page.$('#review')).toBeNull();
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForSelector('tbody > tr > #review');
    } finally {
      await page.close();
    }
  });

  test('discards a pending action when the selected product changes without navigation', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(url);
      await page.waitForSelector('#switch:enabled');
      await page.click('#guide');
      await page.waitForFunction(
        () => typeof (window as any).showGuide === 'function',
      );
      await page.click('#switch');
      await page.evaluate(() => (window as any).showGuide());
      await page.waitForFunction(
        () => document.querySelector('#guide')?.textContent === 'B:0',
      );
      await page.click('#guide');
      await page.waitForFunction(
        () => document.querySelector('#guide')?.textContent === 'B:1',
      );
    } finally {
      await page.close();
    }
  });
});
