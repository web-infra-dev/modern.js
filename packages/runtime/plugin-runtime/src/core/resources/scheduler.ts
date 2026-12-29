import { RESOURCE_STAGES } from '@modern-js/utils/universal';
import { type BundlerRuntime, getBundlerRuntime, getNonce } from './bundler';
import { wrapChunkLoading } from './chunkLoading';
import { isDiscardedPayload, loadExternalPayload } from './externalPayload';
import { appendLink, isRequested, supportsPrefetch } from './link';
import { isSavingData, now, watchFirstPaint, watchIdle } from './pageSignals';
import type {
  ChunkId,
  ExternalStagePayload,
  ResourceStageRecord,
  ResourceStageReport,
  RuntimeStageConfig,
  StageFile,
  StagePayload,
} from './types';

export const DEFAULT_STAGE_ORDER = ['visible', 'interactive', 'idle'];
const ELEMENT_STAGES = ['viewport', 'interaction'];
/** Stages that are not page stages in order: always arrived. */
const UNORDERED_STAGES = ['critical', ...ELEMENT_STAGES];
const DEFAULT_CONCURRENCY = 4;
/** A prefetch that reports neither load nor error stops holding its slot. */
const PREFETCH_TIMEOUT_MS = 30000;

type QueueItem = { chunkId: ChunkId; stage: string };

/** Owner of the chunks the entry level lists ask for. */
const ENTRY_OWNER = '';

const isAbsoluteUrl = (url: string) =>
  /^([a-z][a-z\d+\-.]*:)?\/\//i.test(url) || url.startsWith('/');

export class ResourceStageScheduler {
  private config: RuntimeStageConfig = { o: DEFAULT_STAGE_ORDER };

  private hasConfig = false;

  /** Stage -> chunk ids, in declaration order. */
  private lists = new Map<string, ChunkId[]>();

  /** Chunk id -> URLs of its CSS files. */
  private cssFiles = new Map<ChunkId, string[]>();

  /** Element stage declaration key -> chunk ids, from the build. */
  private elements = new Map<string, ChunkId[]>();

  /** Chunk ids without a JS file. */
  private noScript = new Set<string>();

  private canPrefetch = typeof document === 'undefined' || supportsPrefetch();

  private routeLists?: StagePayload['r'];

  /** Routes whose lists were added, so a navigation adds only new ones. */
  private appliedRoutes = new Set<string>();

  /**
   * Chunk id -> what asked for it: the entry, or the ids of routes. A chunk
   * only routes the user left asked for leaves the queue.
   */
  private owners = new Map<ChunkId, Set<string>>();

  private pendingRoutes?: string[];

  /** Bundle that owns this scheduler. */
  readonly bundleId?: string;

  private pendingExternal = new Map<string, number>();

  private initializing = true;

  /** Chunk id -> stage that queued it, so a chunk is fetched once. */
  private queued = new Map<ChunkId, string>();

  private urgent: QueueItem[] = [];

  private inFlight = new Map<string, number>();

  private arrived = new Map<string, number>();

  /**
   * Stages the application marks that did not arrive when the page became
   * idle. Their files download then, as nothing else does, but the stage
   * itself still waits for `mark()` or its timeout.
   */
  private released = new Set<string>();

  private records = new Map<ChunkId, ResourceStageRecord>();

  private skipped = new Set<string>();

  private reportCallbacks: ((report: ResourceStageReport) => void)[] = [];

  private bundler?: BundlerRuntime;

  private nonce = getNonce();

  /** Calls a loader without loading anything; the chunk ids it asked for. */
  private captureChunkIds: (loader: () => unknown) => ChunkId[];

  private timers: ReturnType<typeof setTimeout>[] = [];

  private afterVisible: (() => void)[] = [];

  /** Stage -> callbacks waiting for the stage to finish downloading. */
  private waiters = new Map<string, (() => void)[]>();

