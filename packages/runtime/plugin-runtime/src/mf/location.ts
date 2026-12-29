export {
  normalizeBasename,
  joinBasename as addBasename,
  stripBasename as removeBasename,
} from '@module-federation/react';

function safeDecodeURIComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Slice a raw URL pathname prefix preserving percent-encoding to match a
 * resolved `pathnameBase` (e.g. React Router `match.pathnameBase`) without
 * swallowing trailing segments when a raw segment contains `%2F`.
 */
export function sliceRawPathnameBase(
  rawRelPathname: string | undefined,
  matchedPathnameBase: string,
): string {
  if (!matchedPathnameBase || matchedPathnameBase === '/') return '/';
  const rawTarget = matchedPathnameBase.startsWith('/')
    ? matchedPathnameBase
    : `/${matchedPathnameBase}`;
  if (rawTarget === '/') return '/';

  if (typeof rawRelPathname === 'string' && rawRelPathname) {
    const rawPathOnly = rawRelPathname.split(/[?#]/, 1)[0] || '/';
    const strippedRaw = rawPathOnly.replace(/^\/+|\/+$/g, '');
    if (strippedRaw) {
      const rawSegs = strippedRaw.split('/');
      const targets = [rawTarget];
      if (rawTarget.length > 1 && rawTarget.endsWith('/')) {
        const trimmedTarget = rawTarget.replace(/\/+$/, '');
        if (trimmedTarget && trimmedTarget !== rawTarget) {
          targets.push(trimmedTarget);
        }
      }

      const findMatch = (target: string): string | undefined => {
        const targetLower = target.toLowerCase();
        const targetDecodedBySeg = `/${target
          .replace(/^\/+/, '')
          .split('/')
          .map(safeDecodeURIComponent)
          .join('/')}`;
        const targetDecodedLower = targetDecodedBySeg.toLowerCase();

        for (let k = 1; k <= rawSegs.length; k += 1) {
          const prefixSegs = rawSegs.slice(0, k);
          const rawPrefix = `/${prefixSegs.join('/')}`;
          if (/[?#\\]/.test(rawPrefix)) continue;
          const decodedPrefix = `/${prefixSegs.map(safeDecodeURIComponent).join('/')}`;
          if (
            rawPrefix === target ||
            decodedPrefix === target ||
            rawPrefix === targetDecodedBySeg
          ) {
            return rawPrefix;
          }
        }
        for (let k = 1; k <= rawSegs.length; k += 1) {
          const prefixSegs = rawSegs.slice(0, k);
          const rawPrefix = `/${prefixSegs.join('/')}`;
          if (/[?#\\]/.test(rawPrefix)) continue;
          const decodedPrefix = `/${prefixSegs.map(safeDecodeURIComponent).join('/')}`;
          if (
            rawPrefix.toLowerCase() === targetLower ||
            decodedPrefix.toLowerCase() === targetLower ||
            rawPrefix.toLowerCase() === targetDecodedLower ||
            decodedPrefix === targetDecodedBySeg ||
            decodedPrefix.toLowerCase() === targetDecodedLower
          ) {
            return rawPrefix;
          }
        }
        return undefined;
      };

      for (const target of targets) {
        const matched = findMatch(target);
        if (matched !== undefined) return matched;
      }
    }
  }
  const fallback = rawTarget.replace(/\/+$/, '') || '/';
  return fallback
    .replace(/\?/g, '%3F')
    .replace(/#/g, '%23')
    .replace(/\\/g, '%5C');
}
