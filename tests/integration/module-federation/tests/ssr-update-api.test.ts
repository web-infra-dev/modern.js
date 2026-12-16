import { test, beforeAll, afterAll } from '@rstest/core';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  nodeRequire,
  packageRequire,
  packageAudit,
} from './ssr-update/packages.mjs';
import {
  buildProductionHost,
  buildProductionReleases,
  startAssetServer,
  startHostProdServer,
} from './ssr-update/production-fixture.mjs';
import { updatePorts } from './ssr-update/ports.mjs';
import { verifyBrowser } from './ssr-update/browser';

const state = globalThis as any;
const previousNodeEnv = process.env.NODE_ENV;

let sharedRoot: string;
let assetServer: Awaited<ReturnType<typeof startAssetServer>>;
let assetResolvePath: (pathname: string) => string = pathname => pathname;
let assetOnFile: ((requested: string) => Promise<void>) | undefined;

beforeAll(async () => {
  process.env.NODE_ENV = 'production';
  const ports = await updatePorts();
  sharedRoot = await fs.mkdtemp(path.join(tmpdir(), 'mf-production-shared-'));
  await fs.writeFile(
    path.join(sharedRoot, 'packages.json'),
    JSON.stringify(packageAudit(), null, 2),
  );
  assetServer = await startAssetServer({
    root: sharedRoot,
    port: ports.assets,
    resolvePath: pathname => assetResolvePath(pathname),
    onFile: async requested => {
      await assetOnFile?.(requested);
    },
  });
  await buildProductionReleases({
    root: sharedRoot,
    assetURL: assetServer.url,
    formalAPI: true,
  });
}, 600000);

