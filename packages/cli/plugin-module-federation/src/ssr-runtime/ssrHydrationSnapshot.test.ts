import {
  createInstance,
  helpers,
} from '@module-federation/enhanced/runtime';
import { afterEach, describe, expect, it } from '@rstest/core';
import ssrConsumed from '../cli/mfRuntimePlugins/ssr-consumed';
import ssrRelease, {
  syncConsumedSsrSnapshots,
} from '../cli/mfRuntimePlugins/ssr-release';
import {
  CONSUMED_SSR_TRACKER_SYMBOL,
  CURRENT_SSR_REQUEST_SYMBOL,
  DISCOVERY_HYDRATED_KEYS_SYMBOL,
  DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL,
  buildNextConsumedSnapshotScript,
  clearCompiledConsumedHost,
  ensureRequestConsumedState,
  recordConsumedSSRRemote,
  stashPendingRemoteSnapshot,
} from './ssrConsumedTracker';
import {
  DISCOVERY_DATA_SCRIPT_ID,
  SSR_SNAPSHOT_SCRIPT_ATTR,
  extractExistingDiscoveryKeys,
  extractExistingDiscoverySnapshot,
  mergeConsumedSsrSnapshot,
  selectConsumedGlobalSnapshot,
} from './ssrHydrationSnapshot';

const originalFederation = (globalThis as any).__FEDERATION__;
const originalDocument = (globalThis as any).document;
const originalWindow = (globalThis as any).window;

afterEach(() => {
  if (originalFederation === undefined) {
    delete (globalThis as any).__FEDERATION__;
  } else {
    (globalThis as any).__FEDERATION__ = originalFederation;
  }
  if (originalDocument === undefined) {
    delete (globalThis as any).document;
  } else {
    (globalThis as any).document = originalDocument;
  }
  if (originalWindow === undefined) {
    delete (globalThis as any).window;
  } else {
    (globalThis as any).window = originalWindow;
  }
  delete (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL];
  delete (globalThis as any)[CONSUMED_SSR_TRACKER_SYMBOL];
});

