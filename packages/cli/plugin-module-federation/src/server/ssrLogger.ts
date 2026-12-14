import type { SSRCoordinatorEvent } from '@modern-js/server-core/node';
import { createDebugger, logger as defaultLogger } from '@modern-js/utils';

type MFSSRLogLevel = 'info' | 'warn' | 'error';

export interface MFSSRLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface MFSSRScopedLoggerOptions {
  app?: string;
  mode?: 'dev' | 'prod';
  logger?: MFSSRLogger | false;
}

export interface MFSSRRemoteTransition {
  name: string;
  fromVersion?: string;
  toVersion?: string;
  note?: string;
}

export interface MFSSRManifest503Info {
  path: string;
  reason: 'wait-timeout' | 'ssr-not-ready' | 'not-ready';
  waitedMs?: number;
  buildReady: boolean;
  ssrReady?: boolean;
  waitHeader: boolean;
}

export interface MFSSRScopedLogger {
  updateStart(info: {
    mode?: 'dev' | 'prod' | 'global';
    trigger?: string;
    operationId: string;
    remotes: MFSSRRemoteTransition[];
  }): void;
  updateReady(info: {
    mode?: 'dev' | 'prod' | 'global';
    remotes: string[];
    planMode: 'snapshot' | 'entries' | 'application';
    entries?: string[];
    reasons?: string[];
    generation?: number;
    timingsMs?: Record<string, number>;
    operationId: string;
  }): void;
  updateFallback(info: {
    remotes: string[];
    error: unknown;
    operationId?: string;
  }): void;
  updateFailed(info: {
    mode?: 'dev' | 'prod' | 'global';
    remotes?: string[];
    stage: string;
    mutationStarted?: boolean;
    phase?: string;
    timingsMs?: Record<string, number>;
    operationId?: string;
    error: unknown;
  }): void;
  updateAborted(info: {
    remotes: string[];
    stage: string;
    operationId?: string;
  }): void;
  coordinatorEvent(event: SSRCoordinatorEvent): void;
  manifest503(info: MFSSRManifest503Info): void;
  clearManifest503(): void;
  dispose(): void;
}

export const mfSSRDebug = createDebugger('mf-ssr');
export const mfSSRVerboseDebug = createDebugger('mf-ssr:verbose');
export const isMFSSRDebugEnabled = (): boolean => Boolean(mfSSRDebug.enabled);
export const isMFSSRVerboseDebugEnabled = (): boolean =>
  Boolean(mfSSRVerboseDebug.enabled);

const LOG_RANK: Record<string, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  verbose: 4,
};

