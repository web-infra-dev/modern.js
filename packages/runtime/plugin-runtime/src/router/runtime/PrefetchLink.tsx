'use client';
import {
  type Path,
  type RouteObject,
  Link as RouterLink,
  type LinkProps as RouterLinkProps,
  NavLink as RouterNavLink,
  type NavLinkProps as RouterNavLinkProps,
  matchRoutes,
  useHref,
  useLocation,
  useMatches,
  useResolvedPath,
} from '@modern-js/runtime-utils/router';
import React, { useContext, useMemo } from 'react';
import type {
  FocusEventHandler,
  MouseEventHandler,
  TouchEventHandler,
} from 'react';
import { InternalRuntimeContext } from '../../core/context';
import { asRoutePrefetch } from '../../core/resources/requestSource';
import type { RouteAssets, RouteManifest } from './types';

interface PrefetchHandlers {
  onFocus?: FocusEventHandler<Element>;
  onBlur?: FocusEventHandler<Element>;
  onMouseEnter?: MouseEventHandler<Element>;
  onMouseLeave?: MouseEventHandler<Element>;
  onTouchStart?: TouchEventHandler<Element>;
}

function composeEventHandlers<EventType extends React.SyntheticEvent | Event>(
  theirHandler: ((event: EventType) => any) | undefined,
  ourHandler: (event: EventType) => any,
): (event: EventType) => any {
  return event => {
    theirHandler?.(event);
    if (!event.defaultPrevented) {
      ourHandler(event);
    }
  };
}

/**
 * Modified from https://github.com/remix-run/remix/blob/9a0601bd704d2f3ee622e0ddacab9b611eb0c5bc/packages/remix-react/components.tsx#L218
 *
 * MIT Licensed
 * Author Michael Jackson
 * Copyright 2021 Remix Software Inc.
 * https://github.com/remix-run/remix/blob/2b5e1a72fc628d0408e27cf4d72e537762f1dc5b/LICENSE.md
 */
/**
 * Defines the prefetching behavior of the link:
 *
 * - "intent": Fetched when the user focuses or hovers the link
 * - "render": Fetched when the link is rendered
 * - "none": Never fetched
 */
type PrefetchBehavior = 'intent' | 'render' | 'none';
const ABSOLUTE_URL_REGEX = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
export interface LinkProps extends RouterLinkProps {
  prefetch?: PrefetchBehavior;
}
export interface NavLinkProps extends RouterNavLinkProps {
  prefetch?: PrefetchBehavior;
}

/**
 * Modified from https://github.com/remix-run/remix/blob/9a0601bd704d2f3ee622e0ddacab9b611eb0c5bc/packages/remix-react/components.tsx#L236
 *
 * MIT Licensed
 * Author Michael Jackson
 * Copyright 2021 Remix Software Inc.
 * https://github.com/remix-run/remix/blob/2b5e1a72fc628d0408e27cf4d72e537762f1dc5b/LICENSE.md
 */
function usePrefetchBehavior(
  prefetch: PrefetchBehavior,
  theirElementProps: PrefetchHandlers,
): [boolean, Required<PrefetchHandlers>] {
  const [maybePrefetch, setMaybePrefetch] = React.useState(false);
  const [shouldPrefetch, setShouldPrefetch] = React.useState(false);
  const { onFocus, onBlur, onMouseEnter, onMouseLeave, onTouchStart } =
    theirElementProps;

  React.useEffect(() => {
    if (prefetch === 'render') {
      setShouldPrefetch(true);
    }
  }, [prefetch]);

  const setIntent = () => {
    if (prefetch === 'intent') {
      setMaybePrefetch(true);
    }
  };

  const cancelIntent = () => {
    if (prefetch === 'intent') {
      setMaybePrefetch(false);
      setShouldPrefetch(false);
    }
  };

  React.useEffect(() => {
    if (maybePrefetch) {
      const id = setTimeout(() => {
        setShouldPrefetch(true);
      }, 100);
      return () => {
        clearTimeout(id);
      };
    }
  }, [maybePrefetch]);

  return [
    shouldPrefetch,
    {
      onFocus: composeEventHandlers(onFocus, setIntent),
      onBlur: composeEventHandlers(onBlur, cancelIntent),
      onMouseEnter: composeEventHandlers(onMouseEnter, setIntent),
      onMouseLeave: composeEventHandlers(onMouseLeave, cancelIntent),
      onTouchStart: composeEventHandlers(onTouchStart, setIntent),
    },
  ];
}

async function loadRouteModule(
  route: RouteObject,
  routeAssets: RouteAssets,
): Promise<string[] | void> {
  const routeId = route.id;
  if (!routeId) {
    return;
  }

  if (!routeAssets[routeId]) {
    return;
  }

  const { chunkIds } = routeAssets[routeId];

  if (!chunkIds) {
    return;
  }

  try {
    await Promise.all(
      chunkIds.map(chunkId => {
        // @ts-ignore
        const load = () => WEBPACK_CHUNK_LOAD?.(chunkId);
        // Recorded as a route prefetch, not a request of the application.
        return process.env.MODERN_RESOURCE_STAGES
          ? asRoutePrefetch(load)
          : load();
      }),
    );
  } catch (error) {
    console.error(error);
  }
}