describe('ssrHydrationSnapshot & ssrConsumedTracker', () => {
  it('selects only consumed SSR remotes + transitive dependencies + slimmed host remotesInfo and sanitizes server fields', () => {
    const globalModuleInfo = {
      extendInfos: { sid: 'sid-100', region: 'ap-southeast-1' },
      'app:host:1.0.0': {
        version: '1.0.0',
        remotesInfo: {
          'app:@ark/model-square': { matchedVersion: '4280' },
          'app:@ark/unused-billing': { matchedVersion: '9001' },
        },
      },
      'app:@ark/model-square:4280': {
        name: '@ark/model-square',
        version: '4280',
        buildVersion: 'v4280',
        remoteEntry: 'https://cdn.example.com/model-square/remoteEntry.js',
        publicPath: 'https://cdn.example.com/model-square/',
        ssrRemoteEntry: 'https://internal.ssr/model-square/ssr.js',
        ssrPublicPath: 'https://internal.ssr/model-square/',
        remotesInfo: {
          'bnpm:@ark/shared-card': { matchedVersion: '2.1.0' },
        },
      },
      '@ark/model-square:deploy_channel': 'prod',
      'bnpm:@ark/shared-card:2.1.0': {
        name: '@ark/shared-card',
        version: '2.1.0',
        remoteEntry: 'https://cdn.example.com/shared-card/remoteEntry.js',
        ssrRemoteEntry: 'https://internal.ssr/shared-card/ssr.js',
      },
      'app:@ark/unused-billing:9001': {
        name: '@ark/unused-billing',
        version: '9001',
        remoteEntry: 'https://cdn.example.com/billing/remoteEntry.js',
      },
      '@ark/secret-remote:1.0.0': {
        name: '@ark/secret-remote',
        version: '1.0.0',
        remoteEntry: 'https://user:secret@cdn.example.com/secret.js',
      },
    };

    const consumedRemotes = new Map([
      ['@ark/model-square', { name: '@ark/model-square', version: '4280' }],
      ['@ark/secret-remote', { name: '@ark/secret-remote', version: '1.0.0' }],
    ]);

    const slice = selectConsumedGlobalSnapshot({
      consumedRemotes,
      globalModuleInfo,
      hostNames: ['host'],
    });

    expect(Object.keys(slice).sort()).toEqual([
      '@ark/model-square:4280',
      '@ark/shared-card:2.1.0',
      'host:1.0.0',
    ]);
    expect(slice['@ark/model-square:4280']).not.toHaveProperty(
      'ssrRemoteEntry',
    );
    expect(slice['@ark/model-square:4280']).not.toHaveProperty('ssrPublicPath');
    expect(slice['@ark/shared-card:2.1.0']).not.toHaveProperty(
      'ssrRemoteEntry',
    );
    expect(slice['host:1.0.0']).toEqual({
      version: '1.0.0',
      remotesInfo: {
        '@ark/model-square': { matchedVersion: '4280' },
      },
    });
  });

  it('merges SSR-consumed snapshot with highest priority while preserving client incremental backfill', () => {
    const ssrSnapshot = {
      'host:1.0.0': {
        version: '1.0.0',
        remotesInfo: {
          '@ark/model-square': { matchedVersion: '4280' },
        },
      },
      '@ark/model-square': {
        name: '@ark/model-square',
        version: '4280',
        remoteEntry: 'https://cdn.example.com/model-square/4280.js',
      },
    };

    const newerClientSnapshot = {
      extendInfos: { sid: 'sid-newer' },
      'app:host:1.0.0': {
        version: '1.0.0',
        remotesInfo: {
          'app:@ark/model-square': { matchedVersion: '4281' },
          'app:@ark/billing': { matchedVersion: '9002' },
        },
      },
      'app:@ark/model-square': {
        name: '@ark/model-square',
        version: '4281',
        remoteEntry: 'https://cdn.example.com/model-square/4281.js',
      },
      'app:@ark/billing': {
        name: '@ark/billing',
        version: '9002',
        remoteEntry: 'https://cdn.example.com/billing/9002.js',
      },
    };

    const merged = mergeConsumedSsrSnapshot(ssrSnapshot, newerClientSnapshot);

    // SSR-consumed remote keeps SSR's version 4280 for hydration safety.
    expect(merged['@ark/model-square'].version).toBe('4280');
    // Unconsumed client remote is preserved as incremental backfill for CSR navigation.
    expect(merged['@ark/billing'].version).toBe('9002');
    // Consumer remotesInfo preserves non-SSR entries while pinning SSR-rendered entries.
    expect(merged['host:1.0.0'].remotesInfo).toEqual({
      '@ark/model-square': { matchedVersion: '4280' },
      '@ark/billing': { matchedVersion: '9002' },
    });
  });

  it('tracks per-request dynamic & static build remotes, deduplicates discovery keys, and emits streaming deltas', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostOrigin = {
      name: 'host',
      options: {
        name: 'host',
        remotes: [{ name: '@ark/static-nav', alias: 'nav' }],
      },
    };
    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin],
      moduleInfo: {
        '@ark/static-nav': {
          name: '@ark/static-nav',
          version: '1.0.0',
          remoteEntry: 'https://cdn.example.com/nav/1.0.0.js',
        },
        '@ark/discovered-app': {
          name: '@ark/discovered-app',
          version: '2.0.0',
          remoteEntry: 'https://cdn.example.com/discovered/2.0.0.js',
        },
        '@ark/suspense-widget': {
          name: '@ark/suspense-widget',
          version: '3.0.0',
          remoteEntry: 'https://cdn.example.com/widget/3.0.0.js',
        },
      },
    };

    // Request 1: loads compile-time static remote + discovered remote in shell, then suspense remote later.
    const req1: Record<string | symbol, any> = {
      [DISCOVERY_HYDRATED_KEYS_SYMBOL]: () => ['app:@ark/discovered-app'],
      [DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL]: () => ({
        'app:@ark/discovered-app': {
          name: '@ark/discovered-app',
          version: '2.0.0',
          remoteEntry: 'https://cdn.example.com/discovered/2.0.0.js',
        },
      }),
    };
    activeReq = req1;
    ensureRequestConsumedState(req1);

    stashPendingRemoteSnapshot(hostOrigin, 'nav', {
      version: '1.0.0',
      remoteEntry: 'https://cdn.example.com/nav/1.0.0.js',
    });
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'nav' },
      options: { from: 'build' },
    });
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: '@ark/discovered-app' },
      options: { from: 'runtime' },
    });

    const shellScript = buildNextConsumedSnapshotScript({
      request: req1,
      nonce: 'n-1',
    });
    expect(shellScript).toContain(SSR_SNAPSHOT_SCRIPT_ATTR);
    expect(shellScript).toContain('nonce="n-1"');
    expect(shellScript).toContain('@ark/static-nav');
    // Deduplicated because already serialized in __MODERN_DISCOVERY_DATA__!
    expect(shellScript).not.toContain('@ark/discovered-app');
    expect(shellScript).not.toContain('@ark/suspense-widget');

    // No new remotes yet -> empty delta
    expect(buildNextConsumedSnapshotScript({ request: req1 })).toBe('');

    // Late <Suspense> boundary loads @ark/suspense-widget
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: '@ark/suspense-widget' },
      options: { from: 'runtime' },
    });
    const streamDelta = buildNextConsumedSnapshotScript({ request: req1 });
    expect(streamDelta).toContain('@ark/suspense-widget');
    expect(streamDelta).not.toContain('@ark/static-nav');

    // Request 2 on same generation automatically retains static `from: 'build'` remote
    // (because Rspack caches the static import module without re-running loadRemote),
    // while NOT leaking Request 1's runtime @ark/suspense-widget!
    const req2 = {};
    activeReq = req2;
    ensureRequestConsumedState(req2);
    const req2Script = buildNextConsumedSnapshotScript({ request: req2 });
    expect(req2Script).toContain('@ark/static-nav');
    expect(req2Script).not.toContain('@ark/suspense-widget');

    // Disposing the host clears compiled static remote tracking.
    clearCompiledConsumedHost(hostOrigin);
    const req3 = {};
    activeReq = req3;
    ensureRequestConsumedState(req3);
    expect(buildNextConsumedSnapshotScript({ request: req3 })).toBe('');

    // Also verify HTML-based discovery key extraction
    const htmlKeys = extractExistingDiscoveryKeys(
      `<head><script id="${DISCOVERY_DATA_SCRIPT_ID}" type="application/json">{"moduleInfo":{"app:@ark/discovered-app":{"version":"2.0.0"}}}</script></head>`,
    );
    expect([...htmlKeys]).toEqual(['@ark/discovered-app']);
  });

  it('hydrates both __MODERN_DISCOVERY_DATA__ and incremental data-modern-mf-ssr-snapshot scripts in ssr-release with SSR priority', () => {
    const scripts: Array<{
      textContent: string;
      attrs: Map<string, string>;
      hasAttribute(name: string): boolean;
      setAttribute(name: string, val: string): void;
    }> = [];
    const makeScript = (payload: unknown) => {
      const attrs = new Map<string, string>([[SSR_SNAPSHOT_SCRIPT_ATTR, '']]);
      return {
        textContent: JSON.stringify(payload),
        attrs,
        hasAttribute: (n: string) => attrs.has(n),
        setAttribute: (n: string, v: string) => {
          attrs.set(n, v);
        },
      };
    };

    scripts.push(
      makeScript({
        moduleInfo: {
          '@ark/shell-remote': {
            name: '@ark/shell-remote',
            version: '1.0.0',
            remoteEntry: 'https://cdn.example.com/shell/1.0.0.js',
          },
        },
      }),
    );

    const discoveryEl = {
      textContent: JSON.stringify({
        sid: 'sid-1',
        moduleInfo: {
          '@ark/discovery-remote': {
            name: '@ark/discovery-remote',
            version: '2.0.0',
            remoteEntry: 'https://cdn.example.com/disc/2.0.0.js',
          },
        },
      }),
    };

    (globalThis as any).window = {};
    (globalThis as any).document = {
      getElementById: (id: string) =>
        id === DISCOVERY_DATA_SCRIPT_ID ? discoveryEl : null,
      querySelectorAll: (sel: string) => {
        if (sel === `script[${SSR_SNAPSHOT_SCRIPT_ATTR}]`) return scripts;
        return [];
      },
    };

    // Simulate client having newer conflicting snapshot + extra CSR-only module
    (globalThis as any).__FEDERATION__ = {
      moduleInfo: {
        '@ark/shell-remote': {
          name: '@ark/shell-remote',
          version: '9.9.9',
          remoteEntry: 'https://cdn.example.com/shell/9.9.9.js',
        },
        '@ark/discovery-remote': {
          name: '@ark/discovery-remote',
          version: '9.9.9',
          remoteEntry: 'https://cdn.example.com/disc/9.9.9.js',
        },
        '@ark/csr-only': {
          name: '@ark/csr-only',
          version: '5.0.0',
          remoteEntry: 'https://cdn.example.com/csr/5.0.0.js',
        },
      },
    };

    const plugin = ssrRelease();
    plugin.beforeInit?.({
      userOptions: { name: 'host', remotes: [] },
    } as any);

    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['@ark/shell-remote']
        .version,
    ).toBe('1.0.0');
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['@ark/discovery-remote']
        .version,
    ).toBe('2.0.0');
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['@ark/csr-only'].version,
    ).toBe('5.0.0');

    // Simulate streaming <Suspense> appending a new snapshot script tag before beforeLoadRemote
    scripts.push(
      makeScript({
        moduleInfo: {
          '@ark/stream-suspense': {
            name: '@ark/stream-suspense',
            version: '3.0.0',
            remoteEntry: 'https://cdn.example.com/suspense/3.0.0.js',
          },
        },
      }),
    );

    syncConsumedSsrSnapshots();
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['@ark/stream-suspense']
        .version,
    ).toBe('3.0.0');
  });

  it('uses SDK getLoadedGlobalModuleInfo with __INSTANCES__ moduleCache for exact multi-version extraction and Vmok consumer merge', () => {
    const globalModuleInfo = {
      'app:@vmok-e2e/edenx-demo-app1': {
        buildVersion: '1.0.0.100',
        remoteEntry: 'host-entry.js',
        remotesInfo: {
          'app:@vmok-e2e/ssr-remote': { matchedVersion: 'deploy_channel' },
          'app:@goofy/app2': { matchedVersion: '0.4.178' },
        },
      },
      'app:@vmok-e2e/ssr-remote:deploy_channel': {
        version: 'deploy_channel',
        buildVersion: '1.0.0.2299',
        remoteEntry: 'ssr-remote.new.js',
        ssrRemoteEntry: 'internal-ssr.js',
        ssrPublicPath: 'https://internal.ssr/',
        publicPath: 'https://cdn.example.com/ssr-remote/',
        remotesInfo: {},
      },
      'app:@goofy/app2:0.4.178': {
        version: '0.4.178',
        remoteEntry: 'app2.js',
        publicPath: 'https://cdn.example.com/app2/',
        remotesInfo: {},
      },
      'app:@goofy/app2:0.0.179': {
        version: '0.0.179',
        remoteEntry: 'app2-old.js',
        publicPath: 'https://cdn.example.com/app2/',
        remotesInfo: {},
      },
    };

    const instances = [
      {
        name: '@vmok-e2e/edenx-demo-app1',
        moduleCache: new Map([
          [
            '@vmok-e2e/ssr-remote',
            {
              remoteInfo: {
                name: '@vmok-e2e/ssr-remote',
                version: 'deploy_channel',
              },
            },
          ],
        ]),
      },
    ];

    const slice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([
        [
          '@vmok-e2e/ssr-remote',
          { name: '@vmok-e2e/ssr-remote', version: 'deploy_channel' },
        ],
      ]),
      globalModuleInfo,
      hostNames: ['@vmok-e2e/edenx-demo-app1'],
      instances,
    });

    expect(Object.keys(slice).sort()).toEqual([
      '@vmok-e2e/edenx-demo-app1',
      '@vmok-e2e/ssr-remote:deploy_channel',
    ]);
    expect(slice['@vmok-e2e/ssr-remote:deploy_channel']).not.toHaveProperty(
      'ssrRemoteEntry',
    );
    expect(slice['@vmok-e2e/ssr-remote:deploy_channel']).toMatchObject({
      buildVersion: '1.0.0.2299',
      remoteEntry: 'ssr-remote.new.js',
    });

    // Merging back into client globalModuleInfo preserves top-level consumer's own fields
    // (even when the consumer carries remoteEntry) and merges remotesInfo with SSR priority.
    const merged = mergeConsumedSsrSnapshot(slice, {
      'app:@vmok-e2e/edenx-demo-app1': {
        buildVersion: '1.0.0.100',
        remoteEntry: 'client-host-entry.js',
        remotesInfo: {
          'app:@vmok-e2e/ssr-remote': { matchedVersion: 'old_channel' },
          'app:@goofy/app2': { matchedVersion: '0.4.178' },
        },
      },
      'app:@goofy/app2:0.4.178': globalModuleInfo['app:@goofy/app2:0.4.178'],
    });

    expect(merged['@vmok-e2e/edenx-demo-app1']).toEqual({
      buildVersion: '1.0.0.100',
      remoteEntry: 'client-host-entry.js',
      remotesInfo: {
        '@vmok-e2e/ssr-remote': { matchedVersion: 'deploy_channel' },
        '@goofy/app2': { matchedVersion: '0.4.178' },
      },
    });
    expect(merged['@vmok-e2e/ssr-remote:deploy_channel']).toMatchObject({
      buildVersion: '1.0.0.2299',
      remoteEntry: 'ssr-remote.new.js',
    });
    expect(merged['@goofy/app2:0.4.178']).toBeDefined();
  });

  it('does not leak indirect dependencies cached on unrelated historical producer instances into current request HTML', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostOrigin = {
      name: 'host',
      options: { name: 'host' },
      moduleCache: new Map([
        ['billing', { remoteInfo: { name: 'billing', version: '1' } }],
      ]),
    };
    const historicalShopInstance = {
      name: 'shop',
      options: { name: 'shop', version: '1' },
      moduleCache: new Map([
        ['other', { remoteInfo: { name: 'other', version: '1' } }],
      ]),
    };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin, historicalShopInstance],
      moduleInfo: {
        host: {
          remotesInfo: {
            billing: { matchedVersion: '1' },
            shop: { matchedVersion: '1' },
          },
        },
        'billing:1': {
          name: 'billing',
          version: '1',
          remoteEntry: 'billing.js',
          remotesInfo: {},
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'shop.js',
          remotesInfo: {
            other: { matchedVersion: '1' },
          },
        },
        'other:1': {
          name: 'other',
          version: '1',
          remoteEntry: 'other.js',
          remotesInfo: {},
        },
      },
    };

    const req: Record<string | symbol, any> = {};
    activeReq = req;
    ensureRequestConsumedState(req);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'billing', version: '1' },
      options: { from: 'runtime' },
    });

    const script = buildNextConsumedSnapshotScript({ request: req });
    expect(script).toContain('"billing:1"');
    expect(script).toContain('"host"');
    expect(script).not.toContain('"shop:1"');
    expect(script).not.toContain('"other:1"');
  });

  it('anchors direct consumed remotes to request-captured version/entry/snapshot even if process cache drifts before flush', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostOrigin = {
      name: 'host',
      options: { name: 'host' },
      moduleCache: new Map([
        // Process cache drifted to shop:2 before streaming flush
        ['shop', { remoteInfo: { name: 'shop', version: '2' } }],
      ]),
    };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin],
      moduleInfo: {
        host: {
          remotesInfo: {
            // Host pointer also drifted to shop:2 before streaming flush
            shop: { matchedVersion: '2' },
          },
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'one.js',
          remotesInfo: {},
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'two.js',
          remotesInfo: {},
        },
      },
    };

    // Case A: Request captured indexed shop:1 / one.js before drift to shop:2 / two.js
    const req1: Record<string | symbol, any> = {};
    activeReq = req1;
    ensureRequestConsumedState(req1);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: '1' },
      remoteSnapshot: {
        name: 'shop',
        version: '1',
        remoteEntry: 'one.js',
        remotesInfo: {},
      },
      options: { from: 'runtime' },
    });

    const script1 = buildNextConsumedSnapshotScript({ request: req1 });
    expect(script1).toContain('"shop:1"');
    expect(script1).toContain('"one.js"');
    expect(script1).toContain('"matchedVersion":"1"');
    expect(script1).not.toContain('"shop:2"');
    expect(script1).not.toContain('"two.js"');

    // Case B: Request captured an unindexed manifest URL while process already has indexed shop:2
    const req2: Record<string | symbol, any> = {};
    activeReq = req2;
    ensureRequestConsumedState(req2);
    const manifestUrl = 'https://cdn.example.com/v1/mf-manifest.json';
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', entry: manifestUrl },
      remoteSnapshot: {
        name: 'shop',
        version: '1',
        remoteEntry: 'https://cdn.example.com/v1/one.js',
        remotesInfo: {},
      },
      options: { from: 'runtime' },
    });

    const script2 = buildNextConsumedSnapshotScript({ request: req2 });
    expect(script2).toContain(`"shop:${manifestUrl}"`);
    expect(script2).toContain('https://cdn.example.com/v1/one.js');
    expect(script2).not.toContain('"shop:2"');
    expect(script2).not.toContain('"two.js"');
  });

  it('preserves versioned producer-host entry artifacts and replaces unversioned single-slot provider with empty remotesInfo', () => {
    const serverGlobal = {
      'host:1.0.0': {
        version: '1.0.0',
        remoteEntry: 'host.js',
        publicPath: 'https://cdn.example.com/host/',
        remotesInfo: {
          shop: { matchedVersion: '1' },
          billing: { matchedVersion: '2' },
        },
      },
      shop: {
        name: 'shop',
        version: '1',
        remoteEntry: 'one.js',
        remotesInfo: {},
      },
    };

    const ssrSlice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([['shop', { name: 'shop', version: '1' }]]),
      globalModuleInfo: serverGlobal,
      hostNames: ['host'],
    });

    const clientGlobal = {
      'host:1.0.0': {
        version: '1.0.0',
        remoteEntry: 'host.js',
        publicPath: 'https://cdn.example.com/host/',
        remotesInfo: {
          shop: { matchedVersion: '2' },
          billing: { matchedVersion: '2' },
        },
      },
      shop: {
        name: 'shop',
        version: '2',
        remoteEntry: 'two.js',
        remotesInfo: {},
      },
    };

    const merged = mergeConsumedSsrSnapshot(ssrSlice, clientGlobal);

    // Versioned host that is also a producer keeps its own remoteEntry & publicPath
    expect(merged['host:1.0.0']).toEqual({
      version: '1.0.0',
      remoteEntry: 'host.js',
      publicPath: 'https://cdn.example.com/host/',
      remotesInfo: {
        shop: { matchedVersion: '1' },
        billing: { matchedVersion: '2' },
      },
    });
    // Unversioned single-slot provider with empty remotesInfo: {} adopts SSR's one.js
    expect(merged.shop).toEqual({
      name: 'shop',
      version: '1',
      remoteEntry: 'one.js',
      remotesInfo: {},
    });
  });

  it('corrects host matchedVersion for single-slot unversioned providers and unanchored SDK-resolved remotes', () => {
    // Case A: Single-slot unversioned provider `{ shop: { version: '1' } }` with drifted host pointer `'2'`
    const singleSlotSlice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([['shop', { name: 'shop', version: '1' }]]),
      globalModuleInfo: {
        host: {
          remotesInfo: {
            shop: { matchedVersion: '2' },
          },
        },
        shop: {
          name: 'shop',
          version: '1',
          remoteEntry: 'one.js',
          remotesInfo: {},
        },
      },
      hostNames: ['host'],
    });
    const mergedSingleSlot = mergeConsumedSsrSnapshot(singleSlotSlice, {
      host: {
        remotesInfo: {
          shop: { matchedVersion: '2' },
          billing: { matchedVersion: '3' },
        },
      },
      shop: {
        name: 'shop',
        version: '2',
        remoteEntry: 'two.js',
        remotesInfo: {},
      },
    });
    expect((mergedSingleSlot.host.remotesInfo as any).shop.matchedVersion).toBe(
      '1',
    );
    expect(
      (mergedSingleSlot.host.remotesInfo as any).billing.matchedVersion,
    ).toBe('3');
    expect(mergedSingleSlot.shop.remoteEntry).toBe('one.js');

    // Case B: Unanchored direct remote resolved via SDK getLoadedGlobalModuleInfo while host pointer drifted to '2'
    const unanchoredSlice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([['shop', { name: 'shop' }]]),
      globalModuleInfo: {
        host: {
          remotesInfo: {
            shop: { matchedVersion: '2' },
          },
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'one.js',
          remotesInfo: {},
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'two.js',
          remotesInfo: {},
        },
      },
      hostNames: ['host'],
      rootInstanceNames: ['host'],
      instances: [
        {
          name: 'host',
          moduleCache: new Map([
            ['shop', { remoteInfo: { name: 'shop', version: '1' } }],
          ]),
        },
      ],
    });
    const mergedUnanchored = mergeConsumedSsrSnapshot(unanchoredSlice, {
      host: {
        remotesInfo: {
          shop: { matchedVersion: '2' },
        },
      },
      'shop:2': {
        name: 'shop',
        version: '2',
        remoteEntry: 'two.js',
        remotesInfo: {},
      },
    });
    expect(mergedUnanchored['shop:1']).toMatchObject({ remoteEntry: 'one.js' });
    expect((mergedUnanchored.host.remotesInfo as any).shop.matchedVersion).toBe(
      '1',
    );
  });

  it('deduplicates transitive dependencies by exact snapshot key and does not block reachable deps present in active instances', () => {
    // Case A: Host consumes shop:1 and cart:1, while cart:1 -> shop:2 (both shop:1 and shop:2 must coexist)
    const multiVerSlice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([
        ['shop', { name: 'shop', version: '1' }],
        ['cart', { name: 'cart', version: '1' }],
      ]),
      globalModuleInfo: {
        host: {
          remotesInfo: {
            shop: { matchedVersion: '1' },
            cart: { matchedVersion: '1' },
          },
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'shop1.js',
          remotesInfo: {},
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'shop2.js',
          remotesInfo: {},
        },
        'cart:1': {
          name: 'cart',
          version: '1',
          remoteEntry: 'cart1.js',
          remotesInfo: {
            shop: { matchedVersion: '2' },
          },
        },
      },
      hostNames: ['host'],
    });
    expect(Object.keys(multiVerSlice).sort()).toEqual([
      'cart:1',
      'host',
      'shop:1',
      'shop:2',
    ]);
    expect((multiVerSlice.host.remotesInfo as any).shop.matchedVersion).toBe(
      '1',
    );
    expect(
      (multiVerSlice['cart:1'].remotesInfo as any).shop.matchedVersion,
    ).toBe('2');

    // Case B: Host only consumes cart:1 (cart:1 -> shop:2) while historical shop:1 is an active instance
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;
    const hostOrigin = {
      name: 'host',
      options: { name: 'host' },
      moduleCache: new Map([
        ['cart', { remoteInfo: { name: 'cart', version: '1' } }],
      ]),
    };
    const historicalShopInstance = {
      name: 'shop',
      options: { name: 'shop', version: '1' },
      moduleCache: new Map([
        ['other', { remoteInfo: { name: 'other', version: '1' } }],
      ]),
    };
    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin, historicalShopInstance],
      moduleInfo: {
        host: {
          remotesInfo: {
            cart: { matchedVersion: '1' },
            shop: { matchedVersion: '1' },
          },
        },
        'cart:1': {
          name: 'cart',
          version: '1',
          remoteEntry: 'cart1.js',
          remotesInfo: {
            shop: { matchedVersion: '2' },
          },
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'shop1.js',
          remotesInfo: {
            other: { matchedVersion: '1' },
          },
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'shop2.js',
          remotesInfo: {},
        },
        'other:1': {
          name: 'other',
          version: '1',
          remoteEntry: 'other1.js',
          remotesInfo: {},
        },
      },
    };
    const req: Record<string | symbol, any> = {};
    activeReq = req;
    ensureRequestConsumedState(req);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'cart', version: '1' },
      options: { from: 'runtime' },
    });

    const script = buildNextConsumedSnapshotScript({ request: req });
    expect(script).toContain('"cart:1"');
    expect(script).toContain('"shop:2"');
    expect(script).not.toContain('"shop:1"');
    expect(script).not.toContain('"other:1"');
  });

  it('keeps the request-captured concrete snapshot even when global entry shares relative remoteEntry with a different publicPath', () => {
    const slice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([
        [
          'shop',
          {
            name: 'shop',
            version: 'stable',
            snapshot: {
              name: 'shop',
              version: 'stable',
              remoteEntry: 'entry.js',
              publicPath: '/v1/',
              remotesInfo: {},
            },
          },
        ],
      ]),
      globalModuleInfo: {
        host: {
          remotesInfo: {
            shop: { matchedVersion: 'stable' },
          },
        },
        'shop:stable': {
          name: 'shop',
          version: 'stable',
          remoteEntry: 'entry.js',
          publicPath: '/v2/',
          remotesInfo: {},
        },
      },
      hostNames: ['host'],
    });

    expect(slice['shop:stable']).toMatchObject({
      remoteEntry: 'entry.js',
      publicPath: '/v1/',
    });
  });

  it('replaces unversioned single-slot provider with non-empty remotesInfo while still preserving Vmok host artifacts', () => {
    const serverGlobal = {
      host: {
        remoteEntry: 'server-host.js',
        remotesInfo: {
          shop: { matchedVersion: '1' },
          billing: { matchedVersion: '2' },
        },
      },
      shop: {
        name: 'shop',
        version: '1',
        remoteEntry: 'one.js',
        remotesInfo: {
          cart: { matchedVersion: '1' },
        },
      },
      'cart:1': {
        name: 'cart',
        version: '1',
        remoteEntry: 'cart1.js',
        remotesInfo: {},
      },
    };

    const ssrSlice = selectConsumedGlobalSnapshot({
      consumedRemotes: new Map([['shop', { name: 'shop', version: '1' }]]),
      globalModuleInfo: serverGlobal,
      hostNames: ['host'],
    });

    const clientGlobal = {
      host: {
        remoteEntry: 'client-host.js',
        remotesInfo: {
          shop: { matchedVersion: '2' },
          billing: { matchedVersion: '2' },
        },
      },
      shop: {
        name: 'shop',
        version: '2',
        remoteEntry: 'two.js',
        remotesInfo: {
          cart: { matchedVersion: '2' },
        },
      },
      'cart:2': {
        name: 'cart',
        version: '2',
        remoteEntry: 'cart2.js',
        remotesInfo: {},
      },
    };

    const merged = mergeConsumedSsrSnapshot(ssrSlice, clientGlobal);

    // Host preserves its client remoteEntry and unrelated billing pointer, while adopting SSR's shop -> 1
    expect(merged.host).toEqual({
      remoteEntry: 'client-host.js',
      remotesInfo: {
        shop: { matchedVersion: '1' },
        billing: { matchedVersion: '2' },
      },
    });
    // Single-slot provider with non-empty remotesInfo adopts SSR's one.js and cart -> 1
    expect(merged.shop).toEqual({
      name: 'shop',
      version: '1',
      remoteEntry: 'one.js',
      remotesInfo: {
        cart: { matchedVersion: '1' },
      },
    });
    expect(merged['cart:1']).toMatchObject({ remoteEntry: 'cart1.js' });
  });

  it('isolates per-load remoteSnapshot under concurrent requests on the same origin via afterLoadRemote remoteMatchInfo', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostOrigin = {
      name: 'host',
      options: { name: 'host', remotes: [] },
    };
    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin],
      moduleInfo: {
        host: {
          remotesInfo: {
            shop: { matchedVersion: '2' },
          },
        },
      },
    };

    const plugin = ssrConsumed();
    const reqA: Record<string | symbol, any> = {};
    const reqB: Record<string | symbol, any> = {};

    // Request A starts loading shop:1, Request B starts and finishes shop:2, then Request A finishes shop:1.
    activeReq = reqA;
    ensureRequestConsumedState(reqA);
    activeReq = reqB;
    ensureRequestConsumedState(reqB);
    plugin.afterLoadRemote?.({
      origin: hostOrigin,
      remote: { name: 'shop', version: '2' },
      options: { from: 'runtime' },
      remoteMatchInfo: {
        remoteSnapshot: {
          name: 'shop',
          version: '2',
          remoteEntry: 'two.js',
          publicPath: '/v2/',
          remotesInfo: {},
        },
      },
    } as any);

    activeReq = reqA;
    plugin.afterLoadRemote?.({
      origin: hostOrigin,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
      remoteMatchInfo: {
        remoteSnapshot: {
          name: 'shop',
          version: '1',
          remoteEntry: 'one.js',
          publicPath: '/v1/',
          remotesInfo: {},
        },
      },
    } as any);

    const htmlA = buildNextConsumedSnapshotScript({ request: reqA });
    const htmlB = buildNextConsumedSnapshotScript({ request: reqB });

    expect(htmlA).toContain('"shop:1"');
    expect(htmlA).toContain('"one.js"');
    expect(htmlA).not.toContain('"two.js"');
    expect(htmlB).toContain('"shop:2"');
    expect(htmlB).toContain('"two.js"');
    expect(htmlB).not.toContain('"one.js"');

    // Legacy stashPendingRemoteSnapshot is also request-scoped & version-checked:
    // Request A stashes shop:1, Request B stashes shop:2, Request A completes -> must NOT read B's shop:2.
    const reqC: Record<string | symbol, any> = {};
    const reqD: Record<string | symbol, any> = {};
    activeReq = reqC;
    ensureRequestConsumedState(reqC);
    stashPendingRemoteSnapshot(hostOrigin, 'shop', {
      name: 'shop',
      version: '1',
      remoteEntry: 'one.js',
      remotesInfo: {},
    });

    activeReq = reqD;
    ensureRequestConsumedState(reqD);
    stashPendingRemoteSnapshot(hostOrigin, 'shop', {
      name: 'shop',
      version: '2',
      remoteEntry: 'two.js',
      remotesInfo: {},
    });

    activeReq = reqC;
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
    });
    const htmlC = buildNextConsumedSnapshotScript({ request: reqC });
    expect(htmlC).toContain('"shop:1"');
    expect(htmlC).toContain('"one.js"');
    expect(htmlC).not.toContain('"two.js"');
  });

  it('does not let stale, slimmed, or key-only Discovery entries suppress authoritative SSR snapshots or host pointers', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostOrigin = {
      name: 'host',
      options: { name: 'host' },
    };
    const freshShop = {
      name: 'shop',
      version: '1',
      remoteEntry: 'fresh.js',
      publicPath: 'https://cdn.example.com/shop/',
      modules: [{ moduleName: 'App', modulePath: './App' }],
      remotesInfo: {},
    };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin],
      moduleInfo: {
        host: {
          remotesInfo: {
            shop: { matchedVersion: '1' },
          },
        },
        'shop:1': freshShop,
      },
    };

    // 1) Discovery has stale remoteEntry and stale host pointer in existingHtml -> SSR MUST emit both
    const reqStaleHtml: Record<string | symbol, any> = {};
    activeReq = reqStaleHtml;
    ensureRequestConsumedState(reqStaleHtml);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
      remoteSnapshot: freshShop,
    });

    const staleDiscoveryHtml = `<head><script id="${DISCOVERY_DATA_SCRIPT_ID}" type="application/json">${JSON.stringify(
      {
        moduleInfo: {
          host: {
            remotesInfo: { shop: { matchedVersion: '2' } },
          },
          'shop:1': {
            name: 'shop',
            version: '1',
            remoteEntry: 'stale.js',
            publicPath: 'https://cdn.example.com/shop/',
            remotesInfo: {},
          },
        },
      },
    )}</script></head>`;

    expect(extractExistingDiscoverySnapshot(staleDiscoveryHtml)).toMatchObject({
      'shop:1': { remoteEntry: 'stale.js' },
    });

    const scriptStale = buildNextConsumedSnapshotScript({
      request: reqStaleHtml,
      existingHtml: staleDiscoveryHtml,
    });
    expect(scriptStale).toContain('"shop:1"');
    expect(scriptStale).toContain('"fresh.js"');
    expect(scriptStale).toContain('"matchedVersion":"1"');

    // 2) Discovery via DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL has exact match -> deduplicated cleanly
    const reqExactDiscovery: Record<string | symbol, any> = {
      [DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL]: () => ({
        host: {
          remotesInfo: { shop: { matchedVersion: '1' } },
        },
        'shop:1': freshShop,
      }),
    };
    activeReq = reqExactDiscovery;
    ensureRequestConsumedState(reqExactDiscovery);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
      remoteSnapshot: freshShop,
    });
    expect(
      buildNextConsumedSnapshotScript({ request: reqExactDiscovery }),
    ).toBe('');

    // 3) Key-only DISCOVERY_HYDRATED_KEYS_SYMBOL without snapshot values MUST NOT suppress SSR snapshot
    const reqKeyOnly: Record<string | symbol, any> = {
      [DISCOVERY_HYDRATED_KEYS_SYMBOL]: () => ['host', 'shop:1'],
    };
    activeReq = reqKeyOnly;
    ensureRequestConsumedState(reqKeyOnly);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
      remoteSnapshot: freshShop,
    });
    const scriptKeyOnly = buildNextConsumedSnapshotScript({
      request: reqKeyOnly,
    });
    expect(scriptKeyOnly).toContain('"shop:1"');
    expect(scriptKeyOnly).toContain('"fresh.js"');
  });

  it('keeps SSR snapshot scripts higher priority than Discovery even when Discovery arrives after streaming SSR scripts, and preserves extendInfos', () => {
    const scripts: Array<{
      textContent: string;
      attrs: Map<string, string>;
      hasAttribute(name: string): boolean;
      setAttribute(name: string, val: string): void;
    }> = [];
    const makeScript = (payload: unknown) => {
      const attrs = new Map<string, string>([[SSR_SNAPSHOT_SCRIPT_ATTR, '']]);
      return {
        textContent: JSON.stringify(payload),
        attrs,
        hasAttribute: (n: string) => attrs.has(n),
        setAttribute: (n: string, v: string) => {
          attrs.set(n, v);
        },
      };
    };

    scripts.push(
      makeScript({
        moduleInfo: {
          'shop:1': {
            name: 'shop',
            version: '1',
            remoteEntry: 'fresh-ssr.js',
            remotesInfo: {},
          },
        },
      }),
    );

    let discoveryEl: { textContent: string } | null = null;
    (globalThis as any).window = {};
    (globalThis as any).document = {
      getElementById: (id: string) =>
        id === DISCOVERY_DATA_SCRIPT_ID ? discoveryEl : null,
      querySelectorAll: (sel: string) =>
        sel === `script[${SSR_SNAPSHOT_SCRIPT_ATTR}]` ? scripts : [],
    };
    (globalThis as any).__FEDERATION__ = {
      moduleInfo: {
        extendInfos: { region: 'cn' },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'client-old.js',
          remotesInfo: {},
        },
      },
    };

    const plugin = ssrRelease();
    // First sync: SSR snapshot script is present, Discovery script has not arrived yet
    plugin.beforeInit?.({ userOptions: { name: 'host', remotes: [] } } as any);
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['shop:1'].remoteEntry,
    ).toBe('fresh-ssr.js');
    expect((globalThis as any).__FEDERATION__.moduleInfo.extendInfos).toEqual({
      region: 'cn',
    });

    // Later in stream: Discovery script appears with stale shop:1 and an extra discovery-only entry
    discoveryEl = {
      textContent: JSON.stringify({
        moduleInfo: {
          'shop:1': {
            name: 'shop',
            version: '1',
            remoteEntry: 'stale-discovery.js',
            remotesInfo: {},
          },
          'discovery-only:1': {
            name: 'discovery-only',
            version: '1',
            remoteEntry: 'disc-only.js',
            remotesInfo: {},
          },
        },
      }),
    };

    // Simulate Discovery hydrating into global moduleInfo before preloadRemote
    (globalThis as any).__FEDERATION__.moduleInfo['shop:1'] = {
      name: 'shop',
      version: '1',
      remoteEntry: 'stale-discovery.js',
      remotesInfo: {},
    };

    plugin.beforePreloadRemote?.({} as any);
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['shop:1'].remoteEntry,
    ).toBe('fresh-ssr.js');
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo['discovery-only:1']
        .remoteEntry,
    ).toBe('disc-only.js');
    expect((globalThis as any).__FEDERATION__.moduleInfo.extendInfos).toEqual({
      region: 'cn',
    });
  });

  it('treats existingHtml as authoritative over drifted request discovery getters when deduplicating SSR snapshots', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostOrigin = { name: 'host', options: { name: 'host' } };
    const freshShop = {
      name: 'shop',
      version: 'stable',
      remoteEntry: 'fresh.js',
      publicPath: 'https://cdn.example.com/shop/',
      remotesInfo: {},
    };
    const oldShop = {
      name: 'shop',
      version: 'stable',
      remoteEntry: 'old.js',
      publicPath: 'https://cdn.example.com/shop/',
      remotesInfo: {},
    };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostOrigin],
      moduleInfo: {
        host: { remotesInfo: { shop: { matchedVersion: 'stable' } } },
        'shop:stable': freshShop,
      },
    };

    // Case A: existingHtml serialized old.js, while request getter drifted to fresh.js
    const reqDriftedGetter: Record<string | symbol, any> = {
      [DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL]: () => ({
        host: { remotesInfo: { shop: { matchedVersion: 'stable' } } },
        'shop:stable': freshShop,
      }),
    };
    activeReq = reqDriftedGetter;
    ensureRequestConsumedState(reqDriftedGetter);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: 'stable' },
      options: { from: 'runtime' },
      remoteSnapshot: freshShop,
    });

    const htmlWithOldDiscovery = `<head><script id="${DISCOVERY_DATA_SCRIPT_ID}" type="application/json">${JSON.stringify(
      {
        moduleInfo: {
          host: { remotesInfo: { shop: { matchedVersion: 'stable' } } },
          'shop:stable': oldShop,
        },
      },
    )}</script></head>`;
    const deltaA = buildNextConsumedSnapshotScript({
      request: reqDriftedGetter,
      existingHtml: htmlWithOldDiscovery,
    });
    expect(deltaA).toContain('"shop:stable"');
    expect(deltaA).toContain('"fresh.js"');

    // Case B: existingHtml has NO Discovery tag at all, while request getter returns fresh.js
    const reqNoTag: Record<string | symbol, any> = {
      [DISCOVERY_HYDRATED_SNAPSHOT_SYMBOL]: () => ({
        host: { remotesInfo: { shop: { matchedVersion: 'stable' } } },
        'shop:stable': freshShop,
      }),
    };
    activeReq = reqNoTag;
    ensureRequestConsumedState(reqNoTag);
    recordConsumedSSRRemote({
      origin: hostOrigin,
      remote: { name: 'shop', version: 'stable' },
      options: { from: 'runtime' },
      remoteSnapshot: freshShop,
    });
    const deltaB = buildNextConsumedSnapshotScript({
      request: reqNoTag,
      existingHtml: '<html><head></head><body></body></html>',
    });
    expect(deltaB).toContain('"shop:stable"');
    expect(deltaB).toContain('"fresh.js"');
  });

  it('uses fresh entry from late streaming SSR snapshot script on the very first manifest loadRemote call', async () => {
    helpers.global.resetFederationGlobalInfo();

    const manifestUrl = 'https://cdn.example.com/shop/mf-manifest.json';
    const scripts: Array<{
      textContent: string;
      attrs: Map<string, string>;
      hasAttribute(name: string): boolean;
      setAttribute(name: string, val: string): void;
    }> = [];
    const makeScript = (payload: unknown) => {
      const attrs = new Map<string, string>([[SSR_SNAPSHOT_SCRIPT_ATTR, '']]);
      return {
        textContent: JSON.stringify(payload),
        attrs,
        hasAttribute: (n: string) => attrs.has(n),
        setAttribute: (n: string, v: string) => {
          attrs.set(n, v);
        },
      };
    };

    const discoveryEl = {
      textContent: JSON.stringify({
        moduleInfo: {
          host: {
            version: '',
            remotesInfo: { shop: { matchedVersion: manifestUrl } },
          },
          [`shop:${manifestUrl}`]: {
            version: manifestUrl,
            globalName: 'shop',
            remoteEntry: 'old.js',
            remoteEntryType: 'global',
            publicPath: 'https://cdn.example.com/shop/',
            modules: [],
            shared: [],
            remotesInfo: {},
          },
        },
      }),
    };

    (globalThis as any).window = {};
    (globalThis as any).document = {
      getElementById: (id: string) =>
        id === DISCOVERY_DATA_SCRIPT_ID ? discoveryEl : null,
      querySelectorAll: (sel: string) =>
        sel === `script[${SSR_SNAPSHOT_SCRIPT_ATTR}]` ? scripts : [],
    };

    const requestedEntries: string[] = [];
    const instance = createInstance({
      name: 'host',
      remotes: [{ name: 'shop', entry: manifestUrl }],
      plugins: [
        ssrRelease(),
        {
          name: 'test-capture-load-entry',
          loadEntry({ remoteInfo }) {
            requestedEntries.push(remoteInfo.entry);
            return {
              init() {},
              async get() {
                return () => ({ loadedFrom: remoteInfo.entry });
              },
            };
          },
        },
      ],
    });

    // At init time, only Discovery's `old.js` was present.
    expect(
      (globalThis as any).__FEDERATION__.moduleInfo[`shop:${manifestUrl}`]
        .remoteEntry,
    ).toBe('old.js');

    // Late streaming SSR snapshot script arrives AFTER init, before first loadRemote.
    scripts.push(
      makeScript({
        moduleInfo: {
          [`shop:${manifestUrl}`]: {
            version: manifestUrl,
            globalName: 'shop',
            remoteEntry: 'fresh.js',
            remoteEntryType: 'global',
            publicPath: 'https://cdn.example.com/shop/',
            modules: [],
            shared: [],
            remotesInfo: {},
          },
        },
      }),
    );

    const mod = await instance.loadRemote<{ loadedFrom: string }>('shop/App');
    expect(requestedEntries).toEqual(['https://cdn.example.com/shop/fresh.js']);
    expect(mod).toEqual({
      loadedFrom: 'https://cdn.example.com/shop/fresh.js',
    });

    helpers.global.resetFederationGlobalInfo();
  });

  it('isolates per-host remote pointers, same-name versions, and compiled static remotes across multiple hosts', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostA = { name: 'hostA', options: { name: 'hostA', remotes: [] } };
    const hostB = { name: 'hostB', options: { name: 'hostB', remotes: [] } };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostA, hostB],
      moduleInfo: {
        hostA: {
          remotesInfo: {
            shop: { matchedVersion: '2' }, // drifted from actual '1'
            nav: { matchedVersion: '1' },
          },
        },
        hostB: {
          remotesInfo: {
            shop: { matchedVersion: '2' },
            cart: { matchedVersion: '1' },
          },
        },
        hostC: {
          // Unrelated consumer-only host in globalModuleInfo
          remotesInfo: {
            shop: { matchedVersion: '9' },
          },
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'shop1.js',
          remotesInfo: {},
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'shop2.js',
          remotesInfo: {},
        },
        'cart:1': {
          name: 'cart',
          version: '1',
          remoteEntry: 'cart1.js',
          remotesInfo: {},
        },
        'nav:1': {
          name: 'nav',
          version: '1',
          remoteEntry: 'nav1.js',
          remotesInfo: {},
        },
      },
    };

    // Subcase A: Same request has hostA consuming shop:1 and hostB consuming shop:2
    const reqDualShop: Record<string | symbol, any> = {};
    activeReq = reqDualShop;
    ensureRequestConsumedState(reqDualShop);
    recordConsumedSSRRemote({
      origin: hostA,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
    });
    recordConsumedSSRRemote({
      origin: hostB,
      remote: { name: 'shop', version: '2' },
      options: { from: 'runtime' },
    });
    const scriptDual = buildNextConsumedSnapshotScript({
      request: reqDualShop,
    });
    const parsedDual = JSON.parse(
      scriptDual.slice(
        scriptDual.indexOf('>') + 1,
        scriptDual.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedDual['shop:1']).toMatchObject({ remoteEntry: 'shop1.js' });
    expect(parsedDual['shop:2']).toMatchObject({ remoteEntry: 'shop2.js' });
    expect(parsedDual.hostA.remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsedDual.hostB.remotesInfo).toEqual({
      shop: { matchedVersion: '2' },
    });
    expect(parsedDual.hostC).toBeUndefined();

    // Subcase B: Same request has hostA consuming shop:1 and hostB consuming cart:1;
    // hostB.remotesInfo.shop (pointing to '2') must NOT be overwritten to '1', and hostC must not appear.
    const reqMixed: Record<string | symbol, any> = {};
    activeReq = reqMixed;
    ensureRequestConsumedState(reqMixed);
    recordConsumedSSRRemote({
      origin: hostA,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
    });
    recordConsumedSSRRemote({
      origin: hostB,
      remote: { name: 'cart', version: '1' },
      options: { from: 'runtime' },
    });
    const scriptMixed = buildNextConsumedSnapshotScript({ request: reqMixed });
    const parsedMixed = JSON.parse(
      scriptMixed.slice(
        scriptMixed.indexOf('>') + 1,
        scriptMixed.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedMixed.hostA.remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsedMixed.hostB.remotesInfo).toEqual({
      cart: { matchedVersion: '1' },
    });
    expect(parsedMixed.hostB.remotesInfo.shop).toBeUndefined();
    expect(parsedMixed.hostC).toBeUndefined();

    // Subcase C: Compiled static remote on hostA must not leak into a request served by hostB.
    const reqStaticA: Record<string | symbol, any> = {};
    activeReq = reqStaticA;
    ensureRequestConsumedState(reqStaticA);
    recordConsumedSSRRemote({
      origin: hostA,
      remote: { name: 'nav', version: '1' },
      options: { from: 'build' },
    });

    const reqOnlyB: Record<string | symbol, any> = {};
    activeReq = reqOnlyB;
    ensureRequestConsumedState(reqOnlyB);
    recordConsumedSSRRemote({
      origin: hostB,
      remote: { name: 'cart', version: '1' },
      options: { from: 'runtime' },
    });
    const scriptOnlyB = buildNextConsumedSnapshotScript({ request: reqOnlyB });
    expect(scriptOnlyB).toContain('"cart:1"');
    expect(scriptOnlyB).toContain('"hostB"');
    expect(scriptOnlyB).not.toContain('"nav:1"');
    expect(scriptOnlyB).not.toContain('"hostA"');

    clearCompiledConsumedHost(hostA);
  });

  it('isolates same-name hosts with different versions (host:1 -> shop:1, host:2 -> shop:2)', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostV1 = {
      name: 'host',
      options: { name: 'host', version: '1', remotes: [] },
      moduleCache: new Map([
        [
          'shop',
          {
            remoteInfo: {
              name: 'shop',
              version: '1',
              entry: 'https://cdn.example.com/shop-v1/entry.js',
            },
          },
        ],
      ]),
    };
    const hostV2 = {
      name: 'host',
      options: { name: 'host', version: '2', remotes: [] },
      moduleCache: new Map([
        [
          'shop',
          {
            remoteInfo: {
              name: 'shop',
              version: '2',
              entry: 'https://cdn.example.com/shop-v2/entry.js',
            },
          },
        ],
      ]),
    };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostV1, hostV2],
      moduleInfo: {
        'host:1': {
          name: 'host',
          version: '1',
          remotesInfo: {
            shop: { matchedVersion: '2' }, // drifted from actual '1'
            nav: { matchedVersion: '1' },
          },
        },
        'host:2': {
          name: 'host',
          version: '2',
          remotesInfo: {
            shop: { matchedVersion: '1' }, // drifted from actual '2'
            cart: { matchedVersion: '1' },
          },
        },
        'host:3': {
          name: 'host',
          version: '3',
          remotesInfo: {
            shop: { matchedVersion: '9' },
          },
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'https://cdn.example.com/shop-v1/entry.js',
          remotesInfo: {},
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'https://cdn.example.com/shop-v2/entry.js',
          remotesInfo: {},
        },
        'cart:1': {
          name: 'cart',
          version: '1',
          remoteEntry: 'cart1.js',
          remotesInfo: {},
        },
        'nav:1': {
          name: 'nav',
          version: '1',
          remoteEntry: 'nav1.js',
          remotesInfo: {},
        },
      },
    };

    // Subcase A: Anchored records in the same request (host:1 -> shop:1, host:2 -> shop:2)
    const reqAnchored: Record<string | symbol, any> = {};
    activeReq = reqAnchored;
    ensureRequestConsumedState(reqAnchored);
    recordConsumedSSRRemote({
      origin: hostV1,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
    });
    recordConsumedSSRRemote({
      origin: hostV2,
      remote: { name: 'shop', version: '2' },
      options: { from: 'runtime' },
    });
    const scriptAnchored = buildNextConsumedSnapshotScript({
      request: reqAnchored,
    });
    const parsedAnchored = JSON.parse(
      scriptAnchored.slice(
        scriptAnchored.indexOf('>') + 1,
        scriptAnchored.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedAnchored['shop:1']).toMatchObject({
      remoteEntry: 'https://cdn.example.com/shop-v1/entry.js',
    });
    expect(parsedAnchored['shop:2']).toMatchObject({
      remoteEntry: 'https://cdn.example.com/shop-v2/entry.js',
    });
    expect(parsedAnchored['host:1'].remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsedAnchored['host:2'].remotesInfo).toEqual({
      shop: { matchedVersion: '2' },
    });
    expect(parsedAnchored['host:3']).toBeUndefined();

    // Subcase B: Unanchored records resolved via SDK instance caches per host version
    const reqUnanchored: Record<string | symbol, any> = {};
    activeReq = reqUnanchored;
    ensureRequestConsumedState(reqUnanchored);
    recordConsumedSSRRemote({
      origin: hostV1,
      remote: { name: 'shop' },
      options: { from: 'runtime' },
    });
    recordConsumedSSRRemote({
      origin: hostV2,
      remote: { name: 'shop' },
      options: { from: 'runtime' },
    });
    const scriptUnanchored = buildNextConsumedSnapshotScript({
      request: reqUnanchored,
    });
    const parsedUnanchored = JSON.parse(
      scriptUnanchored.slice(
        scriptUnanchored.indexOf('>') + 1,
        scriptUnanchored.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedUnanchored['shop:1']).toMatchObject({
      remoteEntry: 'https://cdn.example.com/shop-v1/entry.js',
    });
    expect(parsedUnanchored['shop:2']).toMatchObject({
      remoteEntry: 'https://cdn.example.com/shop-v2/entry.js',
    });
    expect(parsedUnanchored['host:1'].remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsedUnanchored['host:2'].remotesInfo).toEqual({
      shop: { matchedVersion: '2' },
    });
    expect(parsedUnanchored['host:3']).toBeUndefined();

    // Subcase C: Compiled static remote on host:1 must not leak into a request served by host:2
    const reqStaticV1: Record<string | symbol, any> = {};
    activeReq = reqStaticV1;
    ensureRequestConsumedState(reqStaticV1);
    recordConsumedSSRRemote({
      origin: hostV1,
      remote: { name: 'nav', version: '1' },
      options: { from: 'build' },
    });

    const reqOnlyV2: Record<string | symbol, any> = {};
    activeReq = reqOnlyV2;
    ensureRequestConsumedState(reqOnlyV2);
    recordConsumedSSRRemote({
      origin: hostV2,
      remote: { name: 'cart', version: '1' },
      options: { from: 'runtime' },
    });
    const scriptOnlyV2 = buildNextConsumedSnapshotScript({
      request: reqOnlyV2,
    });
    const parsedOnlyV2 = JSON.parse(
      scriptOnlyV2.slice(
        scriptOnlyV2.indexOf('>') + 1,
        scriptOnlyV2.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedOnlyV2['cart:1']).toMatchObject({ remoteEntry: 'cart1.js' });
    expect(parsedOnlyV2['host:2'].remotesInfo).toEqual({
      cart: { matchedVersion: '1' },
    });
    expect(parsedOnlyV2['nav:1']).toBeUndefined();
    expect(parsedOnlyV2['host:1']).toBeUndefined();

    clearCompiledConsumedHost(hostV1);
  });

  it('preserves host hydration pointer correction for real unversioned createInstance hosts (ignores runtime package version)', () => {
    helpers.global.resetFederationGlobalInfo();
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const realHost = createInstance({ name: 'host', remotes: [] });
    // Real runtime-core instances set `instance.version = __VERSION__` (package version),
    // which must NOT be treated as an application version key.
    expect(typeof realHost.version).toBe('string');
    expect(realHost.version.length).toBeGreaterThan(0);

    (globalThis as any).__FEDERATION__.moduleInfo = {
      host: {
        remotesInfo: {
          shop: { matchedVersion: '2' }, // drifted from actual '1'
        },
      },
      'shop:1': {
        name: 'shop',
        version: '1',
        remoteEntry: 'one.js',
        remotesInfo: {},
      },
      'shop:2': {
        name: 'shop',
        version: '2',
        remoteEntry: 'two.js',
        remotesInfo: {},
      },
    };

    const req: Record<string | symbol, any> = {};
    activeReq = req;
    ensureRequestConsumedState(req);
    recordConsumedSSRRemote({
      origin: realHost,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
    });

    const script = buildNextConsumedSnapshotScript({ request: req });
    const parsed = JSON.parse(
      script.slice(script.indexOf('>') + 1, script.lastIndexOf('</script>')),
    ).moduleInfo;

    expect(parsed['shop:1']).toMatchObject({ remoteEntry: 'one.js' });
    expect(parsed['shop:2']).toBeUndefined();
    expect(parsed.host).toBeDefined();
    expect(parsed.host.remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });

    helpers.global.resetFederationGlobalInfo();
  });

  it('retains nested transitive container instances when scoping a versioned root host for SDK cache lookup', () => {
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const hostV1 = {
      name: 'host',
      options: { name: 'host', version: '1', remotes: [] },
      moduleCache: new Map([
        [
          'cart',
          {
            remoteInfo: {
              name: 'cart',
              version: '1',
              entry: 'https://cdn.example.com/cart1.js',
            },
          },
        ],
      ]),
    };
    const hostV2 = {
      name: 'host',
      options: { name: 'host', version: '2', remotes: [] },
      moduleCache: new Map([
        [
          'cart',
          {
            remoteInfo: {
              name: 'cart',
              version: '2',
              entry: 'https://cdn.example.com/cart2.js',
            },
          },
        ],
      ]),
    };
    const cartV1 = {
      name: 'cart',
      options: { name: 'cart', version: '1', remotes: [] },
      moduleCache: new Map([
        [
          'shop',
          {
            remoteInfo: {
              name: 'shop',
              version: '1',
              entry: 'https://cdn.example.com/one.js',
            },
          },
        ],
      ]),
    };

    (globalThis as any).__FEDERATION__ = {
      __INSTANCES__: [hostV1, hostV2, cartV1],
      moduleInfo: {
        'host:1': {
          name: 'host',
          version: '1',
          remotesInfo: {
            cart: { matchedVersion: '1' },
          },
        },
        'host:2': {
          name: 'host',
          version: '2',
          remotesInfo: {
            cart: { matchedVersion: '2' },
          },
        },
        'cart:1': {
          name: 'cart',
          version: '1',
          remoteEntry: 'https://cdn.example.com/cart1.js',
          remotesInfo: {
            // Static pointer drifted to '2', while cartV1.moduleCache actually loaded '1'
            shop: { matchedVersion: '2' },
          },
        },
        'cart:2': {
          name: 'cart',
          version: '2',
          remoteEntry: 'https://cdn.example.com/cart2.js',
          remotesInfo: {},
        },
        'shop:1': {
          name: 'shop',
          version: '1',
          remoteEntry: 'https://cdn.example.com/one.js',
          remotesInfo: {},
        },
        'shop:2': {
          name: 'shop',
          version: '2',
          remoteEntry: 'https://cdn.example.com/two.js',
          remotesInfo: {},
        },
      },
    };

    const req: Record<string | symbol, any> = {};
    activeReq = req;
    ensureRequestConsumedState(req);
    // Unanchored direct record forces SDK `getLoadedGlobalModuleInfo` lookup.
    recordConsumedSSRRemote({
      origin: hostV1,
      remote: { name: 'cart' },
      options: { from: 'runtime' },
    });

    const script = buildNextConsumedSnapshotScript({ request: req });
    const parsed = JSON.parse(
      script.slice(script.indexOf('>') + 1, script.lastIndexOf('</script>')),
    ).moduleInfo;

    expect(parsed['host:1'].remotesInfo).toEqual({
      cart: { matchedVersion: '1' },
    });
    expect(parsed['host:2']).toBeUndefined();
    expect(parsed['cart:2']).toBeUndefined();
    expect(parsed['cart:1'].remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsed['shop:1']).toMatchObject({
      remoteEntry: 'https://cdn.example.com/one.js',
    });
    expect(parsed['shop:2']).toBeUndefined();
  });

  it('does not include or rewrite an inactive versioned host:2 when an unversioned host coexists and consumes shop:1', () => {
    helpers.global.resetFederationGlobalInfo();
    let activeReq: Record<string | symbol, any> | undefined;
    (globalThis as any)[CURRENT_SSR_REQUEST_SYMBOL] = () => activeReq;

    const bareHost = createInstance({ name: 'host', remotes: [] });
    const versionedHost = createInstance({
      name: 'host',
      version: '2',
      remotes: [],
    });

    (globalThis as any).__FEDERATION__.moduleInfo = {
      host: {
        remotesInfo: {
          shop: { matchedVersion: '2' }, // drifted from actual '1'
        },
      },
      'host:2': {
        name: 'host',
        version: '2',
        remotesInfo: {
          shop: { matchedVersion: '2' },
        },
      },
      'shop:1': {
        name: 'shop',
        version: '1',
        remoteEntry: 'one.js',
        remotesInfo: {},
      },
      'shop:2': {
        name: 'shop',
        version: '2',
        remoteEntry: 'two.js',
        remotesInfo: {},
      },
    };

    // Subcase A: Anchored consumption by unversioned `host` only; `host:2` must NOT be emitted.
    const reqAnchored: Record<string | symbol, any> = {};
    activeReq = reqAnchored;
    ensureRequestConsumedState(reqAnchored);
    recordConsumedSSRRemote({
      origin: bareHost,
      remote: { name: 'shop', version: '1' },
      options: { from: 'runtime' },
    });

    const scriptAnchored = buildNextConsumedSnapshotScript({
      request: reqAnchored,
    });
    expect(scriptAnchored).not.toContain('"host:2"');
    const parsedAnchored = JSON.parse(
      scriptAnchored.slice(
        scriptAnchored.indexOf('>') + 1,
        scriptAnchored.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedAnchored['shop:1']).toMatchObject({ remoteEntry: 'one.js' });
    expect(parsedAnchored['shop:2']).toBeUndefined();
    expect(parsedAnchored.host.remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsedAnchored['host:2']).toBeUndefined();

    // Subcase B: Unanchored consumption by unversioned `host` when both `host` and `host:2`
    // have entries in moduleCache — only `host`'s `shop:1` must be selected, never `host:2` or `shop:2`.
    (bareHost.moduleCache as Map<string, any>).set('shop', {
      remoteInfo: { name: 'shop', version: '1', entry: 'one.js' },
    });
    (versionedHost.moduleCache as Map<string, any>).set('shop', {
      remoteInfo: { name: 'shop', version: '2', entry: 'two.js' },
    });
    const reqUnanchored: Record<string | symbol, any> = {};
    activeReq = reqUnanchored;
    ensureRequestConsumedState(reqUnanchored);
    recordConsumedSSRRemote({
      origin: bareHost,
      remote: { name: 'shop' },
      options: { from: 'runtime' },
    });

    const scriptUnanchored = buildNextConsumedSnapshotScript({
      request: reqUnanchored,
    });
    expect(scriptUnanchored).not.toContain('"host:2"');
    const parsedUnanchored = JSON.parse(
      scriptUnanchored.slice(
        scriptUnanchored.indexOf('>') + 1,
        scriptUnanchored.lastIndexOf('</script>'),
      ),
    ).moduleInfo;
    expect(parsedUnanchored['shop:1']).toMatchObject({ remoteEntry: 'one.js' });
    expect(parsedUnanchored['shop:2']).toBeUndefined();
    expect(parsedUnanchored.host.remotesInfo).toEqual({
      shop: { matchedVersion: '1' },
    });
    expect(parsedUnanchored['host:2']).toBeUndefined();

    helpers.global.resetFederationGlobalInfo();
  });

  it('ignores throwing CURRENT_SSR_REQUEST_SYMBOL getters when loadRemote runs outside SSR request context', () => {
    const prevGetter = (globalThis as Record<symbol, unknown>)[
      CURRENT_SSR_REQUEST_SYMBOL
    ];
    (globalThis as Record<symbol, unknown>)[CURRENT_SSR_REQUEST_SYMBOL] =
      () => {
        throw new Error("Can't call useContext out of scope");
      };
    try {
      expect(() =>
        recordConsumedSSRRemote({
          origin: { options: { name: 'service_provider' } },
          remote: { name: 'provider', entry: 'https://cdn.example.com/a.json' },
          options: { from: 'runtime' },
        }),
      ).not.toThrow();
    } finally {
      if (prevGetter === undefined) {
        delete (globalThis as Record<symbol, unknown>)[
          CURRENT_SSR_REQUEST_SYMBOL
        ];
      } else {
        (globalThis as Record<symbol, unknown>)[CURRENT_SSR_REQUEST_SYMBOL] =
          prevGetter;
      }
    }
  });
});
