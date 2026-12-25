import type { OnError, OnTiming } from '@modern-js/app-tools';

export enum SSRTimings {
  PRERENDER = 'ssr-prerender',
  RENDER_HTML = 'ssr-render-html',
  RENDER_SHELL = 'ssr-render-shell',
  /** String SSR: time spent waiting for deferred loader data (`ssr.deferredDataTimeout`). */
  DEFERRED_DATA = 'ssr-deferred-data',
  /** String SSR: deferred loader data did not settle within `ssr.deferredDataTimeout`. */
  DEFERRED_DATA_TIMEOUT = 'ssr-deferred-data-timeout',
}

export enum SSRErrors {
  PRERENDER = 'App Prerender',
  RENDER_HTML = 'App Render To HTML',
  RENDER_STREAM = 'An error occurs during streaming SSR',
  RENDER_SHELL = 'An error occurs during streaming render shell',
  LOADER_ERROR = 'App error occurs during data loader',
  DEFERRED_DATA_ERROR = 'App error occurs in deferred data of data loader',
}

export type Tracer = {
  onError: OnError;
  onTiming: OnTiming;
};
