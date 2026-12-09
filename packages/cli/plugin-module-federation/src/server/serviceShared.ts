import type { ModuleFederation } from '@module-federation/enhanced/runtime';
import {
  getResourceUrl,
  getServiceUrl,
  type Manifest,
  type ModuleInfo,
} from '@module-federation/sdk';
import type {
  BridgeServiceClient,
  BridgeServicePolicy,
  BridgeServiceRequestContext,
  BridgeServices,
  createBridgeServiceHandler,
  fetchBridgeService,
} from '@module-federation/bridge-react/service-edge';
import type { BridgeProviderInstance } from '@module-federation/bridge-react/ssr';
import type { normalizeBridgeSSR } from '@module-federation/bridge-react/ssr-edge';
import { SERVICE_INGRESS_PREFIX, serviceIngressPath } from '../servicePath';
import type { ServiceRemote } from '../serviceRemotes';
import {
  collectSSRRuntimeGraph,
  getSSRRemoteSnapshot,
} from './ssrRuntimeGraph';

export function resolveServiceAssetPrefix(
  prefix: string,
  origin: string,
): string {
  // Keep explicit deployment URLs unchanged, including CDN and signed URLs.
  if (/^[a-z][a-z\d+.-]*:/i.test(prefix)) return prefix;
  return new URL(prefix, origin).href;
}

export function resolveProducerManifestUrl(
  manifest: Manifest,
  manifestFileName = 'mf-manifest.json',
): { origin: string; manifestUrl: string } {
  const baseUrl = manifest.metaData.serviceBaseUrl;
  if (!baseUrl) {
    throw new Error(
      'Service provider requires manifest.metaData.serviceBaseUrl.',
    );
  }
  const origin = new URL(baseUrl).origin;
  const publicPath =
    'publicPath' in manifest.metaData &&
    manifest.metaData.publicPath &&
    manifest.metaData.publicPath !== 'auto'
      ? manifest.metaData.publicPath
      : '/';
  const assetBase = new URL(
    publicPath.endsWith('/') ? publicPath : `${publicPath}/`,
    `${origin}/`,
  );
  return {
    origin,
    manifestUrl: new URL(manifestFileName, assetBase).href,
  };
}

export function normalizeClientExpose(expose: string): string {
  return expose === './' ? '.' : expose;
}

