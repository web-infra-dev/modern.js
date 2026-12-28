export {
  normalizeBasename,
  joinBasename as addBasename,
  stripBasename as removeBasename,
} from '@module-federation/react';

/**
 * Slice a raw URL pathname prefix preserving percent-encoding to match the
 * segment count of a decoded `pathnameBase` (e.g. React Router `match.pathnameBase`).
 */
export function sliceRawPathnameBase(
  rawRelPathname: string | undefined,
  matchedPathnameBase: string,
): string {
  if (!matchedPathnameBase || matchedPathnameBase === '/') return '/';
  const baseSegments = matchedPathnameBase
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/');
  if (
    !baseSegments.length ||
    (baseSegments.length === 1 && baseSegments[0] === '')
  ) {
    return '/';
  }
  const rawSegments = (rawRelPathname || '/').replace(/^\/+/, '').split('/');
  const sliced = rawSegments.slice(0, baseSegments.length);
  if (sliced.length === baseSegments.length && sliced.every(Boolean)) {
    const candidate = `/${sliced.join('/')}`;
    if (!/[?#\\]/.test(candidate)) {
      return candidate;
    }
  }
  return matchedPathnameBase
    .replace(/\?/g, '%3F')
    .replace(/#/g, '%23')
    .replace(/\\/g, '%5C');
}
