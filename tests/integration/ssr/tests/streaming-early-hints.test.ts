import type { ChildProcess } from 'node:child_process';
import http from 'node:http';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const fixtureDir = path.resolve(__dirname, '../fixtures/streaming');

type Result = {
  /** Status codes in the order they arrived, 1xx included. */
  statuses: number[];
  earlyHintLinks: string[];
  html: string;
};

/** Node's HTTP client exposes 1xx responses through the `information` event. */
const request = (port: number, pathname: string) =>
  new Promise<Result>((resolve, reject) => {
    const statuses: number[] = [];
    const earlyHintLinks: string[] = [];
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, res => {
      statuses.push(res.statusCode!);
      let html = '';
      res.setEncoding('utf-8');
      res.on('data', chunk => {
        html += chunk;
      });
      res.on('end', () => resolve({ statuses, earlyHintLinks, html }));
    });
    req.on('information', info => {
      statuses.push(info.statusCode);
      if (info.statusCode === 103) {
        const link = info.headers.link;
        earlyHintLinks.push(
          ...(Array.isArray(link) ? link : (link ?? '').split(/,\s*(?=<)/)),
        );
      }
    });
    req.on('error', reject);
  });

const getHrefs = (links: string[]) =>
  links.map(link => /^<([^>]+)>/.exec(link)?.[1]);

const writeApp = async (appDir: string, enabled: boolean, ssr: string) => {
  const stream = !ssr.includes('string');
  await writeFile(
    path.join(appDir, 'modern.config.ts'),
    `import { applyBaseConfig } from '../../../../utils/applyBaseConfig';
export default applyBaseConfig({
  server: { ssr: ${ssr} },
  performance: { resourceStages: { ${
    enabled ? `earlyHints: true, streamingRoutePreload: ${stream}` : ''
  } } },
});`,
  );

  // Declared in the root layout, so every page of the entry needs it. The
  // same declaration serves the loader redirect.
  const layout = path.join(appDir, 'src/routes/layout.tsx');
  await writeFile(
    layout,
    `import { stagedImport } from '@modern-js/runtime/resources';
const critical = stagedImport.critical(() => import('./early-critical'));
const later = stagedImport.idle(() => import('./early-idle'));
export { critical, later };
` + (await readFile(layout, 'utf8')),
  );
  // Declared in one route, so only requests that match it need it.
  const userPage = path.join(appDir, 'src/routes/user/[id]/page.tsx');
  await writeFile(
    userPage,
    `import { stagedImport } from '@modern-js/runtime/resources';
export const routeCritical = stagedImport.critical(() => import('../../early-route'));
` + (await readFile(userPage, 'utf8')),
  );
  for (const name of ['critical', 'idle', 'route']) {
    await writeFile(
      path.join(appDir, `src/routes/early-${name}.ts`),
      `export default '${name}';`,
    );
  }
};

describe.each([
  [false, 'true'],
  [true, "{ mode: 'stream', forceCSR: true }"],
  [true, "{ mode: 'string', forceCSR: true }"],
] as const)('staged Early Hints (enabled: %s, SSR: %s)', (enabled, ssr) => {
  const stream = !ssr.includes('string');
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let port: number;
  let entryFiles: string[];
  let routeFiles: string[];
  let idleFiles: string[];

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    await writeApp(fixture.appDir, enabled, ssr);
    if (!stream) {
      await rm(path.join(fixture.appDir, 'src/entry.server.tsx'));
    }
    port = await getPort();
    const result = await modernBuild(fixture.appDir);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    app = await modernServe(fixture.appDir, port);
    const { declarations } = JSON.parse(
      await readFile(
        path.join(fixture.appDir, 'dist/resource-stages.json'),
        'utf8',
      ),
    ) as {
      declarations: {
        request: string;
        chunks: { files: string[] }[];
      }[];
    };
    const filesFor = (name: string) =>
      declarations
        .find(item => item.request.endsWith(`early-${name}`))
        ?.chunks.flatMap(chunk => chunk.files) ?? [];
    entryFiles = filesFor('critical');
    routeFiles = filesFor('route');
    idleFiles = filesFor('idle');
  });

  afterAll(async () => {
    try {
      if (app) await killApp(app);
    } finally {
      await fixture?.cleanup();
    }
  });

  test('hints the critical files of the entry and the matched routes before the final response', async () => {
    const { statuses, earlyHintLinks, html } = await request(port, '/user/1');
    expect(statuses).toEqual(enabled ? [103, 200] : [200]);
    expect(html).toContain('User layout');
    expect(entryFiles.length).toBeGreaterThan(0);
    expect(routeFiles.length).toBeGreaterThan(0);
    expect(idleFiles.length).toBeGreaterThan(0);

    const htmlPreloads = [
      ...html.matchAll(/<link\b[^>]*rel="preload"[^>]*href="([^"]+)"/g),
    ].map(match => match[1]);
    // The final response keeps its preloads for clients that ignore the 103.
    expect(htmlPreloads).toEqual(
      expect.arrayContaining([...entryFiles, ...routeFiles]),
    );

    const hinted = getHrefs(earlyHintLinks);
    if (!enabled) {
      expect(hinted).toEqual([]);
      return;
    }
    expect(hinted).toEqual(
      expect.arrayContaining([...entryFiles, ...routeFiles]),
    );
    // Hints follow the HTML preload plan: nothing later than `critical`.
    expect(htmlPreloads).toEqual(expect.arrayContaining(hinted));
    for (const file of idleFiles) {
      expect(hinted).not.toContain(file);
    }
    // Streaming SSR adds the JS of the matched routes with a low priority;
    // string SSR outputs that JS itself, so nothing is hinted as low.
    const low = earlyHintLinks.filter(link =>
      link.includes('fetchpriority=low'),
    );
    expect(low.length > 0).toBe(stream);
    for (const link of low) {
      expect(link).toContain('as=script');
    }
  });

  if (enabled) {
    test('leaves out the critical files of routes the request does not match', async () => {
      const { statuses, earlyHintLinks } = await request(port, '/about');
      expect(statuses).toEqual([103, 200]);
      const hinted = getHrefs(earlyHintLinks);
      expect(hinted).toEqual(expect.arrayContaining(entryFiles));
      for (const file of routeFiles) {
        expect(hinted).not.toContain(file);
      }
    });

    test('sends no hints when the request is rendered on the client', async () => {
      const { statuses, earlyHintLinks } = await request(
        port,
        '/user/1?csr=true',
      );
      expect(statuses).toEqual([200]);
      expect(earlyHintLinks).toEqual([]);
    });
  }

  if (enabled && stream) {
    test('keeps the final loader redirect after 103', async () => {
      const { statuses } = await request(port, '/redirect');
      expect(statuses).toEqual([103, 302]);
    });
  }
});