  constructor(payloads: StagePayload[], bundleId?: string) {
    this.bundler = getBundlerRuntime();
    const config = payloads.find(payload => payload.c)?.c;
    this.bundleId = config?.b ?? bundleId;
    if (config) {
      this.add({ c: config });
    }
    for (const payload of payloads) {
      this.add(payload);
    }
    this.initializing = false;
    this.captureChunkIds = wrapChunkLoading(this.bundler, (chunkId, fromLink) =>
      this.onChunkRequest(chunkId, fromLink),
    );
    if (typeof window !== 'undefined') {
      watchFirstPaint(() => this.mark('visible', true));
      watchIdle(() => this.mark('idle', true), this.config.i);
    }
    this.watchPageHide();
    this.pump();
  }

  add(payload: StagePayload) {
    // Stages and routes pushed by the runtime of another application.
    if (payload.b && this.bundleId && payload.b !== this.bundleId) {
      return;
    }
    if (payload.c?.b && this.bundleId && payload.c.b !== this.bundleId) {
      return;
    }
    if (payload.c && !this.hasConfig) {
      this.hasConfig = true;
      this.config = payload.c;
      for (const [stage, timeout] of Object.entries(payload.c.t ?? {})) {
        this.scheduleTimeout(stage, timeout);
      }
    }
    if (payload.s) {
      this.addLists(payload.s, payload.k, ENTRY_OWNER);
    }
    for (const [key, element] of Object.entries(payload.e ?? {})) {
      this.elements.set(key, element.s);
      for (const [chunkId, files] of Object.entries(element.k ?? {})) {
        this.cssFiles.set(chunkId, files);
      }
    }
    if (payload.r) {
      this.routeLists = { ...this.routeLists, ...payload.r };
    }
    if (payload.u) {
      if (this.canPrefetch) {
        this.loadExternal(payload.u);
      } else {
        // Nothing of it would be prefetched; do not download it.
        this.skipped.add(this.externalStage(payload.u));
      }
    }
    for (const chunkId of payload.d ?? []) {
      this.noScript.add(String(chunkId));
    }
    if (payload.a) {
      this.mark(payload.a[0], true, payload.a[1]);
    }
    if (payload.q) {
      this.setRoutes(payload.q);
    } else if (payload.r && this.pendingRoutes) {
      this.setRoutes(this.pendingRoutes);
    }
    this.pump();
  }

  /**
   * Client rendered pages do not know the matched routes until the router runs,
   * so their route lists are picked here. Server rendered pages already got the
   * lists of the matched routes from the server.
   */
  setRoutes(routeIds: string[]) {
    if (!this.routeLists) {
      this.pendingRoutes = routeIds;
      return;
    }
    this.pendingRoutes = undefined;
    for (const routeId of routeIds) {
      if (this.appliedRoutes.has(routeId)) {
        continue;
      }
      this.appliedRoutes.add(routeId);
      const list = this.routeLists[routeId];
      if (list?.p) {
        this.preloadCritical(list.p);
      }
      if (list?.s) {
        this.addLists(list.s, list.k, routeId);
      }
    }
    // After the new routes are added, so a chunk they share with a route the
    // user left keeps its place in the queue.
    for (const routeId of [...this.appliedRoutes]) {
      if (!routeIds.includes(routeId)) {
        this.appliedRoutes.delete(routeId);
        this.dropRoute(routeId);
      }
    }
    this.pump();
  }

  /**
   * The user left the route: chunks only it asked for and that did not start
   * downloading leave the queue. Coming back to the route queues them again.
   */
  private dropRoute(routeId: string) {
    const lists = this.routeLists?.[routeId]?.s ?? {};
    for (const chunkId of Object.values(lists).flat()) {
      const owners = this.owners.get(chunkId);
      if (!owners?.delete(routeId) || owners.size) {
        continue;
      }
      this.owners.delete(chunkId);
      if (this.isWaiting(chunkId)) {
        this.removeQueued(chunkId);
        this.queued.delete(chunkId);
      }
    }
  }

