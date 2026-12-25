'use client';

import {
  Link as RouterLink,
  NavLink as RouterNavLink,
  useHref,
} from '@modern-js/runtime-utils/router';
import { forwardRef, type ReactElement } from 'react';
import type { LinkProps, NavLinkProps } from './PrefetchLink';

export type { LinkProps, NavLinkProps } from './PrefetchLink';

// Keep the browser's empty prefetch slot so descendant useId paths match.
function withPrefetchSlot(link: ReactElement) {
  return (
    <>
      {link}
      {null}
    </>
  );
}

function ServerAnchor({ to, children }: LinkProps) {
  const href = useHref(to);
  return (
    <a href={href} data-discover="true">
      {children}
    </a>
  );
}

export const Link = forwardRef<HTMLAnchorElement, LinkProps>(
  ({ to, prefetch: _prefetch, ...props }, ref) => {
    // React Router treats any pair of leading slashes or backslashes as
    // protocol-relative. Only specialize plain root-relative links.
    if (
      typeof to === 'string' &&
      to.startsWith('/') &&
      to[1] !== '/' &&
      to[1] !== '\\' &&
      Object.keys(props).every(key => key === 'children')
    ) {
      return withPrefetchSlot(
        <ServerAnchor to={to}>{props.children}</ServerAnchor>,
      );
    }
    return withPrefetchSlot(<RouterLink ref={ref} to={to} {...props} />);
  },
);
Link.displayName = 'Link';

export const NavLink = forwardRef<HTMLAnchorElement, NavLinkProps>(
  ({ prefetch: _prefetch, ...props }, ref) =>
    withPrefetchSlot(<RouterNavLink ref={ref} {...props} />),
);
NavLink.displayName = 'NavLink';
