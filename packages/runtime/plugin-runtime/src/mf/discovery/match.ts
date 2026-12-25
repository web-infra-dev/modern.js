import { type RouteObject, matchRoutes } from '@modern-js/runtime-utils/router';
import { toRouteSkeleton as sdkToRouteSkeleton } from '@module-federation/sdk';
import { addBasename, normalizeBasename } from '../location';
import { DiscoveryError } from './errors';
import type {
  ApplicationRef,
  DiscoveredRoute,
  RemoteRoute,
  RouteSkeleton,
} from './types';

export function normalizeRoutePattern(route: string): string {
  const trimmed = route.trim();
  if (!trimmed || trimmed === '/') return '';
  return trimmed.replace(/^\/+/, '');
}

export function normalizeExposePath(expose: string): string {
  const trimmed = expose.trim();
  if (!trimmed || trimmed === '.') return '.';
  return trimmed.startsWith('./')
    ? trimmed
    : `./${trimmed.replace(/^\/+/, '')}`;
}

export function composeRemoteId(moduleName: string, expose: string): string {
  const normalized = normalizeExposePath(expose);
  if (normalized === '.') return moduleName;
  return `${moduleName}/${normalized.slice(2)}`;
}

export function isUrlLike(value: string): boolean {
  return (
    /^https?:\/\//i.test(value) ||
    value.startsWith('//') ||
    value.startsWith('/')
  );
}

export function isResolvedRemoteRoute(
  route: DiscoveredRoute | undefined,
): route is RemoteRoute {
  return Boolean(
    route &&
      typeof (route as RemoteRoute).moduleName === 'string' &&
      (route as RemoteRoute).moduleName.trim().length > 0 &&
      typeof (route as RemoteRoute).expose === 'string' &&
      (route as RemoteRoute).expose.trim().length > 0 &&
      typeof (route as RemoteRoute).versionOrUrl === 'string' &&
      (route as RemoteRoute).versionOrUrl.trim().length > 0,
  );
}

export function toRouteSkeleton(route: DiscoveredRoute): RouteSkeleton {
  return sdkToRouteSkeleton(route);
}

export function deriveMountId(
  parentMountId: string | undefined,
  matchedBasename: string,
  moduleName: string,
  expose: string,
): string {
  const parent = parentMountId || 'root';
  const base = normalizeBasename(matchedBasename);
  const normalizedExpose = normalizeExposePath(expose);
  return `${parent}::${base}::${moduleName}::${normalizedExpose}`;
}