  /** Queued in a page stage list, and its download did not start. */
  private isWaiting(chunkId: ChunkId) {
    const stage = this.queued.get(chunkId);
    return Boolean(
      stage !== undefined && this.lists.get(stage)?.includes(chunkId),
    );
  }

  /**
   * `critical` declarations of a route on a client rendered page: the HTML
   * cannot preload them, so they are preloaded as soon as the route matches,
   * ahead of every stage.
   */
  private preloadCritical(
    files: NonNullable<NonNullable<StagePayload['r']>[string]['p']>,
  ) {
    for (const [chunkId, items] of Object.entries(files)) {
      if (this.request(chunkId, 'critical', items, 'preload')) {
        this.queued.set(chunkId, 'critical');
      }
    }
  }

  /**
   * A stage arrived. A stage the application marks, or one that timed out,
   * implies that earlier ones arrived too. A stage the framework detects only
   * stands for itself: earlier stages the application marks stay pending.
   */
  mark(stage: string, auto = false, time = now()) {
    if (auto && this.config.m?.includes(stage)) {
      return;
    }
    if (this.arrived.has(stage)) {
      return;
    }
    const order = this.config.o;
    const index = order.indexOf(stage);
    for (let i = 0; i <= index; i++) {
      if (this.arrived.has(order[i])) {
        continue;
      }
      if (auto && i < index && this.config.m?.includes(order[i])) {
        if (stage === 'idle') {
          this.released.add(order[i]);
        }
        continue;
      }
      this.arrived.set(order[i], time);
      this.onArrived(order[i]);
    }
    if (index === -1 && !UNORDERED_STAGES.includes(stage)) {
      this.arrived.set(stage, time);
    }
    this.pump();
  }

  /**
   * Element stages: prefetch the chunks of a declaration when its element
   * triggers. The build maps the declaration key to its chunks and CSS, so
   * nothing runs. Without a key in the mapping (a declaration the build did
   * not process, e.g. in a package outside `include`), the loader is called
   * while chunk loading is captured, so only the chunk ids are recorded; an
   * `import()` that is not split into a chunk runs its module then.
   */
  prefetchElement(
    key: string | undefined,
    loader: () => unknown,
    stage: string,
  ) {
    if (this.shouldSkip(stage)) {
      return;
    }
    const mapped = key === undefined ? undefined : this.elements.get(key);
    const chunkIds = mapped ?? this.captureChunkIds(loader);
    for (const chunkId of chunkIds) {
      if (this.queued.has(chunkId)) {
        // The element triggers before the page stage that lists the chunk
        // arrives or gets to it: the earliest of the two wins.
        if (!this.isWaiting(chunkId)) {
          continue;
        }
        this.removeQueued(chunkId);
      }
      this.queued.set(chunkId, stage);
      this.urgent.push({ chunkId, stage });
    }
    this.pump();
  }