afterAll(async () => {
  await assetServer?.close();
  if (sharedRoot) await fs.rm(sharedRoot, { recursive: true, force: true });
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
});

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
};

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message = 'State transition timed out',
  timeoutMs = 10000,
) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('SSR updates retain old browser releases and drain streams, loaders and deferred work', async () => {
  assetResolvePath = pathname => pathname;
  assetOnFile = undefined;
  const assetURL = assetServer.url;
  const releases: Array<() => void> = [];
  const pendingUpdates: Promise<unknown>[] = [];
  const deferred = () => {
    const value = createDeferred();
    releases.push(value.resolve);
    return value;
  };
  const ports = await updatePorts();
  const { createSSRUpdateAdapter } = packageRequire(
    '@modern-js/plugin-module-federation/ssr-update',
  );
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mf-production-retain-'));
  await buildProductionHost({
    root,
    directory: 'host',
    name: 'r6_host',
    entry: `${assetURL}/v1/mf-manifest.json`,
    formalAPI: false,
  });
  const initial = {
    name: 'remote',
    entry: `${assetURL}/v1/mf-manifest.json`,
  };
  const adapter = createSSRUpdateAdapter({
    name: 'r6_host',
    entries: ['index'],
    hydration: { remotes: [initial] },
  });
  let application: any;
  let hostServer: Awaited<ReturnType<typeof startHostProdServer>> | undefined;
  let failValidation = false;
  let browserUpdate: any;
  let validationBarrier: any;
  let savedHTML: string;
  const targets = (version: string) => [
    {
      name: 'remote',
      entry: `${assetURL}/${version}/mf-manifest.json`,
      client: { entry: `${assetURL}/${version}/mf-manifest.json` },
    },
  ];
  try {
    hostServer = await startHostProdServer({
      root,
      port: ports.host,
      ssrApplication: {
        run: adapter.run,
        maxPendingRequests: 16,
        requestTimeoutMs: 500,
        drainTimeoutMs: 1000,
        requestPolicy({ request }: { request: Request }) {
          return new URL(request.url).searchParams.get('updatePolicy') === 'csr'
            ? 'csr'
            : 'wait';
        },
        onReady(a: any) {
          application = a;
        },
        resolveScope() {
          return ['index'];
        },
        reloadEntry: adapter.reload,
        async dispose(_: unknown, entries?: readonly string[]) {
          await adapter.dispose(entries);
        },
        async validate(resources: any) {
          if (failValidation) throw new Error('injected validation failure');
          if (validationBarrier) {
            validationBarrier.entered.resolve();
            await validationBarrier.release.promise;
          }
          adapter.prepareResources(resources);
        },
        async bypass(request: Request) {
          const url = new URL(request.url);
          if (url.pathname === '/' && url.searchParams.has('savedRelease'))
            return new Response(savedHTML, {
              headers: {
                'content-type': 'text/html',
                'cache-control': 'no-store',
              },
            });
          if (url.pathname === '/__live') return new Response('live');
          if (url.pathname === '/__ready')
            return new Response(application.status.phase, {
              status: application.status.phase === 'serving' ? 200 : 503,
            });
          if (url.pathname === '/__hold-update') {
            if (browserUpdate)
              return new Response('An update is already held', {
                status: 409,
              });
            validationBarrier = {
              entered: deferred(),
              release: deferred(),
            };
            browserUpdate = adapter.updateRemotes(application, targets('v1'));
            void browserUpdate.catch(() => {});
            await Promise.race([
              validationBarrier.entered.promise,
              browserUpdate.then(() => {
                throw new Error('Update missed its publication barrier');
              }),
            ]);
            return Response.json(application.status);
          }
          if (url.pathname === '/__release-update') {
            if (!browserUpdate)
              return new Response('No held update', { status: 409 });
            validationBarrier.release.resolve();
            const result = await browserUpdate;
            browserUpdate = undefined;
            validationBarrier = undefined;
            return Response.json(result);
          }
          if (url.pathname === '/__update') {
            const version = url.searchParams.get('v') || 'v2';
            if (!['v1', 'v2'].includes(version))
              return new Response('Expected v1 or v2', { status: 400 });
            try {
              const result = await adapter.updateRemotes(
                application,
                targets(version),
              );
              return Response.json(result);
            } catch (e: any) {
              console.error(e);
              return new Response(String(e.stack), { status: 500 });
            }
          }
        },
      },
    });
    const hostURL = hostServer.url;
    const originalAddress = hostServer.address;
    const originalPID = process.pid;
    const response = await fetch(`${hostURL}/`);
    const html = await response.text();
    savedHTML = html;
    assert.equal(response.status, 200);
    assert.ok(html.includes('v1'));
    await verifyBrowser(hostURL);

    const update = (version = 'v2') => {
      const pending = adapter.updateRemotes(application, targets(version));
      pendingUpdates.push(pending);
      void pending.catch(() => {});
      return pending;
    };
    const health = async (ready: number) => {
      assert.equal((await fetch(`${hostURL}/__live`)).status, 200);
      assert.equal((await fetch(`${hostURL}/__ready`)).status, ready);
    };
    const data = await fetch(`${hostURL}/?__loader=page`);
    assert.equal(data.status, 200);
    assert.match(await data.text(), /loader-ready/);
    const action = await fetch(`${hostURL}/?__loader=page`, {
      method: 'POST',
      body: 'action-payload',
    });
    assert.equal(action.status, 200);
    assert.match(await action.text(), /action-payload/);

    const stream = deferred();
    const started = deferred();
    state.__r6Stream = {
      promise: stream.promise,
      started: started.resolve,
    };
    const responseStream = await fetch(`${hostURL}/`, {
      signal: AbortSignal.timeout(5000),
      headers: {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
        'x-should-stream-all': 'false',
      },
    });
    const reader = responseStream.body!.getReader();
    await started.promise;
    const first = await reader.read();
    assert.equal(first.done, false);
    const streamUpdate = update('v2');
    await waitFor(
      () => application.status.phase === 'draining',
      'stream drain timed out',
      5000,
    );
    await health(503);
    const fallback = await fetch(`${hostURL}/?updatePolicy=csr`);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.get('x-modernjs-render'), 'client');
    const fallbackHTML = await fallback.text();
    assert.equal(fallbackHTML.includes('id="remote-counter"'), false);
    const fallbackRelease = JSON.parse(
      fallbackHTML.match(/data-modern-mf-release>(.*?)<\/script>/)![1],
    );
    assert.ok(fallbackRelease.remotes[0].entry.includes('/v1/'));
    assert.equal(
      (await fetch(`${hostURL}/?updatePolicy=csr&__loader=page`)).status,
      503,
    );
    stream.resolve();
    delete state.__r6Stream;
    while (!(await reader.read()).done) {}
    await streamUpdate;
    await health(200);
    await update('v1');

    const held = deferred();
    const entered = deferred();
    state.__r6Loader = async () => {
      entered.resolve();
      await held.promise;
    };
    const abort = new AbortController();
    const heldRequest = fetch(`${hostURL}/?__loader=page`, {
      signal: abort.signal,
    }).catch(e => e);
    await entered.promise;
    const heldUpdate = update('v2');
    const rejectedUpdate = heldUpdate.catch((e: unknown) => e);
    await waitFor(
      () => application.status.phase === 'draining',
      'loader drain timed out',
      5000,
    );
    abort.abort();
    await heldRequest;
    const queuedAbort = new AbortController();
    const cancelled = fetch(`${hostURL}/`, {
      signal: queuedAbort.signal,
    }).catch(error => error);
    await waitFor(
      () => application.status.pendingRequests === 1,
      'pending queue count 1',
      5000,
    );
    queuedAbort.abort();
    await cancelled;
    await waitFor(
      () => application.status.pendingRequests === 0,
      'pending queue count 0',
      5000,
    );
    const actionCount = state.__r6Actions;
    const queued = Array.from({ length: 16 }, (_, index) =>
      fetch(
        index === 0 ? `${hostURL}/?__loader=page` : `${hostURL}/`,
        index === 0 ? { method: 'POST', body: 'must-not-run' } : {},
      ).then(async r => {
        await r.text();
        return r.status;
      }),
    );
    await waitFor(
      () => application.status.pendingRequests === 16,
      'pending queue full',
      5000,
    );
    const overflow = await fetch(`${hostURL}/`);
    assert.equal(overflow.status, 503);
    await overflow.text();
    assert.ok((await Promise.all(queued)).every(code => code === 503));
    assert.equal(state.__r6Actions, actionCount);
    const drainFailure: any = await rejectedUpdate;
    assert.ok(drainFailure instanceof Error);
    assert.match(drainFailure.message, /drain/i);
    assert.equal(adapter.status(application).phase, 'failed');
    held.resolve();
    delete state.__r6Loader;
    await waitFor(
      () => application.status.activeRequests === 0,
      'activeRequests 0',
      5000,
    );
    await update('v2');
    await health(200);

    state.__r6Loader = async () => {
      await assert.rejects(update('v1'));
    };
    const reentry = await fetch(`${hostURL}/?__loader=page`);
    assert.equal(reentry.status, 200);
    await reentry.text();
    delete state.__r6Loader;

    const deferredProducer = deferred();
    const revision = (adapter.status(application)?.revision ?? 0) + 1;
    const deferredTargets = targets('v1');
    const generation = application.status.generation;
    let receipt: any;
    assert.equal(
      await adapter.shouldUpdateRemotes(application, deferredTargets, {
        revision,
      }),
      true,
    );
    state.__r6Loader = async () => {
      receipt = adapter.updateRemotes(application, deferredTargets, {
        revision,
        defer: 'after-response',
      });
      assert.equal(typeof receipt.then, 'undefined');
      assert.equal(receipt.phase, 'scheduled');
      await deferredProducer.promise;
    };
    const deferredAbort = new AbortController();
    const deferredRequest = fetch(`${hostURL}/?__loader=page`, {
      signal: deferredAbort.signal,
    }).catch(error => error);
    await waitFor(() => receipt !== undefined, 'receipt scheduled', 5000);
    assert.equal(receipt.phase, 'scheduled');
    assert.equal(receipt.revision, revision);
    assert.equal(application.status.phase, 'serving');
    assert.equal(application.status.generation, generation);
    assert.equal(adapter.status(application).mutationStarted, false);
    assert.equal(
      await adapter.shouldUpdateRemotes(application, deferredTargets, {
        revision,
      }),
      true,
    );
    deferredAbort.abort();
    await deferredRequest;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(application.status.activeRequests, 1);
    assert.equal(adapter.status(application).phase, 'scheduled');
    assert.equal(adapter.status(application).mutationStarted, false);
    delete state.__r6Loader;
    deferredProducer.resolve();
    await waitFor(
      () => adapter.status(application).phase === 'applied',
      'deferred applied',
      5000,
    );
    assert.equal(adapter.status(application).appliedRevision, revision);
    assert.equal(
      await adapter.shouldUpdateRemotes(application, deferredTargets, {
        revision,
      }),
      false,
    );
    assert.equal(
      await adapter.shouldUpdateRemotes(application, deferredTargets, {
        revision: revision - 1,
      }),
      false,
    );
    const deferredFresh = await fetch(`${hostURL}/`);
    assert.equal(deferredFresh.status, 200);
    assert.match(await deferredFresh.text(), /id="remote-counter"[^>]*>v1:/);

    await update('v2');
    const runtimeHost = [...adapter.owner.instances][0];
    runtimeHost.registerRemotes([
      { name: 'runtime_only', entry: `${assetURL}/v1/mf-manifest.json` },
    ]);
    const dynamic = await adapter.updateRemotes(application, [
      {
        name: 'runtime_only',
        entry: `${assetURL}/v2/mf-manifest.json`,
        client: { entry: `${assetURL}/v2/mf-manifest.json` },
      },
    ]);
    assert.equal(dynamic.mode, 'application');
    state.__r6Loader = async () => {
      const host = [...adapter.owner.instances][0];
      const dynamicName = ['runtime', 'only'].join('_');
      const loaded = await host.loadRemote(dynamicName + '/Counter');
      assert.equal(loaded.release, 'v2');
    };
    const dynamicData = await fetch(`${hostURL}/?__loader=page`);
    const dynamicBody = await dynamicData.text();
    assert.equal(dynamicData.status, 200, dynamicBody);
    delete state.__r6Loader;

    failValidation = true;
    const failed: any = await update('v1').catch((e: unknown) => e);
    assert.ok(failed instanceof Error);
    assert.match(String(failed), /injected validation failure|recovery failed/);
    assert.equal(adapter.status(application).phase, 'failed');
    assert.equal(application.status.phase, 'unavailable');
    await health(503);
    const unavailable = await fetch(`${hostURL}/`);
    assert.equal(unavailable.status, 503);
    await unavailable.text();
    failValidation = false;
    const recovered = await update('v1');
    assert.equal(recovered.mode, 'application');
    await health(200);
    assert.equal(process.pid, originalPID);
    assert.deepEqual(hostServer.server.address(), originalAddress);
    assert.equal(application.status.activeRequests, 0);
    assert.equal(application.status.pendingRequests, 0);
  } finally {
    for (const release of releases) release();
    await Promise.allSettled(pendingUpdates);
    validationBarrier?.release.resolve();
    await browserUpdate?.catch(() => {});
    await hostServer?.close();
    await adapter.dispose(undefined, { preserveRemotes: false });
    const { destroyNodeInstance } = packageRequire(
      '@module-federation/node/lifecycle',
    );
    for (const inst of [...(state.__FEDERATION__?.__INSTANCES__ || [])]) {
      if (inst.name === 'r6_remote' || inst.name === 'r6_host') {
        await destroyNodeInstance(inst);
      }
    }
    await fs.rm(root, { recursive: true, force: true });
    delete state.__r6Actions;
    delete state.__r6Loader;
    delete state.__r6Stream;
  }
}, 600000);

