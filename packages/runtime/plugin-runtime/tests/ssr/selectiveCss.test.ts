import { describe, expect, it, rstest } from '@rstest/core';
import { createElement } from 'react';
import {
  getGlobalInternalRuntimeContext,
  setGlobalInternalRuntimeContext,
} from '../../src/core/context';
import {
  type RenderOptions,
  renderStreaming,
} from '../../src/core/server/server';

const CHUNK_CSS_PLACEHOLDER = '<!--<?- chunksMap.css ?>-->';
const HTML_PLACEHOLDER = '<!--<?- html ?>-->';

describe('Streaming SSR with built-in zero-FOUC selectiveCss', () => {
  it('excludes clientOnly CSS and keeps all SSR-rendered CSS (critical, visible, viewport) blocking without duplicates', async () => {
    const template = `<!doctype html><html><head><link href="/static/css/entry.css" rel="stylesheet" />${CHUNK_CSS_PLACEHOLDER}</head><body><div id="root">${HTML_PLACEHOLDER}</div></body></html>`;
    const runtimeContext = {
      ssrContext: {
        request: {
          params: {},
          query: {},
          pathname: '/chat',
          host: 'localhost',
          url: 'http://localhost/chat',
          headers: {},
        },
        reporter: { sessionId: 'css-test' },
        htmlModifiers: [],
      },
      routes: [{ id: 'root' }, { id: 'chat/page' }],
      routerContext: {
        matches: [{ route: { id: 'root' } }, { route: { id: 'chat/page' } }],
      },
      routeManifest: {
        routeAssets: {
          'chat/page': {
            referenceCssAssets: [
              '/static/css/chat-core.css',
              '/static/css/promo-nossr.css',
              '/static/css/route-only.css',
            ],
          },
        },
        resourceStages: {
          selectiveCss: {
            enabled: true,
            clientOnly: ['/static/css/promo-nossr.css'],
            routes: {
              'chat/page': {
                ssrVisible: [
                  '/static/css/sidebar-ssr.css',
                  '/static/css/chat-core.css',
                  '/static/css/entry.css',
                ],
                ssrViewport: ['/static/css/footer-below-fold.css'],
                clientOnly: ['/static/css/route-only.css'],
              },
            },
          },
        },
      },
    };

    const previous = getGlobalInternalRuntimeContext();
    const onError = rstest.fn();
    let html: string;
    try {
      setGlobalInternalRuntimeContext({
        hooks: { extendStreamSSR: { call: () => [] } },
      } as ReturnType<typeof getGlobalInternalRuntimeContext>);
      const stream = await renderStreaming(
        new Request('http://localhost/chat'),
        createElement('main', null, 'test content'),
        {
          runtimeContext,
          resource: { entryName: 'main', htmlTemplate: template },
          config: { ssr: { mode: 'stream' }, nonce: 'test-nonce' },
          onError,
          onTiming: rstest.fn(),
        } as unknown as RenderOptions,
      );
      html = await new Response(stream).text();
    } finally {
      setGlobalInternalRuntimeContext(previous);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(html).toContain('test content');
    html = html.split('</head>')[0];

    // Critical + SSR visible + SSR viewport CSS all stay blocking stylesheets (zero FOUC)
    expect(html).toContain(
      '<link href="/static/css/chat-core.css" rel="stylesheet" />',
    );
    expect(html).toContain(
      '<link href="/static/css/sidebar-ssr.css" rel="stylesheet" />',
    );
    expect(html).toContain(
      '<link href="/static/css/footer-below-fold.css" rel="stylesheet" />',
    );
    // An asset can occur in the template or route manifest and visible list without duplicates.
    expect(html.match(/chat-core[.]css/g)).toHaveLength(1);
    expect(html.match(/entry[.]css/g)).toHaveLength(1);
    // Both global and route-specific client-only CSS are excluded from SSR <head>.
    expect(html).not.toContain('/static/css/route-only.css');
    expect(html).not.toContain('/static/css/promo-nossr.css');
    // Built-in zero-FOUC policy never emits non-blocking onload hacks for viewport CSS.
    expect(html).not.toContain("this.rel='stylesheet'");
  });
});