  /**
   * Resolves when the stage arrived and the prefetches of it and every
   * earlier stage finished, so code run then finds its files in the cache.
   */
  whenDone(stage: string): Promise<void> {
    if (this.isDone(stage)) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      this.waiters.set(stage, [...(this.waiters.get(stage) ?? []), resolve]);
    });
  }

  private isDone(stage: string) {
    const order = this.config.o;
    const index = order.indexOf(stage);
    if (index === -1) {
      // `critical` is preloaded by the HTML and element stages per element:
      // done once nothing of the stage is downloading. An unknown stage has
      // nothing to wait for.
      return (
        !this.inFlight.get(stage) &&
        !this.urgent.some(item => item.stage === stage)
      );
    }
    if (!this.arrived.has(stage)) {
      return false;
    }
    const stages = order.slice(0, index + 1);
    return stages.every(
      item =>
        // Left for the application to mark, and not downloaded at idle when
        // saving data: later stages do not wait for it.
        (!this.arrived.has(item) &&
          this.released.has(item) &&
          this.shouldSkip('idle')) ||
        (!this.lists.get(item)?.length &&
          !this.inFlight.get(item) &&
          !this.pendingExternal.get(item)),
    );
  }

  private resolveWaiters() {
    for (const [stage, callbacks] of this.waiters) {
      if (this.isDone(stage)) {
        this.waiters.delete(stage);
        for (const callback of callbacks) {
          callback();
        }
      }
    }
  }

  onReport(callback: (report: ResourceStageReport) => void) {
    this.reportCallbacks.push(callback);
  }

  getReport(): ResourceStageReport {
    return {
      stages: Object.fromEntries(this.arrived),
      records: [...this.records.values()],
      skipped: [...this.skipped],
    };
  }

  hasConfiguredStages(): boolean {
    return this.hasConfig;
  }

  getKnownStages(): string[] {
    return [...UNORDERED_STAGES, ...this.config.o];
  }

  private addLists(
    lists: Record<string, ChunkId[]>,
    cssFiles: Record<string, string[]> | undefined,
    owner: string,
  ) {
    for (const [chunkId, files] of Object.entries(cssFiles ?? {})) {
      this.cssFiles.set(chunkId, files);
    }
    const rank = (stage: string) => {
      const index = this.config.o.indexOf(stage);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    for (const [stage, chunkIds] of Object.entries(lists)) {
      const list = this.lists.get(stage) ?? [];
      for (const chunkId of chunkIds) {
        this.owners.set(
          chunkId,
          (this.owners.get(chunkId) ?? new Set()).add(owner),
        );
        const queuedStage = this.queued.get(chunkId);
        if (queuedStage !== undefined) {
          // A route can need a chunk earlier than the entry declared it.
          if (rank(stage) >= rank(queuedStage)) {
            continue;
          }
          this.removeQueued(chunkId);
        }
        this.queued.set(chunkId, stage);
        list.push(chunkId);
      }
      this.lists.set(stage, list);
    }
  }

  private onArrived(stage: string) {
    if (stage === 'visible') {
      this.flushAfterVisible();
    }
    const order = this.config.o;
    const next = order[order.indexOf(stage) + 1];
    if (next && this.config.t?.[next] !== undefined) {
      this.scheduleTimeout(next, this.config.t[next]);
    }
  }

  /**
   * A stage with a timeout is marked when the timeout passes after its
   * previous stage arrived, even if the application never marks it. The first
   * stage in the order counts from navigation start.
   */
  private scheduleTimeout(stage: string, timeout: number) {
    const order = this.config.o;
    const index = order.indexOf(stage);
    const previous = order[index - 1];
    if (index > 0 && previous && !this.arrived.has(previous)) {
      return;
    }
    if (typeof setTimeout === 'undefined') {
      return;
    }
    // The first stage counts from navigation start.
    const start = index > 0 && previous ? this.arrived.get(previous)! : 0;
    const delay = Math.max(0, start + timeout - now());
    this.timers.push(setTimeout(() => this.mark(stage), delay));
  }

  private shouldSkip(stage: string) {
    if (!this.canPrefetch) {
      this.skipped.add(stage);
      return true;
    }
    if (stage !== 'idle' && !ELEMENT_STAGES.includes(stage)) {
      return false;
    }
    const skip = isSavingData();
    if (skip) {
      this.skipped.add(stage);
    }
    return skip;
  }

  /** The stage whose files are downloaded now: arrived, and earlier ones done. */
  private nextItem(): QueueItem | undefined {
    if (this.urgent.length) {
      return this.urgent.shift();
    }
    for (const stage of this.config.o) {
      const list = this.lists.get(stage);
      const pending = (list?.length ?? 0) + (this.inFlight.get(stage) ?? 0);
      const arrived = this.arrived.has(stage);
      if (
        (!arrived && !this.released.has(stage)) ||
        this.pendingExternal.get(stage)
      ) {
        return undefined;
      }
      if (list?.length) {
        // Downloaded because the page is idle: same rule as `idle`. The list
        // is kept for when the stage does arrive, and later stages go on.
        if (!arrived && this.shouldSkip('idle')) {
          continue;
        }
        if (this.shouldSkip(stage)) {
          list.length = 0;
          continue;
        }
        return { chunkId: list.shift()!, stage };
      }
      if (pending) {
        return undefined;
      }
    }
    return undefined;
  }

  private pump() {
    if (this.initializing || typeof document === 'undefined') {
      return;
    }
    const limit = this.config.n ?? DEFAULT_CONCURRENCY;
    let total = [...this.inFlight.values()].reduce((a, b) => a + b, 0);
    while (total < limit) {
      const item = this.nextItem();
      if (!item) {
        break;
      }
      if (this.prefetch(item)) {
        total++;
      }
    }
    this.resolveWaiters();
  }

  private prefetch({ chunkId, stage }: QueueItem) {
    const bundler = this.bundler;
    if (!bundler) {
      return false;
    }
    const publicPath = bundler.publicPath();
    const files: StageFile[] = [
      ...(this.noScript.has(String(chunkId))
        ? []
        : [[publicPath + bundler.filename(chunkId), 'script'] as StageFile]),
      ...(this.cssFiles.get(String(chunkId)) ?? []).map(
        file =>
          [
            isAbsoluteUrl(file) ? file : publicPath + file,
            'style',
          ] as StageFile,
      ),
    ];
    return this.request(chunkId, stage, files, 'prefetch');
  }

  /** Download the files of a chunk with `<link>` tags, once per chunk. */
  private request(
    chunkId: ChunkId,
    stage: string,
    files: StageFile[],
    rel: 'prefetch' | 'preload',
  ) {
    if (typeof document === 'undefined') {
      return false;
    }
    const record = this.getRecord(chunkId);
    if (
      record.requested !== undefined ||
      record.linkRequested !== undefined ||
      record.prefetchStart !== undefined
    ) {
      // Already prefetched, or the application or the router loads it at
      // normal priority.
      return false;
    }
    const urls = files.filter(([url]) => !isRequested(url));
    if (!urls.length) {
      return false;
    }
    record.stage = stage;
    record.prefetchStart = now();
    let remaining = urls.length;
    this.inFlight.set(stage, (this.inFlight.get(stage) ?? 0) + 1);
    const finish = () => {
      remaining--;
      if (remaining > 0) {
        return;
      }
      record.prefetchEnd = now();
      record.prefetchStatus = status;
      this.inFlight.set(stage, (this.inFlight.get(stage) ?? 1) - 1);
      this.pump();
    };
    // The worst result of the chunk's files.
    let status: NonNullable<ResourceStageRecord['prefetchStatus']> = 'ok';
    for (const file of urls) {
      let settled = false;
      const timer = setTimeout(() => done('timeout'), PREFETCH_TIMEOUT_MS);
      const done = (result: 'ok' | 'error' | 'timeout') => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (result !== 'ok' && status !== 'error') {
            status = result;
          }
          finish();
        }
      };
      const link = appendLink(file, rel, this.config, this.nonce);
      link.onload = () => done('ok');
      link.onerror = () => done('error');
    }
    return true;
  }

  private getRecord(chunkId: ChunkId) {
    let record = this.records.get(chunkId);
    if (!record) {
      record = { chunkId };
      this.records.set(chunkId, record);
    }
    return record;
  }

  /**
   * The page asks the bundler for a chunk: it leaves the queue (the bundler
   * loads it at normal priority), and the request and load time are recorded
   * for the analysis.
   */
  private onChunkRequest(chunkId: ChunkId, fromLink: boolean) {
    const record = this.getRecord(chunkId);
    this.removeQueued(chunkId);
    // The router prefetching a route for `<Link prefetch>` and the
    // application's `import()` are recorded apart: a chunk the router
    // fetched first is still recorded when the application asks for it.
    if (fromLink) {
      record.linkRequested ??= now();
      return undefined;
    }
    record.requested ??= now();
    return () => {
      record.loaded ??= now();
    };
  }

  private removeQueued(chunkId: ChunkId) {
    const stage = this.queued.get(chunkId);
    if (!stage) {
      return;
    }
    const list = this.lists.get(stage);
    const index = list?.indexOf(chunkId) ?? -1;
    if (index >= 0) {
      list!.splice(index, 1);
    }
    this.urgent = this.urgent.filter(item => item.chunkId !== chunkId);
  }

  private watchPageHide() {
    if (typeof window === 'undefined') {
      return;
    }
    window.addEventListener(
      'pagehide',
      () => {
        if (!this.reportCallbacks.length) {
          return;
        }
        const report = this.getReport();
        for (const callback of this.reportCallbacks) {
          try {
            callback(report);
          } catch (error) {
            console.error(error);
          }
        }
      },
      // Not once: a page restored from the back/forward cache is hidden again.
    );
  }

  /** Earliest stage an external payload has lists for. */
  private externalStage(payload: ExternalStagePayload) {
    const firstStage =
      typeof payload === 'string' ? this.config.o[0] : payload[1];
    return this.config.o.includes(firstStage) ? firstStage : this.config.o[0];
  }

  /** A payload too large for the HTML is fetched after first paint. */
  private loadExternal(payload: ExternalStagePayload) {
    const url = typeof payload === 'string' ? payload : payload[0];
    const stage = this.externalStage(payload);
    this.pendingExternal.set(stage, (this.pendingExternal.get(stage) ?? 0) + 1);

    const load = () =>
      loadExternalPayload(
        // Relative to the public path with `assetPrefix: 'auto'`.
        isAbsoluteUrl(url) ? url : (this.bundler?.publicPath() ?? '') + url,
        this.config,
        this.nonce,
        () => {
          const remaining = (this.pendingExternal.get(stage) ?? 1) - 1;
          if (remaining) {
            this.pendingExternal.set(stage, remaining);
          } else {
            this.pendingExternal.delete(stage);
          }
          this.pump();
        },
      );
    if (this.arrived.has('visible')) {
      load();
    } else {
      this.afterVisible.push(load);
    }
  }

  /** Run work that waits for first paint. */
  private flushAfterVisible() {
    const callbacks = this.afterVisible;
    this.afterVisible = [];
    for (const callback of callbacks) {
      callback();
    }
  }
}

