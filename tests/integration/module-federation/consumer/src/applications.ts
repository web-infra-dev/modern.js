import {
  SNAPSHOT_EXPIRED_CODE,
  createSnapshotExpiredError,
  type ApplicationsLoadResult,
  type DiscoveryContext,
  type GlobalModuleInfo,
  type RemoteRoute,
  type SnapshotExpiredEvent,
} from '@modern-js/runtime/mf';
import {
  consumeForceNetworkReload,
  emitTelemetry,
  getExpiredPolicy,
  getSsrTracesSnapshot,
  isForceNetworkReloadPending,
  markHydratedFromSSR,
  recordDiscoveryTrace,
  recordExpiredEvent,
  registerTelemetryStateProvider,
  resetServerTraces,
  restoreSsrTraces,
} from './telemetry';

interface ChildSourceRef {
  source: string;
  deploymentId?: string;
  producerManifestUrl: string;
  moduleName: string;
  expose: string;
  route: string;
}

interface DeploymentPayload {
  version: 1;
  consumer: string;
  consumerManifestUrl?: string;
  sid?: string;
  deliveryMode?: 'full' | 'layered';
  partialRoot?: boolean;
  pathClipped?: boolean;
  routes: RemoteRoute[];
  moduleInfo: GlobalModuleInfo;
  sources?: Record<string, ChildSourceRef>;
  fixedChildren?: Record<string, DeploymentPayload>;
  bundledChildren?: Record<string, DeploymentPayload>;
}

interface MountRecord {
  source: string;
  deploymentId?: string;
  deliveryMode: 'full' | 'layered';
  pathClipped: boolean;
  sources: Record<string, ChildSourceRef>;
  fixedChildren?: Record<string, DeploymentPayload>;
  bundledChildren?: Record<string, DeploymentPayload>;
  cachedSnapshot?: DeploymentPayload;
}

const isBrowser = () => typeof window !== 'undefined';

function apiBase(): string {
  return (
    process.env.MF_LAB_API ||
    (isBrowser() ? window.location.origin : 'http://localhost:4306')
  );
}

function childSourceKey(
  moduleName: string,
  expose: string,
  versionOrUrl: string,
): string {
  const trimmed = expose.trim();
  const normalized =
    !trimmed || trimmed === '.'
      ? '.'
      : trimmed.startsWith('./')
        ? trimmed
        : `./${trimmed.replace(/^\/+/, '')}`;
  return `${moduleName}::${normalized}::${versionOrUrl}`;
}

const acceptedSids = new Map<string, string>();
const committedMounts = new Map<string, MountRecord>();
const stagedMounts = new Map<string, Map<string, MountRecord>>();
const stagedSids = new Map<string, Map<string, string>>();

registerTelemetryStateProvider({
  getAcceptedSids: () => Object.fromEntries(acceptedSids.entries()),
  getCommittedMounts: () => committedMounts.values(),
});

function getMountRecord(
  mountId: string,
  transactionId?: string,
): MountRecord | undefined {
  if (transactionId) {
    const staged = stagedMounts.get(transactionId)?.get(mountId);
    if (staged) return staged;
  }
  return isBrowser() ? committedMounts.get(mountId) : undefined;
}

function getAcceptedSid(
  source: string,
  transactionId?: string,
): string | undefined {
  if (isBrowser()) {
    const committed = acceptedSids.get(source);
    if (committed !== undefined) return committed;
  }
  return transactionId ? stagedSids.get(transactionId)?.get(source) : undefined;
}

function stageMountRecord(
  mountId: string,
  record: MountRecord,
  sid: string | undefined,
  transactionId?: string,
): void {
  if (!transactionId) {
    committedMounts.set(mountId, record);
    if (sid !== undefined) acceptedSids.set(record.source, sid);
    return;
  }
  let txMounts = stagedMounts.get(transactionId);
  if (!txMounts) {
    txMounts = new Map();
    stagedMounts.set(transactionId, txMounts);
  }
  txMounts.set(mountId, record);
  if (sid !== undefined) {
    let txSids = stagedSids.get(transactionId);
    if (!txSids) {
      txSids = new Map();
      stagedSids.set(transactionId, txSids);
    }
    txSids.set(record.source, sid);
  }
}

function toMountRecord(
  source: string,
  snap: DeploymentPayload,
  deliveryMode: 'full' | 'layered',
  options: { deploymentId?: string; cacheRoot?: boolean } = {},
): MountRecord {
  const pathClipped = Boolean(snap.partialRoot || snap.pathClipped);
  return {
    source,
    deploymentId: options.deploymentId,
    deliveryMode,
    pathClipped,
    sources: snap.sources || {},
    fixedChildren: snap.fixedChildren,
    bundledChildren: snap.bundledChildren,
    cachedSnapshot: options.cacheRoot && !pathClipped ? snap : undefined,
  };
}

