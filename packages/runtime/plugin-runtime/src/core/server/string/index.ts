import type { StaticHandlerContext } from '@modern-js/runtime-utils/router';
import { time } from '@modern-js/runtime-utils/time';
import { SSR_HYDRATION_ID_PREFIX } from '@modern-js/utils/universal/constants';
import type React from 'react';
import ReactDomServer from 'react-dom/server';
import ReactHelmet from 'react-helmet';
import { RenderLevel } from '../../constants';
import { getGlobalInternalRuntimeContext } from '../../context';
import { wrapRuntimeContextProvider } from '../../react/wrapper';
import {
  CHUNK_CSS_PLACEHOLDER,
  CHUNK_JS_PLACEHOLDER,
  HTML_PLACEHOLDER,
  SSR_DATA_PLACEHOLDER,
} from '../constants';
import { createReplaceHelemt, hasTitleTagBefore } from '../helmet';
import { type BuildHtmlCb, type RenderString, buildHtml } from '../shared';
import { renderMatchedRouteStages } from '../../resources/server';
import { SSRErrors, SSRTimings, type Tracer } from '../tracer';
import { getSSRConfigByEntry, safeReplace } from '../utils';
import { LoadableCollector } from './loadable';
import { SSRDataCollector } from './ssrData';
import type { ChunkSet, Collector } from './types';

export const renderString: RenderString = async (
  request,
  serverRoot,
  options,
) => {
  const { resource, runtimeContext, config, onError, onTiming } = options;

  const tracer: Tracer = { onError, onTiming };

  const routerContext = runtimeContext.routerContext as StaticHandlerContext;

  const { htmlTemplate, entryName, loadableStats, routeManifest } = resource;

  const ssrConfig = getSSRConfigByEntry(
    entryName,
    config.ssr,
    config.ssrByEntries,
  );

  const chunkSet: ChunkSet = {
    renderLevel: RenderLevel.CLIENT_RENDER,
    ssrScripts: '',
    jsChunk: '',
    cssChunk: '',
  };

  const collectors: Collector[] = [
    new LoadableCollector({
      stats: loadableStats,
      nonce: config.nonce,
      routeManifest,
      template: htmlTemplate,
      entryName,
      chunkSet,
      config,
    }),
    new SSRDataCollector({
      runtimeContext,
      request,
      ssrConfig,
      ssrContext: runtimeContext.ssrContext!,
      chunkSet,
      routerContext,
      nonce: config.nonce,
      useJsonScript: config.useJsonScript,
    }),
  ];

  const internalRuntimeContext = getGlobalInternalRuntimeContext();
  const hooks = internalRuntimeContext.hooks;

  const extraCollectors = hooks.extendStringSSRCollectors.call({
    chunkSet,
  });

  for (const c of extraCollectors) {
    if (c) collectors.unshift(c);
  }

  const rootElement = wrapRuntimeContextProvider(
    serverRoot,
    Object.assign(runtimeContext, { ssr: true }),
  );

  const html = await generateHtml(
    rootElement,
    htmlTemplate,
    chunkSet,
    collectors,
    runtimeContext.ssrContext?.htmlModifiers || [],
    tracer,
    process.env.MODERN_RESOURCE_STAGES
      ? template => {
          // After the loadable chunks, so the files they load are not
          // preloaded again.
          const stages = renderMatchedRouteStages(
            'string',
            template,
            { css: chunkSet.cssChunk, js: chunkSet.jsChunk },
            {
              entryName,
              runtimeContext,
              routeManifest,
              nonce: config.nonce,
              crossorigin: config.crossorigin,
            },
          );
          if (!stages) {
            return template;
          }
          chunkSet.cssChunk += stages.html;
          return stages.template;
        }
      : undefined,
  );

  return html;
};

async function generateHtml(
  App: React.ReactElement,
  htmlTemplate: string,
  chunkSet: ChunkSet,
  collectors: Collector[],
  htmlModifiers: BuildHtmlCb[],
  { onError, onTiming }: Tracer,
  /** Edits the template once the collectors filled `chunkSet`. */
  afterCollect?: (template: string) => string,
): Promise<string> {
  let html = '';
  let helmetData;

  const finalApp = collectors.reduce(
    (pre, creator) => creator.collect?.(pre) || pre,
    App,
  );
  try {
    const end = time();
    // react render to string
    html = ReactDomServer.renderToString(finalApp, {
      identifierPrefix: SSR_HYDRATION_ID_PREFIX,
    });
    chunkSet.renderLevel = RenderLevel.SERVER_RENDER;
    helmetData = ReactHelmet.renderStatic();

    const cost = end();
    onTiming(SSRTimings.RENDER_HTML, cost);
  } catch (e) {
    chunkSet.renderLevel = RenderLevel.CLIENT_RENDER;
    onError(e, SSRErrors.RENDER_HTML);
  }

  // collectors do effect
  await Promise.all(collectors.map(component => component.effect()));
  if (process.env.MODERN_RESOURCE_STAGES && afterCollect) {
    htmlTemplate = afterCollect(htmlTemplate);
  }

  const { ssrScripts, cssChunk, jsChunk } = chunkSet;

  // Keep Helmet's first-title semantics. When the template supplies the
  // first title, postpone inserting the large app and hydration payloads.
  const appFirst =
    html.includes('<title') &&
    !hasTitleTagBefore(htmlTemplate, htmlTemplate.indexOf(HTML_PLACEHOLDER));

  let result = safeReplace(
    htmlTemplate,
    HTML_PLACEHOLDER,
    appFirst ? html : HTML_MARKER,
  );
  if (!appFirst) {
    result = safeReplace(result, SSR_DATA_PLACEHOLDER, SSR_DATA_MARKER);
  }
  result = safeReplace(result, CHUNK_JS_PLACEHOLDER, jsChunk);
  result = safeReplace(result, CHUNK_CSS_PLACEHOLDER, cssChunk);
  if (appFirst) {
    result = safeReplace(result, SSR_DATA_PLACEHOLDER, ssrScripts);
  }
  result = createReplaceHelemt(helmetData)(result);
  if (!appFirst) {
    result = safeReplace(result, SSR_DATA_MARKER, ssrScripts);
    result = safeReplace(result, HTML_MARKER, html);
  }
  return htmlModifiers.length ? buildHtml(result, htmlModifiers) : result;
}

// Unique per process, so neither the template edits nor the app can produce them.
const markerId = Math.random().toString(36).slice(2);
const HTML_MARKER = `<!--modern-html-${markerId}-->`;
const SSR_DATA_MARKER = `<!--modern-ssr-data-${markerId}-->`;
