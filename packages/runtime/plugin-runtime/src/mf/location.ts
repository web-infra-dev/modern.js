export function normalizeBasename(value: string) {
  if (!value.startsWith('/') || value.includes('//') || /[?#\\]/.test(value))
    throw new Error(
      'Remote basename must be an absolute pathname without query or hash.',
    );
  return value.replace(/\/+$/, '') || '/';
}

/** Strip only a complete pathname prefix. Search, hash and encoded segments survive. */
export function removeBasename(
  url: string,
  basename: string,
): string | undefined {
  const base = normalizeBasename(basename);
  if (base === '/') return url;
  if (!url.toLowerCase().startsWith(base.toLowerCase())) return;
  const suffix = url.slice(base.length);
  if (suffix && !['/', '?', '#'].includes(suffix[0])) return;
  return suffix.startsWith('/') ? suffix : `/${suffix}`;
}

export function addBasename(url: string, basename: string) {
  const base = normalizeBasename(basename);
  if (base === '/') return url;
  return `${base}${url === '/' ? '' : /^\/[?#]/.test(url) ? url.slice(1) : url}`;
}

/**
 * Preserve the raw URL pathname segments matching a resolved `pathnameBase`.
 *
 * React Router's `matchRoutes` decodes percent-encoded segments (`%23` -> `#`)
 * while `useRoutesImpl` re-encodes `%` to `%25` (turning `%2F` into `%252F`).
 * Slicing the corresponding segment prefix from the original pathname keeps
 * `basename` aligned with `location.pathname` so nested `stripBasename`, child
 * routers, and Service App prefetch claiming agree for all encoded params.
 */
export function sliceRawPathnameBase(
  rawRelPathname: string | undefined,
  matchedPathnameBase: string,
): string {
  if (!matchedPathnameBase || matchedPathnameBase === '/') return '/';
  const baseSegs = matchedPathnameBase
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/');
  if (!baseSegs.length || (baseSegs.length === 1 && baseSegs[0] === '')) {
    return '/';
  }
  if (typeof rawRelPathname === 'string' && rawRelPathname) {
    const rawSegs = rawRelPathname.replace(/^\/+/, '').split('/');
    const slicedSegs = rawSegs.slice(0, baseSegs.length);
    if (slicedSegs.length === baseSegs.length && slicedSegs.every(Boolean)) {
      const candidate = `/${slicedSegs.join('/')}`;
      if (!/[?#\\]/.test(candidate)) {
        return candidate;
      }
    }
  }
  return matchedPathnameBase
    .replace(/\?/g, '%3F')
    .replace(/#/g, '%23')
    .replace(/\\/g, '%5C');
}