async function fetchDeployment(params: {
  source: string;
  pathname: string;
  basename: string;
  expectedSid?: string;
  deploymentId?: string;
  signal?: AbortSignal;
}): Promise<DeploymentPayload> {
  const query = new URLSearchParams({
    source: params.source,
    pathname: params.pathname,
    basename: params.basename,
    env: isBrowser() ? 'browser' : 'ssr',
  });
  if (params.expectedSid) query.set('expectedSid', params.expectedSid);
  if (params.deploymentId) query.set('deploymentId', params.deploymentId);

  const response = await fetch(
    `${apiBase()}/_lab/deployments/discover?${query}`,
    { signal: params.signal, cache: 'no-store' },
  );
  const body = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;

  if (response.status === 409 || body.code === SNAPSHOT_EXPIRED_CODE) {
    throw createSnapshotExpiredError(
      typeof body.error === 'string'
        ? body.error
        : `Deployment snapshot expired for "${params.source}".`,
      {
        source: typeof body.source === 'string' ? body.source : params.source,
        expectedSid:
          typeof body.expectedSid === 'string'
            ? body.expectedSid
            : params.expectedSid,
        receivedSid:
          typeof body.receivedSid === 'string' ? body.receivedSid : undefined,
      },
    );
  }

  if (!response.ok) {
    throw new Error(
      typeof body.error === 'string'
        ? body.error
        : `Discovery request failed with HTTP ${response.status}.`,
    );
  }

  return body as unknown as DeploymentPayload;
}

function traceResult(
  ctx: DiscoveryContext,
  started: number,
  meta: {
    consumer: string;
    source: string;
    deliveryMode: string;
    pathClipped?: boolean;
    fetchKind: 'http' | 'bundled-memory' | 'fixed-memory' | 'root-cache';
    snap?: DeploymentPayload;
    error?: unknown;
  },
): void {
  recordDiscoveryTrace({
    pathname: ctx.pathname,
    basename: ctx.basename,
    mountId: ctx.mountId,
    consumer: meta.consumer,
    source: meta.source,
    deliveryMode: meta.deliveryMode,
    pathClipped: Boolean(meta.pathClipped),
    fetchKind: meta.fetchKind,
    sid: meta.snap?.sid,
    durationMs: Date.now() - started,
    routes: (meta.snap?.routes || []).map(r => `${r.route} -> ${r.moduleName}`),
    moduleInfoKeys: Object.keys(meta.snap?.moduleInfo || {}),
    ...(meta.error
      ? {
          error:
            meta.error instanceof Error
              ? meta.error.message
              : String(meta.error),
        }
      : {}),
  });
}

