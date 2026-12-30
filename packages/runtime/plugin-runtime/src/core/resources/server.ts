import { matchRoutes } from '@modern-js/runtime-utils/router';
import { getLinkAttributes } from '../server/utils';
import { renderRouteStages } from './html';
import type { ResourceStagesManifest } from './manifest';

const getTags = (html: string, name: 'link' | 'script') =>
  html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? [];

const hasRelToken = (rel: string | undefined, token: string) =>
  rel?.split(/\s+/).some(relToken => relToken.toLowerCase() === token) ?? false;

/** URLs of the `<link>` tags whose `rel` and `as` are accepted. */
const getLinkUrls = (
  html: string,
  accept: (rel: string | undefined, as: string | undefined) => boolean,
) => {
  const urls = new Set<string>();
  for (const linkTag of getTags(html, 'link')) {
    const attributes = getLinkAttributes(linkTag);
    const href = attributes.get('href');
    if (
      href &&
      accept(attributes.get('rel'), attributes.get('as')?.toLowerCase())
    ) {
      urls.add(href);
    }
  }
  return urls;
};

/**
 * Script URLs the HTML already loads or preloads: `<script src>`,
 * `<link rel="preload" as="script">` and `<link rel="modulepreload">`.
 * `<link rel="prefetch">` is a low priority hint for later navigations, so it
 * does not count.
 */
const getLoadedScriptUrls = (html: string) => {
  const urls = getLinkUrls(
    html,
    (rel, as) =>
      hasRelToken(rel, 'modulepreload') ||
      (hasRelToken(rel, 'preload') && as === 'script'),
  );
  for (const scriptTag of getTags(html, 'script')) {
    // The attribute parser of `<link>` tags reads any tag.
    const src = getLinkAttributes(scriptTag).get('src');
    if (src) {
      urls.add(src);
    }
  }
  return urls;
};

/**
 * Style URLs the HTML already applies or preloads: `<link rel="stylesheet">`
 * and `<link rel="preload" as="style">`. A critical preload of such a file
 * would be a second tag for the same response, and would take a place in the
 * critical budget the page does not need.
 */
const getLoadedStyleUrls = (html: string) =>
  getLinkUrls(
    html,
    (rel, as) =>
      hasRelToken(rel, 'stylesheet') ||
      (hasRelToken(rel, 'preload') && as === 'style'),
  );

/** `<link rel="stylesheet">` URLs of the HTML. */
const getStylesheetUrls = (html: string) =>
  getLinkUrls(html, rel => hasRelToken(rel, 'stylesheet'));

/**
 * Remove `<link rel="preload" as="style">` of the given URLs. The build writes
 * the `critical` preloads of an entry into the template; when the server also
 * outputs the same file as a stylesheet, the preload is a second tag for the
 * same response.
 */
const removeStylePreloads = (html: string, urls: ReadonlySet<string>) =>
  urls.size
    ? html.replace(/<link\b[^>]*>/gi, linkTag => {
        const attributes = getLinkAttributes(linkTag);
        const href = attributes.get('href');
        return href &&
          urls.has(href) &&
          hasRelToken(attributes.get('rel'), 'preload') &&
          attributes.get('as')?.toLowerCase() === 'style'
          ? ''
          : linkTag;
      })
    : html;

/**
 * Ids of the routes matched by the current request, outermost first. Empty
 * when the entry has no router.
 */
const getMatchedRouteIds = (runtimeContext: {
  routes?: unknown;
  routerContext?: { location: unknown; basename?: string };
}): string[] => {
  const { routes, routerContext } = runtimeContext;
  if (!routes || !routerContext) {
    return [];
  }
  const matches = matchRoutes(
    routes as Parameters<typeof matchRoutes>[0],
    routerContext.location as Parameters<typeof matchRoutes>[1],
    routerContext.basename,
  );
  return (matches ?? [])
    .map(match => match.route.id)
    .filter((id): id is string => Boolean(id));
};

/**
 * What server rendering adds to the HTML of a request for the matched routes,
 * when `performance.stagedRendering` is configured.
 *
 * `rendered` are the tags the server outputs besides the template: the route
 * CSS, and for string SSR the chunks loadable collected. Files they load are
 * not preloaded again.
 *
 * Returns the HTML to output after the route CSS, and the template without
 * the entry preloads of stylesheets `rendered` already applies. `undefined`
 * when the build wrote no stage lists (the application has no declaration).
 */
export const renderMatchedRouteStages = (
  mode: 'string' | 'stream',
  template: string,
  rendered: { css: string; js?: string },
  context: {
    entryName: string;
    runtimeContext: Parameters<typeof getMatchedRouteIds>[0];
    routeManifest?: {
      routeAssets?: Record<string, { assets?: string[] } | undefined>;
      resourceStages?: unknown;
    };
    nonce?: string;
    crossorigin?: boolean | 'anonymous' | 'use-credentials';
  },
) => {
  const { entryName, routeManifest } = context;
  const manifest = routeManifest?.resourceStages as
    ResourceStagesManifest | undefined;
  if (!manifest) {
    return undefined;
  }
  const routeAssets = routeManifest?.routeAssets ?? {};
  const appliedStyleUrls = getStylesheetUrls(rendered.css);
  return {
    html: renderRouteStages(
      manifest,
      getMatchedRouteIds(context.runtimeContext),
      {
        entryName,
        mode,
        // The entry assets (merged with `async-${entryName}` when async entry
        // is enabled) are already loaded by the entry `<script>` tags.
        loadedUrls: new Set([
          ...(routeAssets[entryName]?.assets ?? []),
          ...(routeAssets[`async-${entryName}`]?.assets ?? []),
          ...getLoadedScriptUrls(template),
          ...getLoadedScriptUrls(rendered.js ?? ''),
          ...getLoadedStyleUrls(template),
          ...getLoadedStyleUrls(rendered.css),
        ]),
        appliedStyleUrls,
        nonce: context.nonce,
        crossorigin: context.crossorigin,
      },
    ),
    template: removeStylePreloads(template, appliedStyleUrls),
  };
};
