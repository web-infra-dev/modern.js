export type BuiltinPageStage = 'critical' | 'visible' | 'interactive' | 'idle';

export type ElementStage = 'viewport' | 'interaction';

export type DiagnosticMode = 'warn' | 'error';

export interface StageBudget {
  /** Compressed (gzip) bytes, e.g. `600kB` or `614400`. */
  size?: string | number;
  /** Number of files. */
  requests?: number;
  /** Async levels from the entry to a declared chunk. */
  depth?: number;
}

export interface CustomStageConfig {
  /** The stage this one comes after. Required for custom stages. */
  after?: string;
  /**
   * Milliseconds after the previous stage arrives before the stage is marked
   * anyway. Required for custom stages.
   */
  timeout?: number;
  /** Built-in stages only: the application marks the stage itself. */
  manual?: boolean;
}

export interface LeakCheckUserConfig {
  /** `'warn'` logs build warnings; `'error'` fails the build on detected leaks. */
  mode?: DiagnosticMode;
  /** Module paths or patterns exempted from leak diagnostics. */
  allowlist?: (string | RegExp)[];
  /** Optional path (relative to appDirectory) to a JSON baseline file of accepted legacy leaks. */
  baseline?: string;
}

export interface BoundaryCheckUserConfig {
  /** `'warn'` logs build warnings; `'error'` fails the build on direct static violations. */
  mode?: DiagnosticMode;
  /** Module paths or patterns exempted from boundary diagnostics. */
  allowlist?: (string | RegExp)[];
}

export interface SelectiveCssUserConfig {
  /** Load offscreen `hydrateOn: 'viewport'` SSR component CSS non-blockingly. @default true */
  deferViewportCss?: boolean;
}

export interface ResourceStagesUserConfig {
  /**
   * Custom stages, and built-in stages the application marks itself
   * (`{ interactive: { manual: true } }`).
   */
  stages?: Record<string, CustomStageConfig>;
  /**
   * Upper limits per stage. `critical` defaults to what Fast 4G downloads in a
   * third of the 1.8 s first paint target. Explicitly declared `critical`
   * modules are reported according to `budgetMode` instead of being silently
   * downgraded.
   */
  budget?: Record<string, StageBudget>;
  /**
   * How budget violations on explicitly declared `critical` modules are
   * handled:
   * - `'overflow'` (default, legacy compatible): warns and moves overflowed
   *   declarations to `visible`.
   * - `'warn'`: keeps explicitly declared `critical` modules in HTML preload
   *   without silent downgrade and emits a build warning.
   * - `'error'`: keeps explicitly declared `critical` modules and fails the
   *   build (CI gate).
   */
  budgetMode?: 'overflow' | DiagnosticMode;
  /**
   * Route JS of streaming SSR pages. `true` preloads the JS of the matched
   * routes with a low priority within the `critical` budget, the rest at
   * `visible`; an object does the same and sets the stage of some routes by
   * route id (`false` leaves a route out). Off by default.
   */
  streamingRoutePreload?: boolean | Record<string, BuiltinPageStage | false>;
  /**
   * Classify CSS into `criticalCss`, `ssrAsyncCss` (visible / viewport), and
   * `clientOnlyAsyncCss` so SSR excludes `ssr: false` modal CSS from `<head>`
   * and optionally defers offscreen viewport CSS.
   */
  selectiveCss?: boolean | SelectiveCssUserConfig;
  /**
   * Route-scoped static dependency leak check via ChunkGraph + ModuleGraph.
   * Detects deferred `stage.component()` / `stagedImport` modules pulled into
   * `entry.initial` or the active route's `route.chunks`, as well as `<Stage>`
   * wrapping statically imported unsplit components.
   */
  leakCheck?: boolean | DiagnosticMode | LeakCheckUserConfig;
  /**
   * Compile-time direct contract validation for `stage.component()` (e.g.
   * direct React Hooks or JSX event handlers inside `hydrateOn: 'never'`
   * components, `ssr: false` + `hydrateOn` conflicts, non-static macro options).
   */
  boundaryCheck?: boolean | DiagnosticMode | BoundaryCheckUserConfig;
  /**
   * Source files in `node_modules` are not scanned for declarations, except
   * the packages matched here.
   */
  include?: (string | RegExp)[];
}

