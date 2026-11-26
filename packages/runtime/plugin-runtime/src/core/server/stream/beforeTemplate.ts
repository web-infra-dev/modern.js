// Todo: This import will introduce router code, like remix, even if router config is false
import { matchRoutes } from '@modern-js/runtime-utils/router';
import ReactHelmet, { type HelmetData } from 'react-helmet';
import type { TInternalRuntimeContext } from '../../context';
import { renderRouteStages } from '../../resources/html';
import type { ResourceStagesManifest } from '../../resources/manifest';
import { CHUNK_CSS_PLACEHOLDER } from '../constants';
import { createReplaceHelemt } from '../helmet';
import type { HandleRequestConfig } from '../requestHandler';
import { type BuildHtmlCb, buildHtml } from '../shared';
import {
  checkIsNode,
  getLoadedScriptUrls,
  getLoadedStyleUrls,
  getMatchedRouteIds,
  getStylesheetUrls,
  hasStylesheetLink,
  readAssetWithCache,
  removeStylePreloads,
  safeReplace,
} from '../utils';

const readAsset = async (chunk: string) => {
  // working node env
  const path = await import('path');

  // only working in 'production' env
  // we need ensure the assetsDir is same as ssr bundles.
  const filepath = path.join(__dirname, chunk);

  return readAssetWithCache(filepath);
};

const checkIsInline = (
  chunk: string,
  enableInline: boolean | RegExp | undefined,
) => {
  // only production apply the inline config
  if (process.env.NODE_ENV === 'production') {
    if (enableInline instanceof RegExp) {
      return enableInline.test(chunk);
    } else {
      return Boolean(enableInline);
    }
  } else {
    return false;
  }
};

export interface BuildShellBeforeTemplateOptions {
  runtimeContext: TInternalRuntimeContext;
  entryName: string;
  config: HandleRequestConfig;
  styledComponentsStyleTags?: string;
}

export async function buildShellBeforeTemplate(
  beforeAppTemplate: string,
  options: BuildShellBeforeTemplateOptions,
) {
  const { config, runtimeContext, styledComponentsStyleTags, entryName } =
    options;

  const helmetData: HelmetData = ReactHelmet.renderStatic();

  const callbacks: BuildHtmlCb[] = [
    createReplaceHelemt(helmetData),
    template =>
      injectRouteAssets(template, entryName, styledComponentsStyleTags),
  ];

  return buildHtml(beforeAppTemplate, callbacks);

  async function injectRouteAssets(
    template: string,
    entryName: string,
    styledComponentsStyleTags?: string,
  ) {
    let css = await getCssChunks();
    if (styledComponentsStyleTags) {
      css += styledComponentsStyleTags;
    }
    const stagesManifest = runtimeContext.routeManifest?.resourceStages as
      ResourceStagesManifest | undefined;
    // The route CSS above may include files the template already preloads as
    // `critical` entry files.
    const appliedStyleUrls = stagesManifest
      ? getStylesheetUrls(css)
      : new Set<string>();
    const html = removeStylePreloads(template, appliedStyleUrls);
    return safeReplace(
      html,
      CHUNK_CSS_PLACEHOLDER,
      `${css}${getResourceStages(html)}`,
    );

    /**
     * Preloads and stage lists of the matched routes. Nothing is output, and
     * no route JS is preloaded, unless the build wrote `resourceStages` into
     * the route manifest (`performance.resourceStages`).
     */
    function getResourceStages(template: string) {
      if (!stagesManifest) {
        return '';
      }
      const routeAssets = runtimeContext.routeManifest?.routeAssets ?? {};
      return renderRouteStages(
        stagesManifest,
        getMatchedRouteIds(runtimeContext),
        {
          entryName,
          mode: 'stream',
          template,
          // The entry assets (merged with `async-${entryName}` when async
          // entry is enabled) are already loaded by the entry `<script>` tags,
          // and the route CSS above is already applied as stylesheets.
          loadedUrls: new Set<string>([
            ...(routeAssets[entryName]?.assets ?? []),
            ...(routeAssets[`async-${entryName}`]?.assets ?? []),
            ...getLoadedScriptUrls(template),
            ...getLoadedStyleUrls(template),
            ...getLoadedStyleUrls(css),
          ]),
          appliedStyleUrls,
          nonce: config.nonce,
          crossorigin: config.crossorigin,
        },
      );
    }

    async function getCssChunks() {
      const { routeManifest, routerContext, routes } = runtimeContext;
      if (!routeManifest || !routerContext || !routes) {
        return '';
      }

      const { routeAssets } = routeManifest;

      const matches = matchRoutes(
        routes,
        routerContext.location,
        routerContext.basename,
      );
      const matchedRouteManifests = matches
        ?.map((match, index) => {
          if (!index) {
            return;
          }

          const routeId = match.route.id;
          if (routeId) {
            const routeManifest = routeAssets[routeId];
            return routeManifest;
          }
        })
        .filter(Boolean);
      const asyncEntry = routeAssets[`async-${entryName}`];
      if (asyncEntry) {
        matchedRouteManifests?.push(asyncEntry);
      }

      const cssChunks: string[] = matchedRouteManifests
        ? matchedRouteManifests?.reduce((chunks, routeManifest) => {
            const { referenceCssAssets = [] } = routeManifest as {
              referenceCssAssets?: string[];
            };
            const _cssChunks = referenceCssAssets.filter(
              (asset?: string) =>
                asset?.endsWith('.css') && !hasStylesheetLink(template, asset),
            );
            return [...chunks, ..._cssChunks];
          }, [] as string[])
        : [];

      const { inlineStyles } = config;

      const styles = await Promise.all(
        cssChunks.map(async chunk => {
          const link = `<link href="${chunk}" rel="stylesheet" />`;
          if (checkIsNode() && checkIsInline(chunk, inlineStyles)) {
            return readAsset(chunk)
              .then(content => `<style>${content}</style>`)
              .catch(_ => {
                // if read file occur error, we should return link to import css assets.
                return link;
              });
          } else {
            return link;
          }
        }),
      );

      return `${styles.join('')}`;
    }
  }
}
