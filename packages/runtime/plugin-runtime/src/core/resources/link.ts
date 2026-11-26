import type { RuntimeStageConfig, StageFile } from './types';

type CrossOriginConfig = Pick<RuntimeStageConfig, 'x' | 'z'>;

/**
 * The `crossorigin` the bundler runtime would put on a request for the URL,
 * so the cached response is reused: it always sets `use-credentials`, and
 * `anonymous` only for files from another origin; with Subresource Integrity
 * it sets `crossorigin` on every chunk.
 */
export const getCrossOrigin = (url: string, { x, z }: CrossOriginConfig) =>
  x &&
  (z ||
    x === 'use-credentials' ||
    new URL(url, location.href).origin !== location.origin)
    ? x
    : undefined;

/** Safari does not implement `<link rel="prefetch">` and fires no event for it. */
export const supportsPrefetch = () => {
  try {
    const { relList } = document.createElement('link');
    // Old browsers without `supports` do implement prefetch.
    return !relList?.supports || relList.supports('prefetch');
  } catch {
    return true;
  }
};

/**
 * The page already preloads the URL with a `<link>`, or the browser already
 * fetched it: it is not requested again.
 */
export const isRequested = (url: string) => {
  const { href } = new URL(url, location.href);
  const links = document.querySelectorAll('link[rel="preload"]');
  for (let i = 0; i < links.length; i++) {
    if ((links[i] as HTMLLinkElement).href === href) {
      return true;
    }
  }
  try {
    return performance.getEntriesByName(href).length > 0;
  } catch {
    return false;
  }
};

/**
 * Download a file with a `<link>` tag. Every tag the resource stages add to
 * the page is created here, so the request matches the one the bundler
 * runtime makes later and the browser serves that one from its cache.
 */
export const appendLink = (
  [url, as, integrity]: StageFile,
  rel: 'prefetch' | 'preload',
  config: CrossOriginConfig,
  nonce?: string,
) => {
  const link = document.createElement('link');
  link.rel = rel;
  link.as = as;
  link.href = url;
  const crossOrigin = getCrossOrigin(url, config);
  if (crossOrigin) {
    link.crossOrigin = crossOrigin;
  }
  if (integrity) {
    link.setAttribute('integrity', integrity);
    // A request with `integrity` needs CORS, like the preloads in the HTML.
    link.crossOrigin ||= 'anonymous';
  }
  if (nonce) {
    link.nonce = nonce;
  }
  if (rel === 'prefetch') {
    (link as HTMLLinkElement & { fetchPriority?: string }).fetchPriority =
      'low';
  }
  document.head.appendChild(link);
  return link;
};
