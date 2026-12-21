import { Stage } from '../../src/exports/progressive';
import React from 'react';
import ReactDOM from 'react-dom/server';
import { NoSSR } from '../../src/core/server/index';

describe('ssr', () => {
  it('nossr fallback', async () => {
    const html = ReactDOM.renderToStaticMarkup(
      <NoSSR fallback="csr fallback">Hello SSR</NoSSR>,
    );
    expect(html).toMatch('csr fallback');
  });
});

describe('component timing', () => {
  it('keeps delayed server content and excludes browser-only children', () => {
    const html = ReactDOM.renderToString(
      <Stage hydrateOn={false} renderOn="idle">
        <button type="button">Size guide</button>
        <NoSSR renderOn="viewport" fallback="Reviews">
          Client list
        </NoSSR>
      </Stage>,
    );
    expect(html).toContain('Size guide');
    expect(html).toContain('Reviews');
    expect(html).not.toContain('Client list');
  });
});
