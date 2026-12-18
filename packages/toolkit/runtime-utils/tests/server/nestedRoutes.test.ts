import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ServerRoute } from '@modern-js/types';
import { Suspense, createElement, lazy } from 'react';
import { renderToPipeableStream } from 'react-dom/server';
import { lazyStreamRoute, renderNestedRoute } from '../../src/browser';
import { matchEntry } from '../../src/server';

const route = (urlPath: string, entryName = urlPath): ServerRoute => ({
  urlPath,
  entryName,
  entryPath: `html/${entryName}/index.html`,
});

it('sends the cold route heading in the shell without waiting for deferred content', async () => {
  let releaseDetails!: () => void;
  const details = new Promise<void>(resolve => {
    releaseDetails = resolve;
  });
  const Details = lazy(async () => {
    await details;
    return { default: () => createElement('p', null, 'Details') };
  });
  let codeReady = false;
  const load = async () => {
    await nextTurn();
    codeReady = true;
    return {
      default: () =>
        createElement(
          'main',
          null,
          createElement('h1', null, 'Article'),
          createElement(
            Suspense,
            { fallback: 'Loading details' },
            createElement(Details),
          ),
        ),
    };
  };
  const routeElement = (importRoute: typeof load) =>
    renderNestedRoute({
      type: 'nested',
      origin: 'file-system',
      // Generated JS assigns a React.lazy component to the CLI's route shape.
      component: lazyStreamRoute(importRoute) as unknown as () => ReturnType<
        typeof createElement
      >,
      lazyImport: importRoute,
    }).props.element;
  const leaf = routeElement(load);
  const layout = routeElement(async () => {
    await nextTurn();
    return { default: () => createElement('main', null, leaf) };
  });
  const output = new PassThrough();
  let shellHadCode = false;
  const stream = renderToPipeableStream(layout, {
    onShellReady() {
      shellHadCode = codeReady;
      stream.pipe(output);
      releaseDetails();
    },
    onShellError: error => output.destroy(error as Error),
  });
  try {
    const html = await text(output);
    expect(shellHadCode).toBe(true);
    expect(html).toContain('<h1>Article</h1>');
    expect(html).toContain('Loading details');
    expect(html).toContain('<p>Details</p>');
  } finally {
    releaseDetails();
    stream.abort();
    output.destroy();
  }
});

describe('matchEntry', () => {
  const createEntries = () => [
    route('/', 'main'),
    route('/shop'),
    route('/shop/cart'),
    route('/admin'),
  ];

  it('should match the entry with the longest urlPath', () => {
    const entries = createEntries();
    expect(matchEntry('/shop/cart/1', entries)?.urlPath).toBe('/shop/cart');
    expect(matchEntry('/shop/list', entries)?.urlPath).toBe('/shop');
    expect(matchEntry('/user', entries)?.urlPath).toBe('/');
    expect(matchEntry('/user', createEntries().slice(1))).toBeUndefined();
  });

  it('should match the first entry when urlPaths are the same', () => {
    const duplicated = [route('/a', 'first'), route('/a', 'second')];
    expect(matchEntry('/a/b', duplicated)?.entryName).toBe('first');
  });

  it('should not reorder the entries', () => {
    const entries = createEntries();
    const copy = [...entries];
    matchEntry('/shop/cart', entries);
    expect(entries).toEqual(copy);
  });
});
