import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createFixture } from './dev-fixture.mjs';
import { packageAudit } from './packages.mjs';
import {
  allocateDevPorts,
  cleanupScenarioWorkspace,
  closeHttpServer,
  eventually as pollEventually,
  extractBridgeFrames,
  launchDevBrowser,
  pause,
  scenarioDirectory,
  spawnModern,
  stopProcesses,
} from './dev-support.mjs';

export async function runSubscriptionScenario(mode) {
  const nested = mode === 'nested';
  const staticProvider = mode === 'build-serve';
  const appMode = nested || staticProvider ? 'ordinary' : mode;
  const csr = appMode === 'service-csr';
  const ports = await allocateDevPorts({ nested });
  const root = await scenarioDirectory(`mf-subscription-${mode}-`);
  const fixture = await createFixture(root, appMode, ports);
  const children = [];
  const evidence = {
    mode,
    root,
    ports,
    packages: packageAudit(),
    edits: [],
  };
  let browser;
  let page;
  let staticServer;
  let closing;
  let failure;
  let buildRevision = 0;

  function launch(app, command = 'dev') {
    const record = spawnModern({
      appTools: fixture.appTools,
      root,
      app,
      command,
      extraEnv:
        command === 'build'
          ? { MF_BUILD_VERSION: `release-${++buildRevision}` }
          : {},
      onExit(error, code, item) {
        if (error) failure = error;
        else if (!closing && (command !== 'build' || code !== 0))
          failure = new Error(`${app} ${command} exited ${code}\n${item.log}`);
      },
    });
    children.push(record);
    return record;
  }

  const eventually = (label, predicate) =>
    pollEventually(label, predicate, {
      onPoll() {
        if (failure) throw failure;
      },
    });

  const manifest = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return;
    return response.json();
  };
  const version = value => value?.metaData?.buildInfo?.buildVersion;

  async function buildProvider() {
    const record = launch('provider', 'build');
    const [code] = await once(record.child, 'exit');
    assert.equal(code, 0, record.log);
  }

  const readBrowser = () =>
    page.evaluate(() => {
      const remote = document.querySelector('[data-testid="dev-remote"]');
      return {
        ui: remote?.getAttribute('data-ui'),
        loader: remote?.getAttribute('data-loader'),
        heading: remote?.querySelector('h2')?.textContent,
        count: document.querySelector('#dev-counter')?.textContent,
        hydrated: document.querySelector('#dev-counter')?.dataset.hydrated,
        timeOrigin: performance.timeOrigin,
        url: location.href,
      };
    });

  async function expectHTTP(ui, loader, heading) {
    const response = await fetch(fixture.hostURL, {
      signal: AbortSignal.timeout(10000),
    });
    const html = await response.text();
    assert.equal(response.status, 200, html.slice(-4000));
    const frames = extractBridgeFrames(html);
    if (csr) {
      assert.equal(frames.length, 0);
      assert.ok(!html.includes('data-testid="dev-remote"'));
      return;
    }
    const content =
      appMode === 'ordinary'
        ? html
        : frames
            .filter(frame => frame.type === 'html')
            .map(frame => frame.html)
            .join('');
    assert.ok(content.includes(`data-ui="${ui}"`), content.slice(-4000));
    assert.ok(
      content.includes(`data-loader="${loader}"`),
      content.slice(-4000),
    );
    if (heading) assert.ok(content.includes(heading), content.slice(-4000));
  }

  async function stop() {
    if (closing) return closing;
    closing = (async () => {
      await browser?.close().catch(() => {});
      await closeHttpServer(staticServer);
      await stopProcesses(children);
      for (const [index, record] of children.entries())
        await fs.writeFile(
          path.join(root, `${index}-${record.app}-${record.command}.log`),
          record.log,
        );
      await fs.writeFile(
        path.join(root, 'result.json'),
        JSON.stringify(evidence, null, 2),
      );
      await cleanupScenarioWorkspace(root);
    })();
    return closing;
  }

  try {
    if (staticProvider) {
      await buildProvider();
      const output = path.join(root, 'provider/dist');
      staticServer = http.createServer(async (request, response) => {
        response.setHeader('Access-Control-Allow-Origin', fixture.hostURL);
        response.setHeader('Cache-Control', 'no-store');
        try {
          const pathname = new URL(request.url, fixture.providerURL).pathname;
          const file = path.resolve(output, `.${pathname}`);
          assert.ok(file.startsWith(output + path.sep));
          response.setHeader(
            'Content-Type',
            file.endsWith('.json')
              ? 'application/json'
              : file.endsWith('.css')
                ? 'text/css'
                : 'application/javascript',
          );
          response.end(await fs.readFile(file));
        } catch {
          response.writeHead(404).end();
        }
      });
      staticServer.listen(ports.provider);
      await once(staticServer, 'listening');
      assert.equal(staticServer.address().port, ports.provider);
      await eventually('static producer manifest', () =>
        manifest(fixture.providerManifestURL),
      );
    }
    const host = launch('host');
    if (!staticProvider && appMode === 'ordinary') {
      await eventually('host fails before its producer starts', () =>
        host.log.includes('SSR resource preparation failed'),
      );
      evidence.coldStartFailure = true;
    }
    if (!staticProvider) launch('provider');
    if (nested) launch('middle');
    await eventually('producer manifest', () =>
      manifest(fixture.providerManifestURL),
    );
    await eventually('initial host HTTP', async () => {
      await expectHTTP('v1', 'v1');
      return true;
    });
    const hostBuild = version(
      await manifest(`${fixture.hostURL}/static/mf-manifest.json`),
    );
    const middleBuild = nested
      ? version(
          await manifest(
            `http://localhost:${ports.middle}/static/mf-manifest.json`,
          ),
        )
      : undefined;

    browser = await launchDevBrowser(root);
    page = await browser.newPage();
    await page.goto(fixture.hostURL, { waitUntil: 'load', timeout: 60000 });
    await eventually(
      'interactive initial browser',
      async () => (await readBrowser()).hydrated === 'true',
    );
    await page.click('#dev-counter');
    await eventually(
      'counter increment',
      async () => (await readBrowser()).count === 'count:1',
    );
    evidence.initialBrowser = await readBrowser();

    const route = path.join(root, 'provider/src/routes/remote');
    async function edit(label, writeChanges, ui, loader, heading) {
      const previous = version(await manifest(fixture.providerManifestURL));
      const beforeBrowser = await readBrowser();
      await writeChanges();
      if (staticProvider) await buildProvider();
      const next = await eventually(`${label}: producer built`, async () => {
        const current = await manifest(fixture.providerManifestURL);
        return current && version(current) !== previous && current;
      });
      await expectHTTP(ui, loader, heading);
      assert.equal(
        version(await manifest(`${fixture.hostURL}/static/mf-manifest.json`)),
        hostBuild,
      );
      if (nested)
        assert.equal(
          version(
            await manifest(
              `http://localhost:${ports.middle}/static/mf-manifest.json`,
            ),
          ),
          middleBuild,
        );
      await pause(500);
      let current = await readBrowser();
      assert.equal(
        current.timeOrigin,
        beforeBrowser.timeOrigin,
        'Node readiness reloaded the document',
      );
      assert.equal(
        current.count,
        'count:1',
        'Node readiness reset browser state',
      );
      await page.goto(fixture.hostURL, { waitUntil: 'load', timeout: 60000 });
      current = await eventually(
        `${label}: manually refreshed browser`,
        async () => {
          const snapshot = await readBrowser();
          return (
            snapshot.ui === ui &&
            snapshot.loader === loader &&
            snapshot.hydrated === 'true' &&
            snapshot.timeOrigin !== beforeBrowser.timeOrigin &&
            (!heading || snapshot.heading.includes(heading)) &&
            snapshot
          );
        },
      );
      assert.equal(current.count, 'count:0');
      await page.click('#dev-counter');
      await eventually(
        'counter increment after manual refresh',
        async () => (await readBrowser()).count === 'count:1',
      );
      evidence.edits.push({
        label,
        buildVersion: version(next),
        browser: current,
      });
    }

    const component = await fs.readFile(path.join(route, 'page.tsx'), 'utf8');
    await edit(
      'component and loader update',
      async () => {
        await fs.writeFile(
          path.join(route, 'version.ts'),
          'export const version = "v2";\n',
        );
        await fs.writeFile(
          path.join(route, 'page.data.ts'),
          'export const loader = async () => ({version: "v2"});\n',
        );
        await fs.writeFile(
          path.join(route, 'page.tsx'),
          component.replace('Remote UI {version}', 'Refreshed UI {version}'),
        );
      },
      'v2',
      'v2',
      'Refreshed UI',
    );

    if (mode === 'ordinary') {
      await edit(
        'loader-only update',
        () =>
          fs.writeFile(
            path.join(route, 'page.data.ts'),
            'export const loader = async () => ({version: "v3"});\n',
          ),
        'v2',
        'v3',
        'Refreshed UI',
      );
    }

    if (appMode !== 'ordinary') {
      const beforeRemount = await readBrowser();
      await page.click('#dev-toggle');
      await eventually(
        'remote unmounted',
        async () => !(await readBrowser()).ui,
      );
      await page.click('#dev-toggle');
      evidence.remount = await eventually(
        'updated remote mounts again',
        async () => {
          const current = await readBrowser();
          return (
            current.ui === 'v2' &&
            current.loader === 'v2' &&
            current.hydrated === 'true' &&
            current
          );
        },
      );
      assert.equal(evidence.remount.timeOrigin, beforeRemount.timeOrigin);
    }
    evidence.passed = true;
  } finally {
    await stop();
  }
}
