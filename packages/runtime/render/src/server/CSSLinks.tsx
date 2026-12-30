declare const RSPACK_RSC_MANIFEST: typeof __rspack_rsc_manifest__;

/** Resolve styles using the same client reference ID and asset URLs as Flight. */
export function getClientReferenceCssFiles(id: string): string[] {
  const manifest = RSPACK_RSC_MANIFEST?.clientManifest;
  const separator = id.lastIndexOf('#');
  const entry =
    manifest?.[id] ??
    (separator >= 0 ? manifest?.[id.slice(0, separator)] : undefined);
  return entry?.cssFiles ?? [];
}

/**
 * Renders the stylesheet link tags of an RSC page. React hoists the link tags
 * to the head.
 *
 * It is used on both paths that output these tags, so they stay identical:
 * - `renderSSRStream` renders it into the HTML when the entry has no routes;
 * - the router of `@modern-js/runtime` puts it into the RSC payload of the
 *   matched route, and React handles it on the client.
 *
 * The `@modern-js/render/css-links` entry exists so that `@modern-js/runtime`
 * can import this component. It is internal to the framework and is not an
 * API for applications.
 */
export function CSSLinks({ cssFiles }: { cssFiles: string[] }) {
  if (cssFiles.length === 0) {
    return null;
  }

  return (
    <>
      {cssFiles.map(css => (
        <link key={css} href={css} rel="stylesheet" />
      ))}
    </>
  );
}