export interface NormalizedLeakCheck {
  enabled: boolean;
  mode: DiagnosticMode;
  allowlist: (string | RegExp)[];
  baseline?: string;
}

export interface NormalizedBoundaryCheck {
  enabled: boolean;
  mode: DiagnosticMode;
  allowlist: (string | RegExp)[];
}

export interface NormalizedSelectiveCss {
  enabled: boolean;
  deferViewportCss: boolean;
}

export const normalizeLeakCheck = (
  value: ResourceStagesUserConfig['leakCheck'],
): NormalizedLeakCheck => {
  if (!value) {
    return { enabled: false, mode: 'warn', allowlist: [] };
  }
  if (value === true) {
    return { enabled: true, mode: 'warn', allowlist: [] };
  }
  if (value === 'warn' || value === 'error') {
    return { enabled: true, mode: value, allowlist: [] };
  }
  return {
    enabled: true,
    mode: value.mode ?? 'warn',
    allowlist: value.allowlist ?? [],
    baseline: value.baseline,
  };
};

export const normalizeBoundaryCheck = (
  value: ResourceStagesUserConfig['boundaryCheck'],
): NormalizedBoundaryCheck => {
  if (!value) {
    return { enabled: false, mode: 'warn', allowlist: [] };
  }
  if (value === true) {
    return { enabled: true, mode: 'warn', allowlist: [] };
  }
  if (value === 'warn' || value === 'error') {
    return { enabled: true, mode: value, allowlist: [] };
  }
  return {
    enabled: true,
    mode: value.mode ?? 'warn',
    allowlist: value.allowlist ?? [],
  };
};

export const normalizeSelectiveCss = (
  value: ResourceStagesUserConfig['selectiveCss'],
): NormalizedSelectiveCss => {
  if (!value) {
    return { enabled: false, deferViewportCss: false };
  }
  if (value === true) {
    return { enabled: true, deferViewportCss: true };
  }
  return {
    enabled: true,
    deferViewportCss: value.deferViewportCss ?? true,
  };
};

// Configuration examples use forward slashes on all platforms. Preserve
// native paths too so existing Windows-specific regular expressions still work.
export const matchesPatternList = (
  target: string,
  patterns: readonly (string | RegExp)[],
): boolean => {
  if (!patterns.length) return false;
  const portable = target.replace(/\\/g, '/');
  return patterns.some(pattern => {
    if (typeof pattern === 'string') {
      return target.includes(pattern) || portable.includes(pattern);
    }
    // Global and sticky expressions carry lastIndex across modules.
    const re = pattern.global || pattern.sticky ? new RegExp(pattern) : pattern;
    return re.test(target) || (portable !== target && re.test(portable));
  });
};

export const PAGE_STAGES: BuiltinPageStage[] = [
  'critical',
  'visible',
  'interactive',
  'idle',
];

export const ELEMENT_STAGES: ElementStage[] = ['viewport', 'interaction'];

/** Network the download times are estimated on: Chrome DevTools "Fast 4G". */
const NETWORK = { downlink: 9, rtt: 60 };
/** Milliseconds of first paint the `critical` budget is checked against. */
const FIRST_PAINT_TARGET = 1800;
/** Compressed bytes above which a stage list is written to a separate file. */
const INLINE_LIMIT = 2 * 1024;

export const parseSize = (value: string | number | undefined) => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'number') {
    return value;
  }
  const match = /^\s*([\d.]+)\s*(b|kb|kib|mb|mib)?\s*$/i.exec(value);
  if (!match) {
    throw new Error(`Invalid size "${value}" in performance.resourceStages`);
  }
  const unit = (match[2] ?? 'b').toLowerCase();
  const factor = unit.startsWith('m')
    ? 1024 * 1024
    : unit.startsWith('k')
      ? 1024
      : 1;
  return Math.round(Number(match[1]) * factor);
};

