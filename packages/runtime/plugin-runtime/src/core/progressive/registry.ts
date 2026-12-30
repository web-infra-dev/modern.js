export type StageTarget = string | { all: true };

interface StageBoundaryEntry {
  name?: string;
  wake: (reason: string) => void;
  /** `false` for `hydrateOn: 'never'` or explicit `false` so `{ all: true }` skips them. */
  allowGlobalWake: boolean;
}

const allEntries = new Set<StageBoundaryEntry>();
const namedEntries = new Map<string, Set<StageBoundaryEntry>>();
const preActivatedNames = new Set<string>();

let lastRouteKey: string | undefined;
let navigationListenerInstalled = false;

function getCurrentRouteKey(): string | undefined {
  if (typeof window === 'undefined' || !window.location) {
    return undefined;
  }
  return `${window.location.pathname}${window.location.search}`;
}

function syncRouteScope(): void {
  const current = getCurrentRouteKey();
  if (current === undefined) {
    return;
  }
  if (lastRouteKey !== undefined && lastRouteKey !== current) {
    preActivatedNames.clear();
  }
  lastRouteKey = current;
}

function ensureNavigationCleanup(): void {
  if (navigationListenerInstalled || typeof window === 'undefined') {
    return;
  }
  navigationListenerInstalled = true;
  lastRouteKey = getCurrentRouteKey();
  window.addEventListener('popstate', () => {
    syncRouteScope();
  });
}

/**
 * Register a mounted `<StageBoundary>` or `<NoSSR>` boundary so
 * `activateStage(name)` or `activateStage({ all: true })` can imperatively wake
 * it without triggering parent re-renders.
 */
export function registerStageBoundary(
  name: string | undefined,
  wake: (reason: string) => void,
  options: { allowGlobalWake: boolean },
): () => void {
  ensureNavigationCleanup();
  syncRouteScope();

  const entry: StageBoundaryEntry = {
    name,
    wake,
    allowGlobalWake: options.allowGlobalWake,
  };
  allEntries.add(entry);

  if (name) {
    let bucket = namedEntries.get(name);
    if (!bucket) {
      bucket = new Set();
      namedEntries.set(name, bucket);
    }
    bucket.add(entry);

    // Pre-activation semantics: if `activateStage(name)` was called before
    // this boundary mounted on the current route, wake it immediately.
    if (preActivatedNames.has(name) && options.allowGlobalWake) {
      wake('manual');
    }
  }

  return () => {
    allEntries.delete(entry);
    if (name) {
      const bucket = namedEntries.get(name);
      if (bucket) {
        bucket.delete(entry);
        if (bucket.size === 0) {
          namedEntries.delete(name);
        }
      }
    }
  };
}

/**
 * Imperatively trigger hydration or client mount for one named boundary (or all
 * mounted boundaries sharing that `name`), or wake all pending dynamic
 * boundaries via `{ all: true }`. Covers SSR `<StageBoundary>`, CSR
 * `<StageBoundary>`, and `ssr: false` `<NoSSR>` uniformly.
 *
 * - Call inside `useEffect` or event callbacks (never at module top level).
 * - Idempotent: repeated calls on already activated boundaries are no-ops.
 * - Pre-activation: calling `activateStage(name)` before mount records `name`
 *   for the current route so the boundary activates immediately upon mount.
 * - `{ all: true }` explicitly skips `hydrateOn: 'never'` and explicit `false`.
 */
export function activateStage(target: StageTarget): void {
  ensureNavigationCleanup();
  syncRouteScope();

  if (typeof target === 'string') {
    if (!target) {
      return;
    }
    preActivatedNames.add(target);
    const bucket = namedEntries.get(target);
    if (bucket) {
      for (const entry of [...bucket]) {
        if (entry.allowGlobalWake) {
          entry.wake('manual');
        }
      }
    }
    return;
  }

  if (target && target.all === true) {
    for (const entry of [...allEntries]) {
      if (entry.allowGlobalWake) {
        entry.wake('manual-all');
      }
    }
  }
}

/** Clear pre-activated names (used on client navigation or in tests). */
export function resetStageRegistry(): void {
  preActivatedNames.clear();
  lastRouteKey = getCurrentRouteKey();
}
