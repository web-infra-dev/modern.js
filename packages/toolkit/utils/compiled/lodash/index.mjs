/**
 * We just prebundled the `@types/lodash`
 * The `lodash` is not prebundled because lots of packages will depend on it.
 *
 * Bundlers resolve this file. Node.js resolves `index.node.mjs`, which the
 * build of `@modern-js/utils` bundles from this file.
 */
export * from 'lodash-es';
