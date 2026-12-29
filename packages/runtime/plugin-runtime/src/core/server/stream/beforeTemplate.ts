import ReactHelmet, { type HelmetData } from 'react-helmet';
import type { TInternalRuntimeContext } from '../../context';
import type { ResourceStagesManifest } from '../../resources/manifest';
import { renderMatchedRouteStages } from '../../resources/server';
import { CHUNK_CSS_PLACEHOLDER } from '../constants';
import { createReplaceHelemt } from '../helmet';
import type { HandleRequestConfig } from '../requestHandler';
import { type BuildHtmlCb, buildHtml } from '../shared';
import {
  checkIsNode,
  createStylesheetLinkChecker,
  readAssetWithCache,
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

const escapeAttr = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const renderNonBlockingStylesheet = (href: string, nonce?: string) => {
  const safeHref = escapeAttr(href);
  const nonceAttr = nonce ? ` nonce="${escapeAttr(nonce)}"` : '';
  return `<link rel="preload" href="${safeHref}" as="style"${nonceAttr} onload="this.onload=null;this.rel='stylesheet'" /><noscript><link href="${safeHref}" rel="stylesheet" /></noscript>`;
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
    template => injectCss(template, entryName, styledComponentsStyleTags),
  ];

  return buildHtml(beforeAppTemplate, callbacks);

  async function injectCss(
    template: string,
    entryName: string,
    styledComponentsStyleTags?: string,
  ) {
    let css = await getCssChunks();
    if (styledComponentsStyleTags) {
      css += styledComponentsStyleTags;
    }
    if (process.env.MODERN_RESOURCE_STAGES) {
      const stages = renderMatchedRouteStages(
        'stream',
        template,
        { css },
        {
          entryName,
          runtimeContext,
          routeManifest: runtimeContext.routeManifest,
          nonce: config.nonce,
          crossorigin: config.crossorigin,
        },
      );
      if (stages) {
        return safeReplace(
          stages.template,
          CHUNK_CSS_PLACEHOLDER,
          `${css}${stages.html}`,
        );
      }
    }
    return safeReplace(template, CHUNK_CSS_PLACEHOLDER, css);

    async function getCssChunks() {
      const { routeManifest, routerContext, routes } = runtimeContext;
      if (!routeManifest || !routerContext || !routes) {
        return '';
      }

      const { routeAssets } = routeManifest;
      const resourceStages = (
        routeManifest as { resourceStages?: ResourceStagesManifest }
      ).resourceStages;
      const selectiveCss = resourceStages?.selectiveCss;

      // The router context holds the matches that StaticRouterProvider renders,
      // matching the location again would flatten and rank all routes.
      const matchedRouteIds: string[] = [];
      const matchedRouteManifests = routerContext.matches
        ?.map((match, index) => {
          if (!index) {
            return;
          }

          const routeId = match.route.id;
          if (routeId) {
            matchedRouteIds.push(routeId);
            const routeManifest = routeAssets[routeId];
            return routeManifest;
          }
        })
        .filter(Boolean);
      const asyncEntry = routeAssets[`async-${entryName}`];
      if (asyncEntry) {
        matchedRouteManifests?.push(asyncEntry);
      }

      const hasStylesheetLink = createStylesheetLinkChecker(template);

      let cssChunks: string[] = matchedRouteManifests
        ? matchedRouteManifests?.reduce((chunks, routeManifest) => {
            const { referenceCssAssets = [] } = routeManifest as {
              referenceCssAssets?: string[];
            };
            const _cssChunks = referenceCssAssets.filter(
              (asset?: string) =>
                asset?.endsWith('.css') && !hasStylesheetLink(asset),
            );
            return [...chunks, ..._cssChunks];
          }, [] as string[])
        : [];

      const nonBlockingCss = new Set<string>();
      if (selectiveCss?.enabled) {
        const excludeClientOnly = new Set<string>(
          selectiveCss.clientOnly ?? [],
        );
        const ensureVisible: string[] = [];
        for (const routeId of matchedRouteIds) {
          const plan = selectiveCss.routes?.[routeId];
          if (!plan) continue;
          for (const href of plan.clientOnly ?? []) {
            excludeClientOnly.add(href);
          }
          for (const href of plan.ssrVisible ?? []) {
            ensureVisible.push(href);
          }
          if (selectiveCss.deferViewportCss) {
            for (const href of plan.ssrViewport ?? []) {
              nonBlockingCss.add(href);
            }
          }
        }
        const seen = new Set<string>();
        const filtered: string[] = [];
        for (const asset of [...cssChunks, ...ensureVisible]) {
          if (
            !asset ||
            !asset.endsWith('.css') ||
            seen.has(asset) ||
            hasStylesheetLink(asset) ||
            excludeClientOnly.has(asset)
          ) {
            continue;
          }
          seen.add(asset);
          filtered.push(asset);
        }
        cssChunks = filtered;
      }

      const { inlineStyles } = config;

      const styles = await Promise.all(
        cssChunks.map(async chunk => {
          if (nonBlockingCss.has(chunk)) {
            return renderNonBlockingStylesheet(chunk, config.nonce);
          }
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