export interface NormalizedResourceStages {
  /** Scheduled stages in download order, `critical` and element stages excluded. */
  order: string[];
  /** Every stage name a declaration may use. */
  known: Set<string>;
  manual: string[];
  timeouts: Record<string, number>;
  network: { downlink: number; rtt: number };
  firstPaintTarget: number;
  inlineLimit: number;
  budgetMode: 'overflow' | DiagnosticMode;
  selectiveCss: NormalizedSelectiveCss;
  leakCheck: NormalizedLeakCheck;
  boundaryCheck: NormalizedBoundaryCheck;
  config: ResourceStagesUserConfig;
}

/**
 * Validate the config and work out the download order: a custom stage goes
 * right after the stage named in `after`; several after the same stage keep
 * their config order.
 */
export const normalizeResourceStages = (
  config: ResourceStagesUserConfig = {},
): NormalizedResourceStages => {
  const order = ['visible', 'interactive', 'idle'];
  const manual: string[] = [];
  const timeouts: Record<string, number> = {};
  const custom = Object.entries(config.stages ?? {});

  for (const [name, stage] of custom) {
    const builtin = (PAGE_STAGES as string[]).includes(name);
    if (name === 'critical' || (ELEMENT_STAGES as string[]).includes(name)) {
      throw new Error(
        `performance.resourceStages.stages.${name}: "${name}" cannot be configured.`,
      );
    }
    if (builtin) {
      if (stage.after) {
        throw new Error(
          `performance.resourceStages.stages.${name}: built-in stages keep their order, remove "after".`,
        );
      }
    } else if (!stage.after || stage.timeout === undefined) {
      throw new Error(
        `performance.resourceStages.stages.${name}: custom stages need "after" and "timeout".`,
      );
    }
    if (stage.manual || !builtin) {
      manual.push(name);
    }
    if (stage.timeout !== undefined) {
      timeouts[name] = stage.timeout;
    }
  }

  const pending = custom.filter(
    ([name]) => !(PAGE_STAGES as string[]).includes(name),
  );
  // Insert in passes so a custom stage can come after another custom stage.
  while (pending.length) {
    const before = pending.length;
    for (let i = 0; i < pending.length; i++) {
      const [name, stage] = pending[i];
      const after = stage.after!;
      const index = after === 'critical' ? -1 : order.indexOf(after);
      if (after !== 'critical' && index === -1) {
        continue;
      }
      let insertAt = index + 1;
      // keep config order among stages after the same one
      while (
        insertAt < order.length &&
        config.stages?.[order[insertAt]]?.after === after
      ) {
        insertAt++;
      }
      order.splice(insertAt, 0, name);
      pending.splice(i, 1);
      i--;
    }
    if (pending.length === before) {
      throw new Error(
        `performance.resourceStages.stages: "after" of ${pending
          .map(([name]) => name)
          .join(', ')} does not name a known stage.`,
      );
    }
  }

  return {
    order,
    known: new Set([...PAGE_STAGES, ...ELEMENT_STAGES, ...order]),
    manual,
    timeouts,
    network: NETWORK,
    firstPaintTarget: FIRST_PAINT_TARGET,
    inlineLimit: INLINE_LIMIT,
    budgetMode: config.budgetMode ?? 'overflow',
    selectiveCss: normalizeSelectiveCss(config.selectiveCss),
    leakCheck: normalizeLeakCheck(config.leakCheck),
    boundaryCheck: normalizeBoundaryCheck(config.boundaryCheck),
    config,
  };
};

/** Milliseconds to download `bytes` over `requests` requests on the network. */
export const estimateDownloadTime = (
  bytes: number,
  requests: number,
  network: { downlink: number; rtt: number },
  concurrency = 6,
) =>
  Math.round(
    (bytes * 8) / (network.downlink * 1000) +
      Math.ceil(requests / concurrency) * network.rtt,
  );
