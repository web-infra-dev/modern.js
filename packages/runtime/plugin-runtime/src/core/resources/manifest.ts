import type {
  ResourcePreload,
  ResourcePreloadPlan,
  RoutePreloadPlan,
} from '@modern-js/utils/universal';
import type { ChunkId, ExternalStagePayload } from './types';

export type { ResourcePreload as PreloadItem };

export interface SelectiveCssRoutePlan {
  /** Blocking stylesheets for core / entry / direct route styles. */
  critical?: string[];
  /** Blocking stylesheets for above-the-fold SSR deferred components. */
  ssrVisible?: string[];
  /** Offscreen viewport SSR component stylesheets (loaded non-blocking when deferViewportCss is enabled). */
  ssrViewport?: string[];
  /** Client-only (`ssr: false` / `<NoSSR>`) stylesheets excluded from SSR `<head>`. */
  clientOnly?: string[];
}

export interface SelectiveCssPlan {
  enabled: boolean;
  deferViewportCss?: boolean;
  /** Client-only CSS URLs excluded across routes. */
  clientOnly?: string[];
  /** Per-route selective CSS plan keyed by route id. */
  routes?: Record<string, SelectiveCssRoutePlan>;
}

/** Resource stages in routes-manifest.json, written by ResourceStagesPlugin. */
export interface ResourceStagesManifest extends ResourcePreloadPlan {
  version: 1;
  routes: Record<string, RouteStages>;
  selectiveCss?: SelectiveCssPlan;
}

export interface RouteStages extends RoutePreloadPlan {
  /** Declared stage -> chunk ids. */
  s?: Record<string, ChunkId[]>;
  /** Route JS configured to load after critical. */
  rs?: Record<string, ChunkId[]>;
  /** Chunk id -> URLs of its CSS files. */
  k?: Record<string, string[]>;
  /** External payload of all declarations at runtime. */
  u?: ExternalStagePayload;
  /** External payload that also includes the route rule. */
  ur?: ExternalStagePayload;
}
