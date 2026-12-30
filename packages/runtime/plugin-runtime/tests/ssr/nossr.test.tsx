import { StageBoundary } from '../../src/exports/stage';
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
      <StageBoundary hydrateOn={false} renderOn="idle">
        <button type="button">Size guide</button>
        <NoSSR renderOn="viewport" fallback="Reviews">
          Client list
        </NoSSR>
      </StageBoundary>,
    );
    expect(html).toContain('Size guide');
    expect(html).toContain('Reviews');
    expect(html).not.toContain('Client list');
  });

  it('preserves a table row and keeps viewport markers legal in a table body', () => {
    const html = ReactDOM.renderToString(
      <table>
        <tbody>
          <StageBoundary as="tr" hydrateOn="interaction">
            <td>Size</td>
          </StageBoundary>
          <NoSSR renderOn="viewport">
            <tr>
              <td>Review</td>
            </tr>
          </NoSSR>
          <NoSSR
            fallback={
              <tr>
                <td>Loading</td>
              </tr>
            }
          >
            Client list
          </NoSSR>
        </tbody>
      </table>,
    );
    expect(html).toContain('<tbody><tr');
    expect(html).toContain('<td>Size</td>');
    expect(html).toContain('<tr><td>Loading</td></tr>');
    expect(html).not.toMatch(/<(?:div|span)\b|Review|Client list/);
  });
});
