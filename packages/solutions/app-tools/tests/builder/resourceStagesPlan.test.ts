import { normalizeResourceStages } from '../../src/builder/shared/resourceStages/config';
import {
  type DeclarationInfo,
  type Snapshot,
  planResourceStages,
} from '../../src/builder/shared/resourceStages/plan';

const chunk = (id: string) => ({
  id,
  js: [`/static/js/async/${id}.js`],
  css: [],
  size: 1000,
});

const declaration = (
  file: string,
  line: number,
  chunks: string[],
  depth = 1,
): DeclarationInfo => ({
  stage: 'visible',
  file,
  line,
  request: `./${chunks[chunks.length - 1]}`,
  chunks,
  depth,
  declaringChunks: ['main'],
});

const snapshotOf = (declarations: DeclarationInfo[]): Snapshot => ({
  chunks: new Map(
    ['shared', 'a', 'b', 'c', 'deep'].map(id => [id, chunk(id)] as const),
  ),
  entries: new Map([
    [
      'main',
      {
        initial: new Set(['main']),
        reachable: new Set(['main', 'shared', 'a', 'b', 'c', 'deep']),
        serverRendered: false,
      },
    ],
  ]),
  routes: new Map(),
  declarations,
});

const visibleList = (declarations: DeclarationInfo[]) =>
  planResourceStages(snapshotOf(declarations), normalizeResourceStages(), {
    routeRule: false,
  }).targets.find(target => target.kind === 'entry')?.lists.visible;

describe('resource stages plan', () => {
  const declarations = [
    declaration('src/b.ts', 3, ['shared', 'b']),
    declaration('src/a.ts', 20, ['c']),
    declaration('src/a.ts', 5, ['shared', 'a']),
    declaration('src/0.ts', 1, ['deep'], 2),
  ];

  test('lists the chunks of a stage by async level, file and line', () => {
    expect(visibleList(declarations)).toEqual([
      'shared',
      'a',
      'c',
      'b',
      'deep',
    ]);
  });

  test('keeps the list when the bundler iterates modules in another order', () => {
    const expected = visibleList(declarations);
    expect(visibleList([...declarations].reverse())).toEqual(expected);
    expect(
      visibleList([
        declarations[2],
        declarations[3],
        declarations[0],
        declarations[1],
      ]),
    ).toEqual(expected);
  });
});