type GlobalStages = StagePayload[] | ResourceStagesGlobal;

export interface ResourceStagesGlobal {
  push: (payload: StagePayload) => void;
  report: () => ResourceStageReport;
  scheduler: ResourceStageScheduler;
}

/**
 * One scheduler per page, kept on `window` so copies of this package share it.
 * Payloads pushed before the scheduler starts are consumed on start.
 */
export const getResourceStageScheduler = (
  bundleId?: string,
): ResourceStageScheduler | undefined => {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const global = window as unknown as Record<string, GlobalStages | undefined>;
  const current = global[RESOURCE_STAGES];
  if (current && !Array.isArray(current)) {
    // Another application's scheduler: its lists are not for this bundle.
    const owner = current.scheduler.bundleId;
    return owner && bundleId && owner !== bundleId
      ? undefined
      : current.scheduler;
  }
  // The HTML lists were built for another application on the page; leave the
  // scheduler to that application.
  const owner = current?.find(payload => payload.c?.b)?.c?.b;
  if (owner && bundleId && owner !== bundleId) {
    return undefined;
  }
  const scheduler = new ResourceStageScheduler(current ?? [], bundleId);
  global[RESOURCE_STAGES] = {
    push: (payload: StagePayload) => {
      if (!isDiscardedPayload()) {
        scheduler.add(payload);
      }
    },
    report: () => scheduler.getReport(),
    scheduler,
  };
  return scheduler;
};
