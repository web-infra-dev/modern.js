import {
  DiscoveryError,
  type SnapshotExpiredError,
  createSnapshotExpiredError,
} from './errors';
import { type MountState, buildDiscoveredContext } from './mountState';
import type {
  ApplicationRef,
  DiscoverResult,
  DiscoveryDiagnostic,
  DiscoveryPhase,
  DiscoveryPriority,
  DiscoveryResolverModule,
} from './types';

const RELOAD_STORAGE_PREFIX = '__modern_mf_app_reload__:';

export function assertSidMatches(
  mount: MountState,
  receivedSid: string | undefined,
): void {
  if (
    mount.sid !== undefined &&
    receivedSid !== undefined &&
    mount.sid !== receivedSid
  ) {
    throw createSnapshotExpiredError(
      `Discovery mount "${mount.mountId}" snapshot sid changed from "${mount.sid}" to "${receivedSid}".`,
      {
        source: mount.mountId,
        expectedSid: mount.sid,
        receivedSid,
      },
    );
  }
}

export interface SnapshotExpirationContext {
  pathname: string;
  search: string;
  targetKey: string;
  mountId: string;
  consumer: ApplicationRef | null;
  depth: number;
  hookCalls: number;
  startedAt: number;
  phase?: DiscoveryPhase;
  priority?: DiscoveryPriority;
}

export function createSnapshotExpirationHandler(options: {
  isBrowser: boolean;
  maxReloads: number;
  reloadWindowMs: number;
  reloadPage: () => void;
  resolver?: DiscoveryResolverModule;
  mounts: Map<string, MountState>;
  onDiagnostic?: (diagnostic: DiscoveryDiagnostic) => void;
}) {
  const {
    isBrowser,
    maxReloads,
    reloadWindowMs,
    reloadPage,
    resolver,
    mounts,
    onDiagnostic,
  } = options;

  const readReloadCounter = (targetKey: string): number => {
    if (!isBrowser || typeof sessionStorage === 'undefined') return 0;
    try {
      const raw = sessionStorage.getItem(
        `${RELOAD_STORAGE_PREFIX}${targetKey}`,
      );
      if (!raw) return 0;
      const parsed = JSON.parse(raw) as { count?: number; ts?: number };
      if (
        typeof parsed.ts === 'number' &&
        Date.now() - parsed.ts > reloadWindowMs
      ) {
        sessionStorage.removeItem(`${RELOAD_STORAGE_PREFIX}${targetKey}`);
        return 0;
      }
      return typeof parsed.count === 'number' ? parsed.count : 0;
    } catch {
      return 0;
    }
  };

  const incrementReloadCounter = (targetKey: string, nextCount: number) => {
    if (!isBrowser || typeof sessionStorage === 'undefined') return;
    try {
      sessionStorage.setItem(
        `${RELOAD_STORAGE_PREFIX}${targetKey}`,
        JSON.stringify({ count: nextCount, ts: Date.now() }),
      );
    } catch {
      // Ignore storage quota / private-mode restrictions.
    }
  };

  const emit = (
    ctx: SnapshotExpirationContext,
    outcome: DiscoveryDiagnostic['outcome'],
    reason: string,
  ) => {
    onDiagnostic?.({
      target: ctx.targetKey,
      consumer: ctx.consumer,
      mountId: ctx.mountId,
      depth: ctx.depth,
      hookCalls: ctx.hookCalls,
      durationMs: Date.now() - ctx.startedAt,
      phase: ctx.phase,
      priority: ctx.priority,
      outcome,
      reason,
    });
  };

  return async function handleSnapshotExpired(
    error: SnapshotExpiredError,
    ctx: SnapshotExpirationContext,
  ): Promise<DiscoverResult> {
    if (!isBrowser) {
      emit(ctx, 'expired', error.message);
      throw error;
    }

    const reloadCount = readReloadCounter(ctx.targetKey);
    const decision = resolver?.onSnapshotExpired
      ? await resolver.onSnapshotExpired({
          reason: error.message,
          error,
          source: error.source,
          expectedSid: error.expectedSid,
          receivedSid: error.receivedSid,
          pathname: ctx.pathname,
          search: ctx.search,
          mountId: ctx.mountId,
          consumer: ctx.consumer,
          reloadCount,
        })
      : 'reload';

    if (decision === 'defer') {
      emit(ctx, 'deferred', error.message);
      const existing = [...mounts.values()].map(m =>
        buildDiscoveredContext(m, ctx.targetKey),
      );
      return {
        target: { pathname: ctx.pathname, search: ctx.search },
        contexts: Object.freeze(existing),
      };
    }

    if (reloadCount >= maxReloads) {
      emit(ctx, 'error', 'reload-loop-prevented');
      throw new DiscoveryError(
        `Snapshot expired repeatedly (${reloadCount} reloads within ${reloadWindowMs}ms); aborting reload to prevent an infinite loop.`,
        {
          code: 'RELOAD_LOOP',
          target: ctx.targetKey,
          consumer: ctx.consumer,
          mountId: ctx.mountId,
          depth: ctx.depth,
          cause: error,
        },
      );
    }

    incrementReloadCounter(ctx.targetKey, reloadCount + 1);
    emit(ctx, 'expired', 'reloading');
    reloadPage();
    throw error;
  };
}
