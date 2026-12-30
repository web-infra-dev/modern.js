export type BuiltinPageStage = 'critical' | 'visible' | 'interactive' | 'idle';

export type ElementStage = 'viewport' | 'interaction';

export type DiagnosticMode = 'warn' | 'error';

export interface StageBudget {
  /** Compressed (gzip) bytes, e.g. `180kB` or `184320`. */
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

export interface StagedRenderingCheckConfig {
  /** Route-scoped static dependency leak detection. @default 'warn' */
  leak?: boolean | DiagnosticMode;
  /** Compile-time option/stage/boundary contract validation. @default 'warn' */
  boundary?: boolean | DiagnosticMode;
  /** Module path substrings or RegExps exempted from diagnostics. */
  allowlist?: Array<string | RegExp>;
  /** Optional path (relative to appDirectory) to a JSON baseline file of accepted legacy leaks. */
  baseline?: string;
}

export interface StagedRenderingUserConfig {
  /**
   * Custom stages, and built-in stages the application marks itself
   * (`{ interactive: { manual: true, timeout: 2000 } }`).
   */
  stages?: Record<string, CustomStageConfig>;
  /**
   * Upper limits per stage. `critical` defaults to what Fast 4G downloads in a
   * third of the 1.8 s first paint target. Explicitly declared `critical`
   * modules are never silently downgraded; violations follow `budgetMode`.
   */
  budget?: Record<string, StageBudget>;
  /**
   * How budget violations on explicitly declared `critical` modules are
   * handled:
   * - `'warn'` (default): keeps explicitly declared `critical` modules in HTML
   *   preload without silent downgrade and emits a build warning.
   * - `'error'`: keeps explicitly declared `critical` modules and fails the
   *   build (CI gate).
   * @default 'warn'
   */
  budgetMode?: DiagnosticMode;
  /**
   * Route JS of streaming SSR pages. `true` preloads the JS of the matched
   * routes with a low priority within the `critical` budget, the rest at
   * `visible` (deferred `stagedComponent` chunks are automatically protected);
   * an object sets the stage per route id (`false` leaves a route out).
   * @default false
   */
  streamingRoutePreload?: boolean | Record<string, BuiltinPageStage | false>;
  /**
   * Pre-hydration early action capture bootstrap script strategy (paired with
   * `useEarlyAction`).
   * - `'auto'` (default): inspects Rspack ModuleGraph and injects the inline
   *   capture script only into SSR entries referencing `useEarlyAction`.
   * - `true` / `false` / `{ entries }`: force enable, disable, or limit to
   *   selected SSR entry names.
   * @default 'auto'
   */
  eventReplay?: 'auto' | boolean | { entries: string[] };
  /**
   * Build-time static checks (route-scoped static dependency leak check +
   * component boundary and option contract validation).
   * @default 'warn'
   */
  check?: boolean | DiagnosticMode | StagedRenderingCheckConfig;
  /**
   * Source files in `node_modules` are not scanned or macro-transformed, except
   * the packages matched here.
   */
  include?: Array<string | RegExp>;
}

export type StagedRenderingConfig = StagedRenderingUserConfig;

export interface NormalizedLeakCheck {
  enabled: boolean;
  mode: DiagnosticMode;
  allowlist: Array<string | RegExp>;
  baseline?: string;
}

export interface NormalizedBoundaryCheck {
  enabled: boolean;
  mode: DiagnosticMode;
  allowlist: Array<string | RegExp>;
}

export interface NormalizedStagedChecks {
  leak: NormalizedLeakCheck;
  boundary: NormalizedBoundaryCheck;
}

const resolveMode = (
  value: boolean | DiagnosticMode | undefined,
  defaultMode: DiagnosticMode,
): { enabled: boolean; mode: DiagnosticMode } => {
  if (value === false) {
    return { enabled: false, mode: defaultMode };
  }
  if (value === undefined || value === true) {
    return { enabled: true, mode: defaultMode };
  }
  return { enabled: true, mode: value };
};

export const normalizeStagedChecks = (
  value: StagedRenderingUserConfig['check'] = 'warn',
): NormalizedStagedChecks => {
  if (value === false) {
    return {
      leak: { enabled: false, mode: 'warn', allowlist: [] },
      boundary: { enabled: false, mode: 'warn', allowlist: [] },
    };
  }
  if (value === true || value === 'warn' || value === 'error') {
    const mode: DiagnosticMode = value === 'error' ? 'error' : 'warn';
    return {
      leak: { enabled: true, mode, allowlist: [] },
      boundary: { enabled: true, mode, allowlist: [] },
    };
  }
  const allowlist = value.allowlist ?? [];
  const leak = resolveMode(value.leak, 'warn');
  const boundary = resolveMode(value.boundary, 'warn');
  return {
    leak: {
      enabled: leak.enabled,
      mode: leak.mode,
      allowlist,
      baseline: value.baseline,
    },
    boundary: {
      enabled: boundary.enabled,
      mode: boundary.mode,
      allowlist,
    },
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

const levenshtein = (a: string, b: string): number => {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
    }
  }
  return dp[m][n];
};

/** Return the closest candidate within a conservative edit distance for typo hints. */
export const findClosestMatch = (
  input: string,
  candidates: Iterable<string>,
): string | undefined => {
  const needle = input.toLowerCase();
  let best: string | undefined;
  let bestDist = Infinity;
  for (const candidate of candidates) {
    const dist = levenshtein(needle, candidate.toLowerCase());
    const threshold = Math.max(2, Math.floor(candidate.length / 2));
    if (dist < bestDist && dist <= threshold) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
};

export const PAGE_STAGES: BuiltinPageStage[] = [
  'critical',
  'visible',
  'interactive',
  'idle',
];

export const ELEMENT_STAGES: ElementStage[] = ['viewport', 'interaction'];

export const BUILTIN_STAGES = [...PAGE_STAGES, ...ELEMENT_STAGES] as const;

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
    throw new Error(`Invalid size "${value}" in performance.stagedRendering`);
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
  budgetMode: DiagnosticMode;
  leakCheck: NormalizedLeakCheck;
  boundaryCheck: NormalizedBoundaryCheck;
  config: StagedRenderingUserConfig;
}

/**
 * Validate the config and work out the download order: a custom stage goes
 * right after the stage named in `after`; several after the same stage keep
 * their config order.
 */
export const normalizeResourceStages = (
  config: StagedRenderingUserConfig = {},
): NormalizedResourceStages => {
  const order = ['visible', 'interactive', 'idle'];
  const manual: string[] = [];
  const timeouts: Record<string, number> = {};
  const custom = Object.entries(config.stages ?? {});

  for (const [name, stage] of custom) {
    const builtin = (PAGE_STAGES as string[]).includes(name);
    if (name === 'critical' || (ELEMENT_STAGES as string[]).includes(name)) {
      throw new Error(
        `performance.stagedRendering.stages.${name}: "${name}" cannot be configured.`,
      );
    }
    if (builtin) {
      if (stage.after) {
        throw new Error(
          `performance.stagedRendering.stages.${name}: built-in stages keep their order, remove "after".`,
        );
      }
    } else if (!stage.after || stage.timeout === undefined) {
      throw new Error(
        `performance.stagedRendering.stages.${name}: custom stages need "after" and "timeout".`,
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
        `performance.stagedRendering.stages: "after" of ${pending
          .map(([name]) => name)
          .join(', ')} does not name a known stage.`,
      );
    }
  }

  const checks = normalizeStagedChecks(config.check);

  return {
    order,
    known: new Set([...PAGE_STAGES, ...ELEMENT_STAGES, ...order]),
    manual,
    timeouts,
    network: NETWORK,
    firstPaintTarget: FIRST_PAINT_TARGET,
    inlineLimit: INLINE_LIMIT,
    budgetMode: config.budgetMode ?? 'warn',
    leakCheck: checks.leak,
    boundaryCheck: checks.boundary,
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
