import { matchRoutes } from '@modern-js/runtime-utils/router';
import type { ServerUserConfig } from '@modern-js/app-tools';
import {
  type StaticHandlerContext,
  isRouteErrorResponse,
} from '@modern-js/runtime-utils/router';
import type { SSRConfig } from './shared';

export function attributesToString(attributes: Record<string, any>) {
  // Iterate through the properties and convert them into a string, only including properties that are not undefined.
  return Object.entries(attributes).reduce((str, [key, value]) => {
    return value === undefined ? str : `${str} ${key}="${value}"`;
  }, '');
}

/**
 * @param source
 * @param searchValue
 * @param replaceValue
 * @returns
 */
export function safeReplace(
  source: string,
  searchValue: string | RegExp,
  replaceValue: string,
) {
  return source.replace(searchValue, () => replaceValue);
}

export function checkIsNode(): boolean {
  return typeof process !== 'undefined' && process.release?.name === 'node';
}

// Holds each inlined build output once, so its size is bounded by the build.
const assetCache = new Map<string, Promise<string>>();

/**
 * Read a build output file (e.g. an inlined css / js chunk) by its absolute path.
 * Inlining only applies in production, where build outputs don't change at
 * runtime, so the content is cached. Failed reads are not cached.
 */
export function readAssetWithCache(filepath: string): Promise<string> {
  const cached = assetCache.get(filepath);
  if (cached) {
    return cached;
  }

  const content = import('fs/promises').then(fs =>
    fs.readFile(filepath, 'utf-8'),
  );
  assetCache.set(filepath, content);
  // Only drops the failed entry, callers still receive the rejection.
  content.catch(() => {
    if (assetCache.get(filepath) === content) {
      assetCache.delete(filepath);
    }
  });
  return content;
}

/**
 * forked from https://github.com/remix-run/remix/blob/main/packages/remix-server-runtime/errors.ts
 * license at https://github.com/remix-run/remix/blob/main/LICENSE.md
 */
export function serializeErrors(
  errors: StaticHandlerContext['errors'],
): StaticHandlerContext['errors'] {
  if (!errors) {
    return null;
  }
  const entries = Object.entries(errors);
  const serialized: StaticHandlerContext['errors'] = {};
  for (const [key, val] of entries) {
    // Hey you!  If you change this, please change the corresponding logic in
    // deserializeErrors
    if (isRouteErrorResponse(val)) {
      serialized[key] = { ...val, __type: 'RouteErrorResponse' };
    } else if (val instanceof Error) {
      serialized[key] = {
        message: val.message,
        stack: val.stack,
        __type: 'Error',
      };
    } else {
      serialized[key] = val;
    }
  }
  return serialized;
}

export function getSSRConfigByEntry(
  entryName: string,
  ssr?: ServerUserConfig['ssr'],
  ssrByEntries?: ServerUserConfig['ssrByEntries'],
) {
  if (ssrByEntries?.[entryName]) {
    return ssrByEntries[entryName];
  }

  return ssr || true;
}

export function getSSRMode(ssrConfig?: SSRConfig): 'string' | 'stream' | false {
  if (typeof ssrConfig === 'boolean') {
    const result = ssrConfig ? 'stream' : false;
    return result;
  }

  const result = ssrConfig?.mode === 'string' ? 'string' : 'stream';
  return result;
}

const getLinkAttributes = (linkTag: string) => {
  const attributes = new Map<string, string>();
  const attributeRegExp =
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;

  while ((match = attributeRegExp.exec(linkTag))) {
    const [, name, doubleQuotedValue, singleQuotedValue, unquotedValue] = match;
    if (name.toLowerCase() === 'link') {
      continue;
    }
    attributes.set(
      name.toLowerCase(),
      doubleQuotedValue ?? singleQuotedValue ?? unquotedValue ?? '',
    );
  }

  return attributes;
};

const getStylesheetHrefs = (template: string) => {
  const hrefs = new Set<string>();
  const linkTags = template.match(/<link\b[^>]*>/gi) ?? [];

  for (const linkTag of linkTags) {
    const attributes = getLinkAttributes(linkTag);
    const href = attributes.get('href');
    const rel = attributes.get('rel');

    if (
      href !== undefined &&
      rel
        ?.split(/\s+/)
        .some(relToken => relToken.toLowerCase() === 'stylesheet')
    ) {
      hrefs.add(href);
    }
  }

  return hrefs;
};

/**
 * Returns a function that tells whether the template already contains a
 * `<link rel="stylesheet">` for a css URL.
 * Other link rels (e.g. `<link rel="prefetch">` emitted by `performance.prefetch`,
 * or `<link rel="preload" as="style">`) may reference the same css URL but do not
 * apply styles, so they must not block stylesheet injection during SSR.
 *
 * Callers check several css URLs against one template. The template is parsed
 * on the first check and the result is reused for the other ones, so a request
 * without css assets does not parse it at all.
 */
export const createStylesheetLinkChecker = (template: string) => {
  let hrefs: Set<string> | undefined;

  return (href: string) => {
    if (!hrefs) {
      hrefs = getStylesheetHrefs(template);
    }
    return hrefs.has(href);
  };
};

/**
 * Collect the style URLs the HTML already applies or preloads:
 * `<link rel="stylesheet">` and `<link rel="preload" as="style">`. A critical
 * preload of such a file would be a second tag for the same response, and
 * would take a place in the critical budget the page does not need.
 */
export const getLoadedStyleUrls = (html: string) => {
  const urls = new Set<string>();
  for (const linkTag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attributes = getTagAttributes(linkTag);
    const href = attributes.get('href');
    const rel = attributes.get('rel');
    if (
      href &&
      (hasRelToken(rel, 'stylesheet') ||
        (hasRelToken(rel, 'preload') &&
          attributes.get('as')?.toLowerCase() === 'style'))
    ) {
      urls.add(href);
    }
  }
  return urls;
};

/**
 * Ids of the routes matched by the current request, outermost first. Empty
 * when the entry has no router.
 */
export const getMatchedRouteIds = (runtimeContext: {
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