export default async function load(
  ctx: DiscoveryContext,
): Promise<ApplicationsLoadResult> {
  const started = Date.now();

  // 1) Root layer discovery
  if (!ctx.consumer) {
    if (!isBrowser()) resetServerTraces();
    const forceHttp = consumeForceNetworkReload();
    const cachedRoot = isBrowser()
      ? committedMounts.get(ctx.mountId)
      : undefined;

    if (
      isBrowser() &&
      !forceHttp &&
      cachedRoot?.cachedSnapshot &&
      !cachedRoot.pathClipped
    ) {
      const snap = cachedRoot.cachedSnapshot;
      stageMountRecord(ctx.mountId, cachedRoot, snap.sid, ctx.transactionId);
      traceResult(ctx, started, {
        consumer: 'portal (root)',
        source: 'portal',
        deliveryMode: cachedRoot.deliveryMode,
        fetchKind: 'root-cache',
        snap,
      });
      return { routes: snap.routes, moduleInfo: snap.moduleInfo };
    }

    try {
      const snap = await fetchDeployment({
        source: 'portal',
        pathname: ctx.pathname,
        basename: ctx.basename,
        expectedSid: getAcceptedSid('portal', ctx.transactionId),
        signal: ctx.signal,
      });
      const deliveryMode = snap.deliveryMode || 'layered';
      const record = toMountRecord('portal', snap, deliveryMode, {
        cacheRoot: true,
      });
      stageMountRecord(ctx.mountId, record, snap.sid, ctx.transactionId);
      traceResult(ctx, started, {
        consumer: 'portal (root)',
        source: 'portal',
        deliveryMode,
        pathClipped: record.pathClipped,
        fetchKind: 'http',
        snap,
      });
      return { routes: snap.routes, moduleInfo: snap.moduleInfo };
    } catch (error) {
      traceResult(ctx, started, {
        consumer: 'portal (root)',
        source: 'portal',
        deliveryMode: cachedRoot?.deliveryMode || 'unknown',
        pathClipped: cachedRoot?.pathClipped,
        fetchKind: 'http',
        error,
      });
      throw error;
    }
  }

  // 2) Child layer discovery
  const parentRecord = ctx.parentMountId
    ? getMountRecord(ctx.parentMountId, ctx.transactionId)
    : undefined;
  if (!parentRecord) {
    throw new Error(
      `No deployment source context found for parent mount "${ctx.parentMountId ?? ''}".`,
    );
  }

  const key = childSourceKey(
    ctx.consumer.moduleName,
    ctx.consumer.expose,
    ctx.consumer.versionOrUrl,
  );
  const childRef = parentRecord.sources[key];
  if (!childRef) {
    throw new Error(
      `Unknown child deployment source for "${ctx.consumer.moduleName}" (${ctx.consumer.expose}).`,
    );
  }
  const consumerLabel = `${ctx.consumer.moduleName} (${ctx.consumer.expose})`;

  // 2a) Pinned child snapshot embedded in parent
  const fixedSnap = parentRecord.fixedChildren?.[key];
  if (fixedSnap) {
    stageMountRecord(
      ctx.mountId,
      toMountRecord(childRef.source, fixedSnap, parentRecord.deliveryMode, {
        deploymentId: childRef.deploymentId,
      }),
      undefined,
      ctx.transactionId,
    );
    traceResult(ctx, started, {
      consumer: consumerLabel,
      source: childRef.source,
      deliveryMode: 'fixed-snapshot',
      fetchKind: 'fixed-memory',
      snap: fixedSnap,
    });
    return { routes: fixedSnap.routes, moduleInfo: fixedSnap.moduleInfo };
  }

  // 2b) Full-delivery pre-bundled child snapshot (0 extra HTTP fetch)
  const bundledSnap = parentRecord.bundledChildren?.[key];
  if (bundledSnap && !isForceNetworkReloadPending()) {
    const expectedSid = getAcceptedSid(childRef.source, ctx.transactionId);
    if (expectedSid && bundledSnap.sid && expectedSid !== bundledSnap.sid) {
      throw createSnapshotExpiredError(
        `Child source "${childRef.source}" expired: expected "${expectedSid}", got "${bundledSnap.sid}".`,
        {
          source: childRef.source,
          expectedSid,
          receivedSid: bundledSnap.sid,
        },
      );
    }
    stageMountRecord(
      ctx.mountId,
      toMountRecord(childRef.source, bundledSnap, 'full'),
      bundledSnap.sid,
      ctx.transactionId,
    );
    traceResult(ctx, started, {
      consumer: consumerLabel,
      source: childRef.source,
      deliveryMode: 'full',
      fetchKind: 'bundled-memory',
      snap: bundledSnap,
    });
    return { routes: bundledSnap.routes, moduleInfo: bundledSnap.moduleInfo };
  }

  // 2c) Layered delivery: fetch child source over HTTP on demand
  try {
    const childSnap = await fetchDeployment({
      source: childRef.source,
      pathname: ctx.pathname,
      basename: ctx.basename,
      deploymentId: childRef.deploymentId,
      expectedSid: getAcceptedSid(childRef.source, ctx.transactionId),
      signal: ctx.signal,
    });
    const record = toMountRecord(childRef.source, childSnap, 'layered', {
      deploymentId: childRef.deploymentId,
    });
    stageMountRecord(ctx.mountId, record, childSnap.sid, ctx.transactionId);
    traceResult(ctx, started, {
      consumer: consumerLabel,
      source: childRef.source,
      deliveryMode: 'layered',
      pathClipped: record.pathClipped,
      fetchKind: 'http',
      snap: childSnap,
    });
    return { routes: childSnap.routes, moduleInfo: childSnap.moduleInfo };
  } catch (error) {
    traceResult(ctx, started, {
      consumer: consumerLabel,
      source: childRef.source,
      deliveryMode: 'layered',
      fetchKind: 'http',
      error,
    });
    throw error;
  }
}

export const lifecycle = {
  onCommit(transactionId: string) {
    if (!isBrowser()) {
      committedMounts.clear();
      acceptedSids.clear();
    }
    for (const [mountId, record] of stagedMounts.get(transactionId) || []) {
      committedMounts.set(mountId, record);
    }
    for (const [source, sid] of stagedSids.get(transactionId) || []) {
      acceptedSids.set(source, sid);
    }
    stagedMounts.delete(transactionId);
    stagedSids.delete(transactionId);
    emitTelemetry();
  },

  onDiscard(transactionId: string) {
    stagedMounts.delete(transactionId);
    stagedSids.delete(transactionId);
    emitTelemetry();
  },

  dehydrate() {
    return {
      version: 1,
      acceptedSids: Object.fromEntries(acceptedSids.entries()),
      mounts: Object.fromEntries(committedMounts.entries()),
      ssrTraces: getSsrTracesSnapshot(),
    };
  },

  hydrate(state: unknown) {
    if (!state || typeof state !== 'object') return;
    const data = state as {
      version?: number;
      acceptedSids?: Record<string, string>;
      mounts?: Record<string, MountRecord>;
      ssrTraces?: unknown;
    };
    if (data.version !== 1) return;
    markHydratedFromSSR();
    acceptedSids.clear();
    committedMounts.clear();
    for (const [source, sid] of Object.entries(data.acceptedSids || {})) {
      acceptedSids.set(source, sid);
    }
    for (const [mountId, record] of Object.entries(data.mounts || {})) {
      committedMounts.set(mountId, record);
    }
    restoreSsrTraces(data.ssrTraces);
    emitTelemetry();
  },
};

export async function onSnapshotExpired(
  event: SnapshotExpiredEvent,
): Promise<'reload' | 'defer'> {
  const policy = getExpiredPolicy();
  recordExpiredEvent(event, policy);
  return policy;
}