const getRequestUrl = (pathname: string, routeId: string) => {
  const LOADER_ID_PARAM = '__loader';
  const DIRECT_PARAM = '__ssrDirect';
  const { protocol, host } = window.location;
  const url = new URL(pathname, `${protocol}//${host}`);
  url.searchParams.append(LOADER_ID_PARAM, routeId);
  url.searchParams.append(DIRECT_PARAM, 'true');
  return url;
};

const createDataHref = (href: string) => {
  return <link key={href} rel="prefetch" as="fetch" href={href} />;
};

const getDataHref = (
  route: RouteObject,
  pathname: string,
  basename: string,
) => {
  const { id } = route;

  const path = basename === '/' ? pathname : `${basename}${pathname}`;

  const url = getRequestUrl(path, id!);
  return createDataHref(url.toString());
};

const PrefetchPageLinks: React.FC<{ path: Path }> = ({ path }) => {
  const { pathname } = path;
  const context = useContext(InternalRuntimeContext);
  const { routeManifest, routes } = context;
  const { routeAssets } = routeManifest || {};
  const matches = Array.isArray(routes) ? matchRoutes(routes, pathname) : [];
  if (Array.isArray(matches) && routeAssets) {
    matches?.forEach(match => loadRouteModule(match.route, routeAssets));
  }

  if (!window._SSR_DATA) {
    return null;
  }

  return (
    <PrefetchDataLinks
      matches={matches}
      path={path}
      routeManifest={routeManifest!}
    />
  );
};

const PrefetchDataLinks: React.FC<{
  matches: ReturnType<typeof matchRoutes>;
  path: Path;
  routeManifest: RouteManifest;
}> = ({ matches, path, routeManifest }) => {
  const { pathname, search, hash } = path;
  const currentMatches = useMatches();
  const currentLocation = useLocation();
  const basename = useHref('/');
  const dataHrefs = useMemo(() => {
    return matches
      ?.filter((match, index) => {
        if (
          !match.route.loader ||
          typeof match.route.loader !== 'function' ||
          match.route.loader.length === 0
        ) {
          return false;
        }

        if (match.route.shouldRevalidate) {
          const currentUrl = new URL(
            currentLocation.pathname +
              currentLocation.search +
              currentLocation.hash,
            window.origin,
          );
          const nextUrl = new URL(pathname + search + hash, window.origin);
          const shouldLoad = match.route.shouldRevalidate({
            currentUrl,
            currentParams: currentMatches[0]?.params || {},
            nextUrl,
            nextParams: match.params,
            defaultShouldRevalidate: true,
          });

          if (typeof shouldLoad === 'boolean') {
            return shouldLoad;
          }
        }

        const currentMatch = currentMatches[index];
        if (!currentMatch || currentMatch.id !== match.route.id) {
          return true;
        }
        if (currentMatch.pathname !== match.pathname) {
          return true;
        }
        if (
          currentMatch.pathname.endsWith('*') &&
          currentMatch.params['*'] !== match.params['*']
        ) {
          return true;
        }
        return false;
      })
      .map(match => getDataHref(match.route, pathname, basename));
  }, [matches, pathname, routeManifest]);

  return <>{dataHrefs}</>;
};

type InputLinkProps<T> = T extends typeof RouterNavLink
  ? NavLinkProps
  : T extends typeof RouterLink
    ? LinkProps
    : never;

// useHref retains React Router's basename, relative path and navigator rules.
function ServerAnchor({ to, children }: RouterLinkProps) {
  const href = useHref(to);
  return (
    <a href={href} data-discover="true">
      {children}
    </a>
  );
}

const createPrefetchLink = <T extends typeof RouterLink | typeof RouterNavLink>(
  Link: T,
) => {
  if (process.env.MODERN_TARGET === 'node') {
    return React.forwardRef<HTMLAnchorElement, InputLinkProps<T>>(
      ({ to, prefetch: _prefetch, ...props }, ref) => {
        // The browser adds a second child for prefetch. Preserve its empty
        // slot during SSR so useId in descendants uses the same tree path.
        const children = props.children;
        const plain =
          typeof children !== 'function' &&
          Link === RouterLink &&
          typeof to === 'string' &&
          to.startsWith('/') &&
          !to.startsWith('//') &&
          Object.keys(props).every(key => key === 'children');
        return (
          <>
            {plain ? (
              <ServerAnchor to={to}>{children}</ServerAnchor>
            ) : (
              <Link ref={ref} to={to} {...(props as any)} />
            )}
            {null}
          </>
        );
      },
    );
  }
  return React.forwardRef<HTMLAnchorElement, InputLinkProps<T>>(
    ({ to, prefetch = 'none', ...props }, forwardedRef) => {
      const isAbsolute = typeof to === 'string' && ABSOLUTE_URL_REGEX.test(to);
      const [shouldPrefetch, prefetchHandlers] = usePrefetchBehavior(
        prefetch,
        props,
      );

      const resolvedPath = useResolvedPath(to);
      return (
        <>
          <Link
            ref={forwardedRef}
            to={to}
            {...(props as any)}
            {...prefetchHandlers}
          />
          {shouldPrefetch && // @ts-ignore
          WEBPACK_CHUNK_LOAD &&
          !isAbsolute ? (
            <PrefetchPageLinks path={resolvedPath} />
          ) : null}
        </>
      );
    },
  );
};

const Link = createPrefetchLink<typeof RouterLink>(RouterLink);
Link.displayName = 'Link';

const NavLink = createPrefetchLink<typeof RouterNavLink>(RouterNavLink);
NavLink.displayName = 'NavLink';

export { Link, NavLink };