function sanitize(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  if (typeof raw === 'number')
    return Number.isFinite(raw) ? String(raw) : undefined;
  const text = Array.isArray(raw)
    ? raw
        .map(v => (v == null ? '' : String(v).trim()))
        .filter(Boolean)
        .join(',')
    : raw instanceof Error
      ? raw.message || raw.name || 'Error'
      : String(raw);
  const single = text.replace(/\r?\n+/g, ' ').trim();
  if (!single) return undefined;
  const cut = single.length > 400 ? `${single.slice(0, 397)}...` : single;
  return /[\s="\\]/.test(cut)
    ? `"${cut.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : cut;
}

function formatLogFields(fields?: Record<string, unknown>): string {
  if (!fields) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    const formatted = sanitize(v);
    if (formatted !== undefined) parts.push(`${k}=${formatted}`);
  }
  return parts.join(' ');
}

function formatTimings(timingsMs?: Record<string, number>): string | undefined {
  if (!timingsMs) return undefined;
  const parts = Object.entries(timingsMs)
    .filter(
      ([k, v]) => k !== 'total' && Number.isFinite(v) && Math.round(v) > 0,
    )
    .map(([k, v]) => `${k}:${Math.round(v)}`);
  return parts.length ? parts.join(',') : undefined;
}

export function extractTargetVersion(target?: {
  manifest?: unknown;
  moduleInfo?: unknown;
}): string | undefined {
  const v =
    (target?.manifest as any)?.metaData?.buildInfo?.buildVersion ||
    (target?.moduleInfo as any)?.buildVersion;
  return typeof v === 'string' && v ? v : undefined;
}

function createThrottle(windowMs = 5_000) {
  const windows = new Map<string, { at: number; suppressed: number }>();
  return {
    check(key: string): number | null {
      const now = Date.now();
      const prev = windows.get(key);
      if (prev && now - prev.at < windowMs) {
        prev.suppressed++;
        return null;
      }
      const suppressed = prev?.suppressed || 0;
      windows.set(key, { at: now, suppressed: 0 });
      return suppressed;
    },
    clear: () => windows.clear(),
  };
}

export function createMFSSRLogger(
  options: MFSSRScopedLoggerOptions = {},
): MFSSRScopedLogger {
  const { app, mode: defaultMode = 'prod', logger } = options;
  const sink = logger === false ? undefined : (logger ?? defaultLogger);
  const admission = createThrottle();
  const manifest = createThrottle();

  const emit = (
    level: MFSSRLogLevel,
    event: string,
    fields?: Record<string, unknown>,
    headline?: string,
    mode: 'dev' | 'prod' | 'global' = defaultMode,
    err?: unknown,
  ) => {
    if (mode !== 'dev') {
      const cfg = process.env.MODERN_SERVER_LOG_LEVEL?.toLowerCase();
      if (cfg && LOG_RANK[cfg] !== undefined && LOG_RANK[level] > LOG_RANK[cfg])
        return;
    }
    if (!sink?.[level]) return;
    const withApp =
      app && fields && !('app' in fields)
        ? { app, ...fields }
        : app && !fields
          ? { app }
          : fields;
    const kv = formatLogFields(withApp);
    const head = headline
      ? `[MF SSR] ${event} ${headline}`
      : `[MF SSR] ${event}`;
    const line = kv ? `${head} ${kv}` : head;
    if (level === 'error' && err !== undefined) sink.error!(line, err);
    else sink[level]!(line);
  };

  return {
    updateStart(info) {
      const mode = info.mode ?? defaultMode;
      const headline = info.remotes
        .map(({ name, fromVersion, toVersion, note }) =>
          fromVersion && toVersion && fromVersion !== toVersion
            ? `${name} (${fromVersion}->${toVersion})`
            : toVersion
              ? `${name} (${toVersion})`
              : note
                ? `${name} (${note})`
                : name,
        )
        .join(', ');
      emit(
        'info',
        'Updating',
        { mode, trigger: info.trigger || 'api', op: info.operationId },
        headline || undefined,
        mode,
      );
    },
    updateReady(info) {
      const mode = info.mode ?? defaultMode;
      const scope =
        info.planMode === 'entries'
          ? 'partial'
          : info.planMode === 'snapshot'
            ? 'snapshot'
            : 'full';
      emit(
        'info',
        'Ready',
        {
          mode,
          scope,
          entries: scope === 'partial' ? info.entries : undefined,
          reason: scope === 'full' ? info.reasons : undefined,
          gen: info.generation,
          durationMs:
            info.timingsMs?.total !== undefined
              ? Math.round(info.timingsMs.total)
              : undefined,
          timings: formatTimings(info.timingsMs),
          op: info.operationId,
        },
        info.remotes.length ? info.remotes.join(', ') : undefined,
        mode,
      );
    },
    updateFallback(info) {
      const reason =
        info.error instanceof AggregateError && info.error.errors?.length
          ? `${info.error.message}: ${info.error.errors
              .map(e => (e instanceof Error ? e.message : String(e)))
              .filter(Boolean)
              .join('; ')}`
          : info.error instanceof Error
            ? info.error.message || info.error.name
            : String(info.error);
      emit('warn', 'Fallback', {
        scope: 'partial->full',
        remotes: info.remotes,
        reason,
        op: info.operationId,
      });
    },
    updateFailed(info) {
      const mode = info.mode ?? defaultMode;
      emit(
        'error',
        'Failed',
        {
          remotes: info.remotes,
          mode,
          stage: info.stage,
          mutationStarted: info.mutationStarted,
          phase: info.phase,
          durationMs:
            info.timingsMs?.total !== undefined
              ? Math.round(info.timingsMs.total)
              : undefined,
          op: info.operationId,
        },
        undefined,
        mode,
        info.error,
      );
    },
    updateAborted(info) {
      debugMFSSR('update-aborted', () => ({
        remotes: info.remotes,
        stage: info.stage,
        op: info.operationId,
      }));
    },
    coordinatorEvent(event) {
      if (event.type === 'admission') {
        const base = {
          decision: event.decision,
          reason: event.reason,
          phase: event.phase,
          gen: event.generation,
          entry: event.entryName,
          waitedMs: Math.round(event.waitedMs),
          active: event.activeRequests,
          pending: event.pendingRequests,
        };
        if (event.decision === 'csr' && event.reason === 'updating') {
          debugMFSSRVerbose('admission', () => ({ app, ...base }));
          return;
        }
        const suppressed = admission.check(
          `${event.phase}|${event.decision}|${event.reason}`,
        );
        if (suppressed !== null) {
          emit('warn', 'Admission', {
            ...base,
            suppressed: suppressed > 0 ? suppressed : undefined,
          });
        }
      } else if (event.type === 'drain-timeout') {
        emit('warn', 'Drain timeout', {
          drainTimeoutMs: event.drainTimeoutMs,
          active: event.activeRequests,
          scope: event.closedScope ?? 'all',
          gen: event.generation,
        });
      }
    },
    manifest503(info) {
      if (!info.waitHeader && info.reason === 'not-ready') {
        debugMFSSR('manifest-503', () => ({
          path: info.path,
          reason: info.reason,
          buildReady: info.buildReady,
          ssrReady: info.ssrReady,
          waitHeader: 0,
        }));
        return;
      }
      const suppressed = manifest.check(`${info.path}|${info.reason}`);
      if (suppressed !== null) {
        emit('warn', 'Manifest 503', {
          path: info.path,
          reason: info.reason,
          waitedMs:
            info.waitedMs !== undefined ? Math.round(info.waitedMs) : undefined,
          buildReady: info.buildReady,
          ssrReady: info.ssrReady,
          waitHeader: info.waitHeader ? 1 : 0,
          suppressed: suppressed > 0 ? suppressed : undefined,
        });
      }
    },
    clearManifest503: () => manifest.clear(),
    dispose() {
      admission.clear();
      manifest.clear();
    },
  };
}

export function debugMFSSR(
  event: string,
  fields?: Record<string, unknown> | (() => Record<string, unknown>),
): void {
  if (!mfSSRDebug.enabled) return;
  const kv = formatLogFields(typeof fields === 'function' ? fields() : fields);
  mfSSRDebug(kv ? `${event} ${kv}` : event);
}

export function debugMFSSRVerbose(
  event: string,
  fields?: Record<string, unknown> | (() => Record<string, unknown>),
): void {
  if (!mfSSRVerboseDebug.enabled) return;
  const kv = formatLogFields(typeof fields === 'function' ? fields() : fields);
  mfSSRVerboseDebug(kv ? `${event} ${kv}` : event);
}