test.each([false, true])(
  'production cache updates with asyncStartup=%s support no-op, rollback and deferred publication',
  async (asyncStartup: boolean) => {
    const ports = await updatePorts();
    const { createSSRUpdateServerPlugin } = packageRequire(
      '@modern-js/plugin-module-federation/ssr-update',
    );
    const root = await fs.mkdtemp(path.join(tmpdir(), 'mf-formal-production-'));
    const assetURL = assetServer.url;
    const entry = `${assetURL}/current/mf-manifest.json`;
    let published = 'v1';
    let manifestReads = 0;
    let hostServer: Awaited<ReturnType<typeof startHostProdServer>> | undefined;
    let manager: any;
    let flipDuringUpdate = false;
    let pinnedDuringUpdate = false;
    let releaseDelayedChunk!: () => void;
    const delayedChunk = new Promise<void>(resolve => {
      releaseDelayedChunk = resolve;
    });
    let waitingForChunk = false;
    let delayedPage: Promise<string> | undefined;
    let publication: Promise<any> | undefined;

    assetResolvePath = pathname => {
      if (pathname === '/current/mf-manifest.json') {
        manifestReads++;
        return `/${published}/mf-manifest.json`;
      }
      return pathname;
    };
    assetOnFile = async requested => {
      if (
        requested.startsWith('/v1/bundles/') &&
        requested.includes('__federation_expose_Delayed')
      ) {
        waitingForChunk = true;
        await delayedChunk;
      }
    };

    try {
      await buildProductionHost({
        root,
        directory: 'host',
        name: 'r6_host',
        entry,
        formalAPI: true,
        asyncStartup,
      });
      const initial = { name: 'r6_remote', alias: 'remote', entry };
      const target = (version: string) => ({
        name: 'remote',
        entry,
        client: { entry: `${assetURL}/${version}/mf-manifest.json` },
      });
      const plugin = createSSRUpdateServerPlugin({
        name: 'r6_host',
        remotes: [initial],
        hydration: {
          remotes: [
            { name: 'r6_remote', entry: `${assetURL}/v1/mf-manifest.json` },
          ],
        },
        application: { requestTimeoutMs: 5000, drainTimeoutMs: 5000 },
        onReady(value: any) {
          manager = value;
        },
        async invalidate(targets: any[]) {
          if (!flipDuringUpdate) return;
          flipDuringUpdate = false;
          assert.match(targets[0].manifest.metaData.publicPath, /\/v2\//);
          published = 'v1';
          pinnedDuringUpdate = true;
        },
      });
      hostServer = await startHostProdServer({
        root,
        port: ports.host,
        plugins: [plugin],
      });
      const hostURL = hostServer.url;
      const address = hostServer.address;
      const pid = process.pid;
      const readPage = async (expected: string) => {
        const response = await fetch(hostURL);
        assert.equal(response.status, 200);
        const html = await response.text();
        assert.ok(
          html.includes(`>${expected}:`),
          `Expected ${expected} Counter in HTML`,
        );
        const match = html.match(/data-modern-mf-release>(.*?)<\/script>/);
        assert.ok(
          match,
          'Automatic SSR owner did not publish browser release metadata',
        );
        const release = JSON.parse(match[1]);
        assert.ok(
          release.remotes.some(
            (remote: any) =>
              remote.entry === `${assetURL}/${expected}/mf-manifest.json`,
          ),
        );
        return html;
      };
      await readPage('v1');
      assert.ok(manager, 'Automatic server owner was not registered');
      const { shouldUpdateRemote, updateRemotes } = state.__r6FormalMF;
      const runtime = () =>
        state.__FEDERATION__.__INSTANCES__.find(
          (instance: any) => instance.name === 'r6_host',
        );
      const initialRuntime = runtime();
      assert.ok(initialRuntime);
      const bundlePath = path.join(root, 'host/dist/bundles/index.js');
      const startup = nodeRequire(bundlePath);
      const initialEntry = await startup;
      assert.equal(typeof initialEntry.loadSSR, 'function');
      const initialHandler = (await initialEntry.loadSSR()).requestHandler;
      assert.equal(
        await shouldUpdateRemote(
          { name: 'remote', entry },
          { application: 'r6_host', revalidate: true },
        ),
        false,
      );
      published = 'v2';
      const readsBeforeIdle = manifestReads;
      await new Promise(resolve => setTimeout(resolve, 600));
      await readPage('v1');
      assert.equal(
        manifestReads,
        readsBeforeIdle,
        'Production unexpectedly polled the mutable manifest',
      );
      const check = shouldUpdateRemote(
        { name: 'remote', entry },
        { revalidate: true },
      );
      assert.equal(typeof check.then, 'function');
      assert.equal(await check, true);
      assert.equal(
        runtime(),
        initialRuntime,
        'Checking mutated the active runtime',
      );
      await readPage('v1');
      delayedPage = fetch(`${hostURL}/client`).then(response =>
        response.text(),
      );
      void delayedPage.catch(() => {});
      await waitFor(
        () => waitingForChunk,
        'MF Node did not request the delayed producer chunk',
      );
      flipDuringUpdate = true;
      publication = updateRemotes([target('v2')], { revalidate: true });
      void publication.catch(() => {});
      await waitFor(
        () => manager.status()?.application.phase === 'draining',
        'draining phase timed out',
      );
      assert.equal(pinnedDuringUpdate, false);
      releaseDelayedChunk();
      assert.match(await delayedPage, /v1:delayed-remote/);
      const updated = await publication;
      assert.equal(updated.changed, true);
      assert.equal(updated.mode, 'entries', updated.reasons?.join(', '));
      assert.equal(nodeRequire(bundlePath), startup);
      assert.notEqual(
        (await initialEntry.loadSSR()).requestHandler,
        initialHandler,
      );
      assert.equal(pinnedDuringUpdate, true);
      assert.equal(published, 'v1');
      await readPage('v2');
      assert.match(
        await (await fetch(`${hostURL}/client`)).text(),
        /v2:delayed-remote/,
      );
      published = 'v2';
      assert.equal(
        await shouldUpdateRemote(target('v2'), { revalidate: true }),
        false,
      );
      const afterUpdateRuntime = runtime();
      const noOp = await updateRemotes([target('v2')], { revalidate: true });
      assert.equal(noOp.changed, false);
      assert.equal(runtime(), afterUpdateRuntime, 'No-op rebuilt the runtime');
      await readPage('v2');
      published = 'v1';
      const rollback = await updateRemotes([target('v1')], {
        revalidate: true,
      });
      assert.equal(rollback.changed, true);
      await readPage('v1');

      let receipt: any;
      published = 'v2';
      state.__r6Loader = async (request: Request) => {
        if (request.headers.get('x-formal-defer') !== '1') return;
        await assert.rejects(
          updateRemotes([target('v2')]),
          /Cannot update SSR from a request being drained/,
        );
        receipt = updateRemotes([target('v2')], { defer: 'after-response' });
        assert.equal(receipt.phase, 'scheduled');
        assert.equal(typeof receipt.then, 'undefined');
      };
      const loader = await fetch(`${hostURL}/?__loader=page`, {
        headers: { 'x-formal-defer': '1' },
      });
      const loaderBody = await loader.text();
      assert.equal(loader.status, 200, loaderBody);
      assert.match(loaderBody, /loader-ready/);
      assert.ok(receipt?.operationId);
      await waitFor(async () => {
        const status = manager.status();
        return (
          status?.operationId === receipt.operationId &&
          status.phase === 'applied'
        );
      }, 'Deferred publication did not complete');
      delete state.__r6Loader;
      await readPage('v2');
      for (let i = 0; i < 2; i++) {
        published = i % 2 === 0 ? 'v1' : 'v2';
        const result = await updateRemotes([target(published)], {
          revalidate: true,
        });
        assert.equal(result.mode, 'entries', result.reasons?.join(', '));
        assert.equal(nodeRequire(bundlePath), startup);
        await readPage(published);
      }
      assert.equal(process.pid, pid);
      assert.deepEqual(hostServer.server.address(), address);
    } finally {
      releaseDelayedChunk();
      assetResolvePath = pathname => pathname;
      assetOnFile = undefined;
      await Promise.allSettled([delayedPage, publication]);
      delete state.__r6Loader;
      delete state.__r6FormalMF;
      await hostServer?.close();
      await manager?.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  600000,
);