export function validateRemoteRoutes(
  rawRoutes: unknown,
  consumer: ApplicationRef | null,
  mountId: string,
  target?: string,
): DiscoveredRoute[] {
  if (!Array.isArray(rawRoutes)) {
    throw new DiscoveryError(
      'Application discovery load() must return a routes array.',
      { code: 'INVALID_RESULT', consumer, mountId, target },
    );
  }
  const validated: DiscoveredRoute[] = [];
  const moduleVersions = new Map<string, string>();
  const seenRoutes = new Set<string>();

  for (const item of rawRoutes) {
    if (!item || typeof item !== 'object') {
      throw new DiscoveryError('Each discovered route must be an object.', {
        code: 'INVALID_ROUTE',
        consumer,
        mountId,
        target,
      });
    }
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.route !== 'string' || !candidate.route.trim()) {
      throw new DiscoveryError(
        'Discovered route requires a non-empty route string.',
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    if (candidate.title !== undefined && typeof candidate.title !== 'string') {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" title must be a string.`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    if (
      candidate.meta !== undefined &&
      (candidate.meta === null ||
        typeof candidate.meta !== 'object' ||
        Array.isArray(candidate.meta))
    ) {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" meta must be a plain object.`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    if (
      candidate.props !== undefined &&
      (candidate.props === null ||
        typeof candidate.props !== 'object' ||
        Array.isArray(candidate.props))
    ) {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" props must be a plain object.`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }

    const normalizedPattern = normalizeRoutePattern(candidate.route);
    if (seenRoutes.has(normalizedPattern)) {
      throw new DiscoveryError(
        `Duplicate discovered route pattern "${candidate.route}" in mount "${mountId}".`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    seenRoutes.add(normalizedPattern);

    const hasAnyAddressingField =
      candidate.moduleName !== undefined ||
      candidate.expose !== undefined ||
      candidate.versionOrUrl !== undefined;

    if (!hasAnyAddressingField) {
      if (
        candidate.discoverChildren !== undefined &&
        typeof candidate.discoverChildren !== 'boolean'
      ) {
        throw new DiscoveryError(
          `Discovered route "${candidate.route}" discoverChildren must be a boolean.`,
          { code: 'INVALID_ROUTE', consumer, mountId, target },
        );
      }
      validated.push({
        route: candidate.route.trim(),
        ...(candidate.title !== undefined ? { title: candidate.title } : {}),
        ...(candidate.meta
          ? { meta: { ...(candidate.meta as Record<string, unknown>) } }
          : {}),
        ...(candidate.props
          ? { props: { ...(candidate.props as Record<string, unknown>) } }
          : {}),
        ...(candidate.discoverChildren !== undefined
          ? { discoverChildren: candidate.discoverChildren }
          : {}),
      });
      continue;
    }

    if (
      typeof candidate.moduleName !== 'string' ||
      !candidate.moduleName.trim()
    ) {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" requires a non-empty moduleName.`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    if (typeof candidate.expose !== 'string' || !candidate.expose.trim()) {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" requires a non-empty expose.`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    if (
      typeof candidate.versionOrUrl !== 'string' ||
      !candidate.versionOrUrl.trim()
    ) {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" requires a non-empty versionOrUrl.`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }
    if (typeof candidate.discoverChildren !== 'boolean') {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" for module "${candidate.moduleName}" must explicitly declare boolean discoverChildren.`,
        { code: 'MISSING_DISCOVER_CHILDREN', consumer, mountId, target },
      );
    }
    if (
      candidate.render !== undefined &&
      candidate.render !== 'bridge' &&
      candidate.render !== 'component'
    ) {
      throw new DiscoveryError(
        `Discovered route "${candidate.route}" render hint must be "bridge" or "component".`,
        { code: 'INVALID_ROUTE', consumer, mountId, target },
      );
    }

    const moduleName = candidate.moduleName.trim();
    const versionOrUrl = candidate.versionOrUrl.trim();
    const existingVersion = moduleVersions.get(moduleName);
    if (existingVersion && existingVersion !== versionOrUrl) {
      throw new DiscoveryError(
        `Module "${moduleName}" has conflicting versions ("${existingVersion}" vs "${versionOrUrl}") within the same consumer.`,
        { code: 'MODULE_CONFLICT', consumer, mountId, target },
      );
    }
    moduleVersions.set(moduleName, versionOrUrl);

    validated.push({
      route: candidate.route.trim(),
      moduleName,
      expose: normalizeExposePath(candidate.expose),
      versionOrUrl,
      discoverChildren: candidate.discoverChildren,
      ...(candidate.title !== undefined ? { title: candidate.title } : {}),
      ...(candidate.meta
        ? { meta: { ...(candidate.meta as Record<string, unknown>) } }
        : {}),
      ...(candidate.props
        ? { props: { ...(candidate.props as Record<string, unknown>) } }
        : {}),
      ...(candidate.render
        ? { render: candidate.render as 'bridge' | 'component' }
        : {}),
    });
  }

  return validated;
}

export interface DynamicRouteMatch {
  route: DiscoveredRoute;
  matchedBasename: string;
}

function encodeMatchedPathnameBase(value: string): string {
  const preEncoded = (value || '/')
    .replace(/%/g, '%25')
    .replace(/\?/g, '%3F')
    .replace(/#/g, '%23')
    .replace(/ $/, '%20');
  try {
    const base = 'http://localhost';
    const href = /^\/\//.test(preEncoded) ? `${base}${preEncoded}` : preEncoded;
    return new URL(href, base).pathname;
  } catch {
    return preEncoded;
  }
}

/**
 * Match target pathname against candidate routes using React Router's real
 * route matching semantics (never prefix `startsWith`).
 */
export function matchDynamicRoute(
  routes: readonly DiscoveredRoute[],
  pathname: string,
  basename: string,
): DynamicRouteMatch | undefined {
  if (!routes.length) return undefined;
  const normalizedBase = normalizeBasename(basename);
  const routeObjects: RouteObject[] = routes.map((item, index) => ({
    id: `dyn-${index}`,
    path: normalizeRoutePattern(item.route) || '/',
  }));
  const matches = matchRoutes(
    routeObjects,
    { pathname },
    normalizedBase === '/' ? undefined : normalizedBase,
  );
  if (!matches?.length) return undefined;
  const leaf = matches[matches.length - 1];
  const index = Number(leaf.route.id?.replace(/^dyn-/, ''));
  const route = routes[index];
  if (!route) return undefined;
  const matchedBasename = normalizeBasename(
    addBasename(
      encodeMatchedPathnameBase(leaf.pathnameBase || '/'),
      normalizedBase,
    ),
  );
  return { route, matchedBasename };
}
