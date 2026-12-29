import { describe, expect, it } from '@rstest/core';
import { CHUNK_CSS_PLACEHOLDER } from '../../src/core/server/constants';
import { buildShellBeforeTemplate } from '../../src/core/server/stream/beforeTemplate';

describe('buildShellBeforeTemplate selectiveCss', () => {
  it('excludes clientOnly CSS, preserves ssrVisible CSS, and emits non-blocking ssrViewport CSS', async () => {
    const template = `<!doctype html><html><head>${CHUNK_CSS_PLACEHOLDER}</head><body><div id="root">`;
    const runtimeContext: any = {
      routes: [{ id: 'root' }, { id: 'chat/page' }],
      routerContext: {
        matches: [{ route: { id: 'root' } }, { route: { id: 'chat/page' } }],
      },
      routeManifest: {
        routeAssets: {
          'chat/page': {
            referenceCssAssets: [
              '/static/css/chat-core.css',
              '/static/css/footer-below-fold.css',
              '/static/css/promo-nossr.css',
            ],
          },
        },
        resourceStages: {
          selectiveCss: {
            enabled: true,
            deferViewportCss: true,
            clientOnly: ['/static/css/promo-nossr.css'],
            routes: {
              'chat/page': {
                ssrVisible: ['/static/css/sidebar-ssr.css'],
                ssrViewport: ['/static/css/footer-below-fold.css'],
                clientOnly: ['/static/css/promo-nossr.css'],
              },
            },
          },
        },
      },
    };

    const html = await buildShellBeforeTemplate(template, {
      runtimeContext,
      entryName: 'main',
      config: {
        nonce: 'test-nonce',
      } as any,
    });

    // Critical + SSR visible CSS stay blocking stylesheets
    expect(html).toContain(
      '<link href="/static/css/chat-core.css" rel="stylesheet" />',
    );
    expect(html).toContain(
      '<link href="/static/css/sidebar-ssr.css" rel="stylesheet" />',
    );
    // Client-only CSS is excluded from SSR <head>
    expect(html).not.toContain('/static/css/promo-nossr.css');
    // Viewport SSR CSS is rendered non-blockingly with noscript fallback and nonce
    expect(html).toContain(
      '<link rel="preload" href="/static/css/footer-below-fold.css" as="style" nonce="test-nonce" onload="this.onload=null;this.rel=\'stylesheet\'" />',
    );
    expect(html).toContain(
      '<noscript><link href="/static/css/footer-below-fold.css" rel="stylesheet" /></noscript>',
    );
  });
});