export function findExposeMetadata(
  snapshot: ModuleInfo | undefined,
  expose: string,
) {
  if (!snapshot || !('modules' in snapshot) || !Array.isArray(snapshot.modules))
    return undefined;
  const normalized = expose.replace(/^\.\//, '');
  return snapshot.modules.find(
    item => item.modulePath === expose || item.moduleName === normalized,
  );
}

export function extractExposeStylesheets(
  snapshot: ModuleInfo | undefined,
  expose: string,
): string[] {
  const metadata = findExposeMetadata(snapshot, expose);
  const syncCss = metadata?.assets?.css?.sync;
  if (!snapshot || !Array.isArray(syncCss)) return [];
  return syncCss.map(asset => getResourceUrl(snapshot, asset));
}

export function attachProducerRscAssetPrefix<T extends object>(
  info: T,
  snapshot: ModuleInfo | undefined,
): T {
  return snapshot &&
    'publicPath' in snapshot &&
    typeof snapshot.publicPath === 'string'
    ? Object.assign(
        { ...info },
        {
          [Symbol.for('modern-js.mf.rsc.asset-prefix')]: snapshot.publicPath,
        },
      )
    : info;
}

export interface RuntimeDependencyCapture {
  signature: string;
  cloneSnapshots: () => Array<{ name: string; snapshot: ModuleInfo }>;
}

/**
 * Inspect loaded downstream remotes across the SSR runtime graph using a cheap
 * `name@buildVersion` signature so hot-path streaming frames avoid cloning or
 * stringifying unchanged snapshots.
 */
export function captureRuntimeDependencies(
  roots: readonly ModuleFederation[],
  selfName: string,
): RuntimeDependencyCapture {
  if (!roots.length) {
    return { signature: '', cloneSnapshots: () => [] };
  }
  const seen = new Set<string>();
  const matched: Array<{ name: string; snapshot: ModuleInfo }> = [];
  const keys: string[] = [];
  for (const consumer of collectSSRRuntimeGraph(roots)) {
    for (const loaded of consumer.moduleCache?.values() || []) {
      const remoteInfo = loaded.remoteInfo;
      if (!remoteInfo || remoteInfo.name === selfName) continue;
      const selected = getSSRRemoteSnapshot(consumer, remoteInfo.name);
      if (
        selected &&
        'remoteEntry' in selected &&
        'buildVersion' in selected &&
        selected.buildVersion
      ) {
        const key = `${remoteInfo.name}@${selected.buildVersion}`;
        if (seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
        matched.push({ name: remoteInfo.name, snapshot: selected });
      }
    }
  }
  return {
    signature: keys.join('\0'),
    cloneSnapshots: () =>
      matched.map(item => ({
        name: item.name,
        snapshot: structuredClone(item.snapshot),
      })),
  };
}

export async function composeProducerServiceRenderResult(options: {
  result: Awaited<
    ReturnType<NonNullable<BridgeProviderInstance['renderStream']>>
  >;
  info: Parameters<NonNullable<BridgeProviderInstance['renderStream']>>[0];
  rootClient: {
    name: string;
    expose: string;
    snapshot: ModuleInfo;
  };
  captureDependencies: () => RuntimeDependencyCapture;
  stylesheets: string[];
  normalize: typeof normalizeBridgeSSR;
}) {
  const {
    result,
    info,
    rootClient,
    captureDependencies,
    stylesheets,
    normalize,
  } = options;
  // Clone the immutable root snapshot once per render instead of once per frame.
  const clonedRootSnapshot = structuredClone(rootClient.snapshot);
  const initialDeps = captureDependencies();
  let previousSignature = initialDeps.signature;
  const buildClient = (
    dependencies: Array<{ name: string; snapshot: ModuleInfo }>,
  ): BridgeServiceClient => ({
    name: rootClient.name,
    expose: normalizeClientExpose(rootClient.expose),
    snapshot: clonedRootSnapshot,
    dependencies,
  });
  const initialClient = buildClient(initialDeps.cloneSnapshots());
  const normalized = await normalize(result, info);
  return {
    ...normalized,
    client: initialClient,
    messages: normalized.messages.pipeThrough(
      new TransformStream({
        transform(message, controller) {
          const current = captureDependencies();
          if (current.signature !== previousSignature) {
            previousSignature = current.signature;
            controller.enqueue({
              type: 'client',
              client: buildClient(current.cloneSnapshots()),
            });
          }
          controller.enqueue(message);
        },
      }),
    ),
    stylesheets: [...new Set([...(result.stylesheets || []), ...stylesheets])],
  };
}

export function resolveBridgeServicePolicy(
  services: BridgeServices,
  id: string,
  remote: { name: string; alias?: string },
): BridgeServicePolicy {
  const prefix =
    id === remote.name || id.startsWith(`${remote.name}/`)
      ? remote.name
      : remote.alias || remote.name;
  const expose = id.slice(prefix.length);
  const canonical = remote.name + expose;
  const alias = (remote.alias || remote.name) + expose;
  return {
    ...services['*'],
    ...services[remote.name],
    ...(remote.alias ? services[remote.alias] : undefined),
    ...services[canonical],
    ...services[alias],
    ...services[id],
  };
}

const DYNAMIC_SERVICE_REMOTES_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.service-remotes',
);

function getDynamicServiceRemotes(): ServiceRemote[] {
  const map = (globalThis as Record<symbol, unknown>)[
    DYNAMIC_SERVICE_REMOTES_SYMBOL
  ] as
    Map<string, { name: string; entry?: string; version?: string }> | undefined;
  if (!map) return [];
  const result: ServiceRemote[] = [];
  for (const record of map.values()) {
    if (record.entry) {
      result.push({ name: record.name, entry: record.entry });
    } else if (record.version) {
      result.push({
        name: record.name,
        version: record.version,
      } as ServiceRemote);
    }
  }
  return result;
}

export function mergeEffectiveServiceRemotes(
  staticRemotes: ServiceRemote[] | undefined,
  allowDynamicRemotes?: boolean,
): ServiceRemote[] {
  const base = staticRemotes || [];
  if (!allowDynamicRemotes) return base;
  const dynamicRemotes = getDynamicServiceRemotes();
  if (!dynamicRemotes.length) return base;
  const merged = new Map<string, ServiceRemote>();
  for (const remote of base) merged.set(remote.name, remote);
  for (const remote of dynamicRemotes) {
    if (!merged.has(remote.name)) merged.set(remote.name, remote);
  }
  return [...merged.values()];
}

function remoteIdentity(remote: ServiceRemote): string {
  const entry = 'entry' in remote ? remote.entry : '';
  const version = 'version' in remote ? remote.version : '';
  return `${entry}\0${version}`;
}

/** Register newly discovered remotes and force-update dynamic remotes whose entry/version changed. */
export function syncDynamicServiceRemotes(
  runtime: ModuleFederation,
  effectiveRemotes: ServiceRemote[],
): void {
  const existing = new Map(
    runtime.options.remotes.map(item => [item.name, remoteIdentity(item)]),
  );
  const added: ServiceRemote[] = [];
  const updated: ServiceRemote[] = [];
  for (const remote of effectiveRemotes) {
    const prev = existing.get(remote.name);
    if (prev === undefined) {
      added.push(remote);
    } else if (prev !== remoteIdentity(remote)) {
      updated.push(remote);
    }
  }
  if (added.length) runtime.registerRemotes(added);
  if (updated.length) runtime.registerRemotes(updated, { force: true });
}

export function parseServiceIngressOrigin(origin?: string): URL | undefined {
  if (!origin) return undefined;
  const publicOrigin = new URL(origin);
  if (
    !['http:', 'https:'].includes(publicOrigin.protocol) ||
    publicOrigin.origin !== origin
  ) {
    throw new Error('Service ingress origin must be an HTTP or HTTPS origin.');
  }
  return publicOrigin;
}

export interface ResolvedServiceDeployment {
  url: string;
  buildVersion: string;
  expose: string;
}

export function extractResolvedServiceDeployment(
  id: string,
  match: { expose: string; remoteSnapshot?: ModuleInfo },
): ResolvedServiceDeployment {
  const snapshot = match.remoteSnapshot;
  if (!snapshot || !('modules' in snapshot)) {
    throw new Error(`Service '${id}' has no module Snapshot.`);
  }
  const metadata = findExposeMetadata(snapshot, match.expose);
  if (
    !metadata ||
    !('servicePath' in metadata) ||
    metadata.render !== 'bridge'
  ) {
    throw new Error(`Module '${id}' is not a Service Bridge application.`);
  }
  if (!snapshot.buildVersion) {
    throw new Error(`Service '${id}' has no build identity.`);
  }
  return {
    url: getServiceUrl(snapshot.serviceBaseUrl, metadata.servicePath!),
    buildVersion: snapshot.buildVersion,
    expose: match.expose,
  };
}

export async function dispatchBridgeServiceIngressRequest(options: {
  request: Request;
  work?: BridgeServiceRequestContext['work'];
  next: () => Promise<void>;
  publicOrigin?: URL;
  effectiveRemotes: () => ServiceRemote[];
  servicesOrGetter: BridgeServices | (() => BridgeServices);
  resolveDeployment: (id: string) => Promise<ResolvedServiceDeployment>;
  createHandler: typeof createBridgeServiceHandler;
  fetchService: typeof fetchBridgeService;
}): Promise<Response | undefined> {
  const {
    request,
    work,
    next,
    publicOrigin,
    effectiveRemotes,
    servicesOrGetter,
    resolveDeployment,
    createHandler,
    fetchService,
  } = options;
  const url = new URL(request.url);
  if (!url.pathname.startsWith(SERVICE_INGRESS_PREFIX)) {
    await next();
    return undefined;
  }
  let id: string;
  try {
    id = decodeURIComponent(url.pathname.slice(SERVICE_INGRESS_PREFIX.length));
    if (serviceIngressPath(id) !== url.pathname) {
      throw new Error('Invalid module encoding');
    }
  } catch {
    return new Response('Invalid Service module', { status: 400 });
  }
  const expectedOrigin = publicOrigin?.origin || url.origin;
  if (
    request.headers.get('origin') !== expectedOrigin ||
    request.headers.get('sec-fetch-site') === 'cross-site'
  ) {
    return new Response('Invalid Service request origin', { status: 403 });
  }
  const remote = effectiveRemotes().find(
    item =>
      id === item.name ||
      id.startsWith(`${item.name}/`) ||
      (item.alias && (id === item.alias || id.startsWith(`${item.alias}/`))),
  );
  if (!remote) {
    return new Response('Unconfigured Service remote', { status: 400 });
  }
  const services =
    typeof servicesOrGetter === 'function'
      ? servicesOrGetter()
      : servicesOrGetter;
  const policy = resolveBridgeServicePolicy(services, id, remote);
  let deployment: ResolvedServiceDeployment;
  const proxy = createHandler({
    forwardHttpErrors: true,
    async buildVersion() {
      deployment = await resolveDeployment(id);
      return deployment.buildVersion;
    },
    validate(info) {
      if (
        info.moduleName !== id ||
        new URL(info.url).origin !== expectedOrigin
      ) {
        return new Response('Invalid Service module or page URL', {
          status: 400,
        });
      }
    },
    async render(info) {
      const headers: Record<string, string> = {};
      for (const name of policy.forwardHeaders || []) {
        const value = request.headers.get(name);
        if (value !== null) headers[name.toLowerCase()] = value;
      }
      const requestInfo = { ...info, headers };
      const customFetch =
        (await policy.resolveFetch?.({
          id,
          remoteName: remote.name,
          expose: deployment.expose,
          url: deployment.url,
          request: requestInfo,
        })) ?? policy.fetch;
      return fetchService(requestInfo, {
        ...policy,
        ...deployment,
        ...(customFetch ? { fetch: customFetch } : {}),
      });
    },
  });
  return proxy(request, { work });
}
