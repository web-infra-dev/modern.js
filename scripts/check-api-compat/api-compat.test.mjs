import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from '@rstest/core';
import { extract, subpaths } from './extract.mjs';
import { diff } from './diff.mjs';
import { card, marker } from './card.mjs';

async function snapshot(declarations, otherFiles = {}, fromSource = false) {
  const root = await mkdtemp(join(tmpdir(), 'modern-compat-'));
  try {
    const files = {
      'pnpm-workspace.yaml': "packages: ['packages/*/*']",
      'packages/tools/sample/package.json': JSON.stringify({
        name: 'sample',
        exports: { '.': './api.d.ts' },
      }),
      'packages/tools/sample/api.d.ts': declarations,
      ...otherFiles,
    };
    for (const [path, content] of Object.entries(files)) {
      const file = join(root, path);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, content);
    }
    return await extract({ root, fromSource });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const before = `
 export default function run(): void
 export interface Options { gone: number, mode?: 'on' | 'off', writable: boolean }
 export type Level = 1 | 2
 export class Client { static connect(): void; id: number; protected secret: string }
 export declare namespace Tools { const old: number }
 export declare enum Code { Old, Keep }
 export declare function call(x?: string): void
 export declare function many(): void
 export declare function many(x: number, y: number): void
 export { Service } from './service'
`;
const after = `
 export interface Options { mode: 'on', readonly writable: boolean }
 export type Level = 2
 export class Client { private hidden: string }
 export declare namespace Tools { const next: number }
 export declare enum Code { Keep }
 export declare function call(x: string): void
 export declare function many(x: number): void
 export declare function many(x: number,y?: number): void
 export type { Service } from './service'
`;
const service = {
  'packages/tools/sample/service.d.ts': 'export class Service {}',
};
it('resolves declarations and reports specific public symbols and members', async () => {
  const { breaking } = diff(
    await snapshot(before, service),
    await snapshot(after, service),
  );
  assert.deepEqual(
    breaking.map(f => [f.rule, f.symbol, f.member ?? ''].join('/')).sort(),
    [
      'export-removed/default/',
      'property-removed/Options/gone',
      'property-became-required/Options/mode',
      'union-narrowed/Options/mode',
      'property-became-readonly/Options/writable',
      'union-narrowed/Level/',
      'member-removed/Client/static connect',
      'member-removed/Client/id',
      'member-removed/Tools/old',
      'member-removed/Code/Old',
      'required-params-increased/call/',
      'required-params-increased/many/',
      'export-degraded-to-type/Service/',
    ].sort(),
  );
});
it('honors publishConfig, nested conditions, declaration targets and internal paths', () => {
  assert.deepEqual(
    subpaths({
      exports: { './wrong': './a.d.ts' },
      publishConfig: {
        types: './main.d.ts',
        exports: {
          '.': './cli.js',
          './internal': './a.d.ts',
          './router/internal': {
            types: './default.d.ts',
            'react-server': { types: './rsc.d.ts' },
            node: { types: './node.d.ts' },
          },
          './package.json': './package.json',
        },
      },
    }),
    {
      '.': { '': './main.d.ts' },
      './internal': { '': './a.d.ts' },
      './router/internal': {
        '': './default.d.ts',
        'react-server': './rsc.d.ts',
        node: './node.d.ts',
      },
    },
  );
});
it('distinguishes removed subpaths, type targets and unresolved source files', async () => {
  const a = await snapshot(before, service);
  const paths = a.packages.sample;
  paths['./internal'] = paths['.'];
  const b = structuredClone(a);
  delete b.packages.sample['./internal'];
  b.packages.sample['.'] = {};
  assert.deepEqual(
    diff(a, b).breaking.map(f => f.rule),
    ['types-entry-removed', 'subpath-removed'],
  );
  const c = structuredClone(a);
  c.packages.sample['.'][''].available = false;
  delete c.packages.sample['.'][''].symbols;
  assert.equal(diff(a, c).breaking[0].rule, 'types-entry-removed');
  c.mode = 'source';
  assert.deepEqual(diff(a, c).breaking, []);
});
it('accepts compatible additions, widening, reordering and private changes', async () => {
  const a = await snapshot(`export {}
  type Hidden=1
  export type Mode='a'|'b'
  export interface Config { x: number }
  export class C { private secret: string }
  export function call(x: string): void`);
  const b = await snapshot(`export function call(x: string, y?: boolean): void
  export class C { protected other: number }
  export interface Config { y?: number, x?: number }
  export type Mode='b'|'c'|'a'
  export {}
  type Hidden=3
  export const added: boolean`);
  b.packages.sample['./new'] = {};
  assert.deepEqual(diff(a, b).breaking, []);
});
it('avoids speculation about unresolved stars, heritage and mapped types', async () => {
  const a = await snapshot(
    'export interface A {x: string}\nexport type T={x:number}\nexport const gone: number',
  );
  const b = await snapshot(
    "export * from './missing'\nexport interface A extends Missing {}\nexport type T<K extends string>={[P in K]:string}",
  );
  assert.deepEqual(diff(a, b).breaking, []);
});
it('marks changes to third-party re-exports only with a changed lockfile', async () => {
  const a = await snapshot(
    "export {External} from 'dep'\nexport const local: number",
    {
      'node_modules/dep/package.json': '{"name":"dep","types":"index.d.ts"}',
      'node_modules/dep/index.d.ts': 'export class External {}',
    },
  );
  const b = await snapshot('export {}');
  assert.deepEqual(
    diff(a, b, { lockChanged: true }).breaking.map(f => [
      f.origin,
      f.maybeDependencyInduced,
    ]),
    [
      ['external', true],
      ['local', false],
    ],
  );
  assert.ok(diff(a, b).breaking.every(f => !f.maybeDependencyInduced));
});
it('renders a silent clean result and a capped, bot-identifiable card', () => {
  assert.equal(card({ breaking: [] }), '');
  const breaking = Array.from({ length: 10 }, (_, i) => ({
    pkg: 'sample',
    subpath: '.',
    symbol: 'item' + i,
    message: '移除了公开导出',
  }));
  const output = card({ breaking });
  assert.ok(output.startsWith(marker + '\n'));
  assert.equal(output.match(/^- /gm).length, 8);
  assert.ok(output.includes('其余 2 项请查看 Type Check 的 Job Summary'));
  assert.doesNotMatch(output, /<details>|;/);
});
it('handles equivalent call signatures and detects only a proven increase', async () => {
  const a = await snapshot(
    'export function f(...args:[x:string,y?:number]):void\nexport function g(x:string):void',
  );
  const b = await snapshot(
    'export function f(x:string,y?:number):void\nexport function g(x:string,y:void):void',
  );
  assert.deepEqual(diff(a, b).breaking, []);
});
it('respects runtime visibility through type-only star re-exports', async () => {
  const a = await snapshot("export * from './service'", service);
  const b = await snapshot("export type * from './service'", service);
  assert.deepEqual(
    diff(a, b).breaking.map(f => f.rule),
    ['export-degraded-to-type'],
  );
});

it('maps custom build entries to TSX and tags workspace re-exports', async () => {
  const manifest = {
    name: 'sample',
    exports: {
      './react': { types: './dist/types/ui/react.d.ts' },
      './internal': './api.d.ts',
    },
  };
  const declarations = "export { Tools } from 'other'";
  const files = {
    'packages/tools/sample/package.json': JSON.stringify(manifest),
    'packages/tools/sample/dist/types/ui/react.d.ts': declarations,
    'packages/tools/sample/src/ui/react.tsx': declarations,
    'packages/tools/other/package.json': JSON.stringify({
      name: 'other',
      exports: './index.d.ts',
    }),
    'packages/tools/other/index.d.ts':
      'export declare class Tools { run(): void }',
  };
  const dist = await snapshot(declarations, files);
  const source = await snapshot(declarations, files, true);
  assert.deepEqual(dist.packages, source.packages);
  const entry = source.packages.sample['./react'][''];
  assert.equal(entry.available, true);
  assert.equal(entry.symbols.Tools.origin, 'workspace');
  assert.equal(entry.symbols.Tools.instance.run.kind, 'method');
});

it('matches emitted readonly literals and default parameters preceding required ones', async () => {
  const files = {
    'packages/tools/sample/package.json':
      '{"name":"sample","exports":{".":{"types":"./dist/types/index.d.ts"}}}',
    'packages/tools/sample/src/index.ts':
      "export const sizes = { tiny: 1 } as const\nexport default (name = 'x', port: number) => name + port",
    'packages/tools/sample/dist/types/index.d.ts':
      'export declare const sizes: {readonly tiny: 1}\ndeclare const f: (name: string | undefined, port:number) => string\nexport default f',
  };
  const dist = await snapshot('', files),
    source = await snapshot('', files, true);
  assert.deepEqual(source.packages, dist.packages);
});
