import { test, beforeAll, afterAll } from '@rstest/core';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { packageRequire, packageAudit } from './ssr-update/packages.mjs';
import {
  buildProductionFixture,
  startAssetServer,
  startHostProdServer,
} from './ssr-update/production-fixture.mjs';
import { updatePorts } from './ssr-update/ports.mjs';

const state = globalThis as any;
const previousNodeEnv = process.env.NODE_ENV;
beforeAll(() => {
  process.env.NODE_ENV = 'production';
});
afterAll(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
};

test('applications own their provider build identities through updates and disposal', async () => {
  const ports = await updatePorts();
  const { createSSRUpdateServerPlugin } = packageRequire(
    '@modern-js/plugin-module-federation/ssr-update',
  );
  const { helpers } = packageRequire('@module-federation/enhanced/runtime');
  const { getNodeInstanceLifecycle } = packageRequire(
    '@module-federation/node/lifecycle',
  );
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mf-identity-'));
  const apps: any[] = [];
  const held = deferred();
  const entered = deferred();
  let pendingRequest: any;
  const asset = await startAssetServer({ root, port: ports.assets });
  try {
    const assetURL = asset.url;
    await buildProductionFixture({
      root,
      assetURL,
      identity: true,
      formalAPI: true,
    });
    const target = (version: string) => ({
      name: 'remote',
      entry: `${assetURL}/${version}/mf-manifest.json`,
    });
    for (const [directory, name, version, port] of [
      ['host', 'r6_host', 'v1', ports.host],
      ['host-b', 'r6_host_b', 'v2', ports.hostB],
    ]) {
      const app: any = { directory, name, version };
      apps.push(app);
      const plugin = createSSRUpdateServerPlugin({
        name,
        remotes: [
          {
            ...target(String(version)),
            name: 'r6_remote',
            alias: 'remote',
          },
        ],
        application: { requestTimeoutMs: 5000, drainTimeoutMs: 5000 },
        onReady(manager: any) {
          app.manager = manager;
        },
      });
      const started = await startHostProdServer({
        root,
        directory: String(directory),
        port: Number(port),
        plugins: [plugin],
      });
      assert.equal(started.address.port, Number(port));
      app.hostServer = started;
      app.url = started.url;
    }
    const [a, b] = apps;
    const readPage = async (app: any, version: string) => {
      const response = await fetch(app.url);
      const html = await response.text();
      assert.equal(response.status, 200, html);
      assert.match(html, new RegExp(`id="remote-counter"[^>]*>${version}:`));
      return html;
    };
    await readPage(a, 'v1');
    await readPage(b, 'v2');
    const instances = () => state.__FEDERATION__.__INSTANCES__;
    const ownerKey = Symbol.for('modern-js.mf.ssr.runtime-owner');
    for (const app of apps) {
      const runtime = instances().find(
        (instance: any) =>
          instance.name === app.name &&
          instance.moduleCache.get('r6_remote')?.remoteInfo.version ===
            target(app.version).entry,
      );
      assert.ok(
        runtime?.[ownerKey],
        'The rendered runtime needs an application owner',
      );
      app.owner = runtime[ownerKey];
    }
    const host = (app: any) =>
      instances().find(
        (instance: any) =>
          instance[ownerKey] === app.owner &&
          instance.moduleCache.has('r6_remote'),
      );
    const originalA = host(a);
    const originalB = host(b);
    assert.ok(
      originalA && originalB && originalA !== originalB,
      'Different applications must own distinct MF instances',
    );
    assert.equal(
      originalA.moduleCache.get('r6_remote').remoteInfo.buildVersion,
      'v1',
    );
    assert.equal(
      originalB.moduleCache.get('r6_remote').remoteInfo.buildVersion,
      'v2',
    );
    const originalBModule = originalB.moduleCache.get('r6_remote');
    const providerFor = (h: any) => {
      const module = h.moduleCache.get('r6_remote');
      return helpers.global.getRemoteFederationInstance(
        module.remoteInfo,
        instances(),
      );
    };
    const providers = [providerFor(originalA), providerFor(originalB)];
    assert.ok(providers.every(Boolean));
    assert.equal(new Set(providers).size, 2);
    const disposedProviders = new Set();
    for (const provider of providers)
      provider.registerPlugins([
        {
          name: `identity-disposal-${provider.options.id}`,
          dispose() {
            disposedProviders.add(provider);
          },
        },
      ]);
    const { shouldUpdateRemote } = state.__r6FormalMF;
    assert.equal(
      await shouldUpdateRemote(target('v1'), { application: a.name }),
      false,
    );
    assert.equal(
      await shouldUpdateRemote(target('v1'), { application: b.name }),
      true,
    );
    const selections: boolean[] = [];
    state.__r6Loader = async (request: Request) => {
      if (request.headers.get('x-check-owner') === '1')
        selections.push(await shouldUpdateRemote(target('v1')));
      if (request.headers.get('x-hold-owner') === 'b') {
        entered.resolve();
        await held.promise;
      }
    };
    for (const app of apps) {
      const response = await fetch(`${app.url}/?__loader=page`, {
        headers: { 'x-check-owner': '1' },
      });
      assert.equal(response.status, 200, await response.text());
    }
    assert.deepEqual(
      selections,
      [false, true],
      'Request context must select its own application manager',
    );
    pendingRequest = fetch(`${b.url}/?__loader=page`, {
      headers: { 'x-hold-owner': 'b' },
    });
    await entered.promise;
    const update = await a.manager.updateRemotes([target('v2')]);
    assert.equal(update.changed, true);
    assert.equal(host(b), originalB, 'Updating A replaced B runtime');
    assert.equal(getNodeInstanceLifecycle(originalB).closed, false);
    assert.equal(
      originalB.moduleCache.get('r6_remote'),
      originalBModule,
      'Updating A cleared B remote cache',
    );
    assert.notEqual(host(a), originalA, 'A retained its old application root');
    held.resolve();
    const heldResponse = await pendingRequest;
    assert.equal(heldResponse.status, 200, await heldResponse.text());
    await readPage(a, 'v2');
    await readPage(b, 'v2');
    await a.manager.updateRemotes([target('v1')]);
    await readPage(a, 'v1');
    await readPage(b, 'v2');
    assert.equal(originalB.moduleCache.get('r6_remote'), originalBModule);
    assert.ok(
      instances().includes(providers[1]),
      'Leaving a shared provider retired the runtime still owned by B',
    );
    await a.hostServer.close();
    await a.manager.close();
    assert.equal(host(b), originalB, 'Closing A retired B runtime');
    await readPage(b, 'v2');
    await b.manager.updateRemotes([target('v1')]);
    await readPage(b, 'v1');
    await b.hostServer.close();
    await b.manager.close();
    for (const provider of providers)
      assert.ok(
        disposedProviders.has(provider),
        `Provider never disposed after both owners closed: ${provider.options.id}`,
      );
    assert.deepEqual(
      instances().filter((instance: any) =>
        ['r6_host', 'r6_host_b', 'r6_remote'].includes(instance.name),
      ),
      [],
      'Closed fixture applications retained global instances',
    );
    assert.deepEqual(
      Object.keys(state.__FEDERATION__.__SHARE__).filter(id =>
        /^(r6_host|r6_host_b|r6_remote):/.test(id),
      ),
      [],
      'Closed fixture applications retained shared roots',
    );
    assert.deepEqual(
      Object.keys(state.__FEDERATION__.moduleInfo).filter(id =>
        /^r6_remote(:|$)/.test(id),
      ),
      [],
      'Closed fixture applications retained remote snapshots',
    );
    for (const app of apps)
      assert.deepEqual(
        state.__FEDERATION__.moduleInfo[app.name]?.remotesInfo || {},
        {},
        'Closed fixture application retained a remote version selection',
      );
    await fs.writeFile(
      path.join(root, 'result.json'),
      JSON.stringify({ passed: true, packages: packageAudit() }, null, 2),
    );
  } finally {
    held.resolve();
    await pendingRequest
      ?.then((response: Response) => response.body?.cancel())
      .catch(() => {});
    delete state.__r6Loader;
    delete state.__r6FormalMF;
    for (const app of apps) {
      await app.hostServer?.close();
      await app.manager?.close();
    }
    await asset.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 600000);
