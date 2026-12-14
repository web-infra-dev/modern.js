import { once } from 'node:events';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from '@rstest/core';
import { readHitCount, wrapMutation } from '../core/mutation-runtime.mjs';
import { readSafetyEvidence } from './adapter.mjs';
import { browserOptions } from './browser-coverage.mjs';
import { repo } from './workspace.mjs';

const probe =
  process.env.BEHAVIOR_VERIFIER_SKIP_BROWSER_PROBES === '1' ? it.skip : it;
const require = createRequire(path.join(repo, 'tests/package.json'));
const read = f => readFileSync(f, 'utf8');
const script = `function interact() { window.clicks = (window.clicks || 0) + 1 }
document.querySelector('button').addEventListener('click', interact)`;
const map = {
  version: 3,
  sources: ['button.js'],
  sourcesContent: [script],
  names: [],
  mappings: 'AAAA;AACA',
};

// Load a fresh copy of the actual CJS shim just as prepare() does. Only the
// probe's own directory is writable. The server never contacts another origin.
async function withBrowser(mode, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'verifier-chromium-'));
  const safety = path.join(dir, 'safety.jsonl');
  const marker = path.join(dir, 'hits');
  const coverage = path.join(dir, 'coverage');
  const before = '1';
  const start = script.indexOf(before);
  const spec = {
    targetRuntime: 'browser',
    start,
    end: start + 1,
    before,
    after: '2',
    markerFile: marker,
  };
  const js =
    (mode === 'hits' ? wrapMutation(script, spec) : script) +
    '\n//# sourceMappingURL=/button.map';
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/button.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(js);
    } else if (pathname === '/button.map') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(map));
    } else if (pathname.startsWith('/rejections/')) {
      // Run as a same-origin document script, not a DevTools evaluation.
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><script>
        Promise.reject(Error('caught')).catch(() => {});
        const microtask = Promise.reject(Error('caught in microtask'));
        queueMicrotask(() => microtask.catch(() => {}));
        Promise.reject(Error('allowed-error'));
        Promise.reject(Error('error-reason'));
        Promise.reject({ message: 'object-reason' });
        const late = Promise.reject({ message: 'late-reason' });
        addEventListener('unhandledrejection', e => {
          if (e.promise !== late) return;
          if (location.pathname.endsWith('/late')) setTimeout(() => late.catch(() => {}), 150);
          else window.observed = true;
        });
        addEventListener('rejectionhandled', e => { if (e.promise === late) window.observed = true });
      </script>`);
    } else if (pathname.startsWith('/status/')) {
      res.statusCode = Number(pathname.split('/')[2]);
      res.end();
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<!doctype html><button>Click</button><script src="/button.js"></script>',
      );
    }
  });
  const env = {
    BEHAVIOR_SAFETY_FILE: safety,
    BEHAVIOR_BROWSER_COVERAGE_DIR: mode === 'coverage' ? coverage : undefined,
    LAYER3_MUTATION_SPEC: mode === 'hits' ? JSON.stringify(spec) : undefined,
  };
  const previous = Object.fromEntries(
    Object.keys(env).map(k => [k, process.env[k]]),
  );
  let browser;
  async function close() {
    if (browser) {
      const b = browser;
      browser = undefined;
      await b.close();
    }
  }
  try {
    mkdirSync(coverage);
    writeFileSync(safety, '');
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const shim = path.join(dir, 'index.cjs');
    copyFileSync(
      path.join(repo, 'scripts/behavior-verifier/modern/puppeteer-shim.cjs'),
      shim,
    );
    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        real: require.resolve('puppeteer'),
        ignoreUrls: ['/ignored-url'],
        allowErrors: ['allowed-error', '/allowed-request$/'],
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await require(shim).launch(await browserOptions());
    await fn({
      browser,
      origin: `http://127.0.0.1:${server.address().port}`,
      close,
      marker,
      coverage,
      safety,
    });
  } finally {
    try {
      await close();
    } finally {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      for (const [k, v] of Object.entries(previous)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

probe(
  'records filtered safety evidence on initial, new and targetcreated popup pages',
  async () =>
    withBrowser('safety', async ({ browser, origin, safety, close }) => {
      const [first] = await browser.pages();
      await first.goto(origin);
      const next = await browser.newPage();
      const target = browser.waitForTarget(t => t.url() === `${origin}/popup`);
      await first.evaluate(() => window.open('/popup', '_blank') !== null);
      const popup = await (await target).page();
      for (const [label, page] of [
        ['initial', first],
        ['new', next],
        ['popup', popup],
      ]) {
        await page.goto(`${origin}/${label}`);
        await page.evaluate(async label => {
          console.error(`Hydration failed: ${label}`);
          console.error('Hydration failed: allowed-error');
          setTimeout(() => {
            throw Error('allowed-error');
          }, 0);
          setTimeout(() => {
            throw Error(`uncaught-${label}`);
          }, 0);
          for (const route of [
            `404/${label}`,
            `500/${label}`,
            '404/ignored-url',
            '500/allowed-request',
          ])
            await fetch(`/status/${route}`);
          // Cross a timer turn so both scheduled throws have been delivered.
          await new Promise(resolve => setTimeout(resolve, 0));
        }, label);
      }
      await close();
      const records = read(safety)
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(records).toHaveLength(12);
      for (const label of ['initial', 'new', 'popup']) {
        expect(records).toEqual(
          expect.arrayContaining([
            {
              kind: 'pageErrors',
              message: expect.stringContaining(`uncaught-${label}`),
            },
            { kind: 'hydrationErrors', message: `Hydration failed: ${label}` },
            ...[404, 500].map(code => ({
              kind: 'failedRequests',
              message: `${code} ${origin}/status/${code}/${label}`,
            })),
          ]),
        );
      }
    }),
);
probe('reports each global rejection once, even if later handled', async () =>
  withBrowser('safety', async ({ browser, origin, safety, close }) => {
    const paths = ['/rejections/open', '/rejections/late'];
    await Promise.all(
      paths.map(async pathname => {
        const page = await browser.newPage();
        await page.goto(origin + pathname);
        await page.waitForFunction(() => window.observed === true);
        await page.close();
      }),
    );
    await close();
    const { pageErrors } = readSafetyEvidence(safety);
    expect(pageErrors).toHaveLength(6);
    for (const pathname of paths) {
      const open = `（截至观察结束仍未处理） @ ${origin}${pathname}`;
      expect(pageErrors.filter(error => error.endsWith(open))).toContainEqual(
        expect.stringMatching(
          /^unhandledrejection: (?:Error: )?error-reason（/,
        ),
      );
      expect(pageErrors).toContain(`unhandledrejection: object-reason${open}`);
      const status = pathname.endsWith('/late')
        ? `（随后已处理） @ ${origin}${pathname}`
        : open;
      expect(pageErrors).toContain(`unhandledrejection: late-reason${status}`);
    }
  }),
);
probe.each(['page', 'browser'])(
  'flushes mapped coverage of a real button click on %s close',
  async teardown =>
    withBrowser('coverage', async ({ browser, origin, close, coverage }) => {
      const page = await browser.newPage();
      await page.goto(origin);
      await page.click('button');
      expect(await page.evaluate(() => window.clicks)).toBe(1);
      if (teardown === 'page') await page.close();
      else await close();
      const entries = readdirSync(coverage).flatMap(name =>
        JSON.parse(read(path.join(coverage, name))),
      );
      const entry = entries.find(e => e.url === `${origin}/button.js`);
      expect(entry.map).toEqual(map);
      expect(
        entry.rawScriptCoverage.functions.find(
          f => f.functionName === 'interact',
        ).ranges[0].count,
      ).toBe(1);
    }),
);
probe(
  'counts only actual mutation executions and accumulates exactly across document reload and close',
  async () =>
    withBrowser('hits', async ({ browser, origin, marker, safety, close }) => {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', msg => {
        if (msg.type() === 'error') errors.push(msg.text());
      });
      await page.goto(origin);
      expect(readHitCount(marker, 'button')).toBe(0);
      for (const n of [19, 7]) {
        await page.evaluate(times => {
          for (let i = 0; i < times; i++)
            document.querySelector('button').click();
        }, n);
        expect(await page.evaluate(() => window.clicks)).toBe(2 * n);
        if (n === 19) await page.reload();
      }
      await page.close();
      await close();
      expect(readHitCount(marker, 'button')).toBe(26);
      expect(errors).toEqual([]);
      expect(read(safety)).toBe('');
    }),
);
