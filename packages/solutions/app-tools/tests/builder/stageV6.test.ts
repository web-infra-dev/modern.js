import { describe, expect, it } from '@rstest/core';
import {
  analyzeRouteScopedLeaks,
  classifySelectiveCss,
} from '../../src/builder/shared/bundlerPlugins/ResourceStagesPlugin';
import {
  normalizeBoundaryCheck,
  normalizeResourceStages,
} from '../../src/builder/shared/resourceStages/config';
import { parseStageDeclarations } from '../../src/builder/shared/resourceStages/parse';
import {
  type ChunkInfo,
  type Snapshot,
  planResourceStages,
} from '../../src/builder/shared/resourceStages/plan';
import {
  inspectNeverComponentSource,
  transformStageComponents,
} from '../../src/builder/shared/resourceStages/stageMacro';

describe('RFC V6 SWC stage macro (4 dual-target codegen templates)', () => {
  const appDir = '/app';
  const file = '/app/src/routes/chat/page.tsx';

  it('transforms standard dynamic stage.component for server (sync isomorphic) and client (chunkName + prefetch)', () => {
    const src = `
import { stage } from '@modern-js/runtime/stage';
const Sidebar = stage.component(() => import('./Sidebar'), {
  hydrateOn: 'interaction',
  prefetch: 'idle',
  name: 'sidebar',
});
const Suggestions = stage.component(
  () => import('./Suggestions').then(m => ({ default: m.Suggestions })),
  { hydrateOn: 'viewport' },
);
`;

    const serverOut = transformStageComponents(src, file, {
      target: 'server',
      appDirectory: appDir,
    });
    expect(serverOut.changed).toBe(true);
    expect(serverOut.code).toContain(
      `import { __stageServerComponent } from "@modern-js/runtime/stage";`,
    );
    expect(serverOut.code).toContain(
      `import * as __modernStageMod_0 from "./Sidebar";`,
    );
    expect(serverOut.code).toContain(
      `import * as __modernStageMod_1 from "./Suggestions";`,
    );
    expect(serverOut.code).toContain(
      `__stageServerComponent((__modernStageMod_0.default ?? __modernStageMod_0)`,
    );
    expect(serverOut.code).toContain(
      `__stageServerComponent(__modernStageMod_1["Suggestions"]`,
    );

    const clientOut = transformStageComponents(src, file, {
      target: 'client',
      appDirectory: appDir,
    });
    expect(clientOut.changed).toBe(true);
    expect(clientOut.code).toMatch(
      /stage\.import\["idle"\]\(\(\) => import\(\/\* webpackChunkName: "stage_ssr_[0-9a-f]{8}" \*\/ '\.\/Sidebar'\)\)/,
    );
    expect(clientOut.code).toMatch(
      /\/\* webpackChunkName: "stage_vp_[0-9a-f]{8}" \*\/ '\.\/Suggestions'/,
    );
  });

  it('erases server import completely for ssr: false components and tags client chunk stage_csr_*', () => {
    const src = `
import { stage } from '@edenx/runtime/stage';
const ActivityModal = stage.component(() => import('./ActivityModal'), {
  ssr: false,
  renderOn: 'idle',
});
`;
    const serverOut = transformStageComponents(src, file, {
      target: 'server',
      appDirectory: appDir,
    });
    expect(serverOut.changed).toBe(true);
    expect(serverOut.code).toContain(
      `import { __stageNoSSRServerComponent } from "@edenx/runtime/stage";`,
    );
    expect(serverOut.code).not.toContain('./ActivityModal');
    expect(serverOut.code).toContain('__stageNoSSRServerComponent(');

    const clientOut = transformStageComponents(src, file, {
      target: 'client',
      appDirectory: appDir,
    });
    expect(clientOut.changed).toBe(true);
    expect(clientOut.code).toMatch(
      /\/\* webpackChunkName: "stage_csr_[0-9a-f]{8}" \*\/ '\.\/ActivityModal'/,
    );
  });

  it('handles hydrateOn: "never" dual tiers (default safe fallback chunk vs explicit clientCode: "omit")', () => {
    const src = `
import { stage } from '@piajs/kit/stage';
const SafeFooter = stage.component(() => import('./SafeFooter'), {
  hydrateOn: 'never',
});
const OmitFooter = stage.component(() => import('./OmitFooter'), {
  hydrateOn: 'never',
  clientCode: 'omit',
});
`;
    const clientOut = transformStageComponents(src, file, {
      target: 'client',
      appDirectory: appDir,
    });
    expect(clientOut.changed).toBe(true);
    // Default safe tier keeps fallback async chunk `stage_never_*`
    expect(clientOut.code).toMatch(
      /\/\* webpackChunkName: "stage_never_[0-9a-f]{8}" \*\/ '\.\/SafeFooter'/,
    );
    // Explicit omit tier erases client component import completely
    expect(clientOut.code).not.toContain('./OmitFooter');
    expect(clientOut.code).toContain(
      `import { __stageOmitClientComponent } from "@piajs/kit/stage";`,
    );
    expect(clientOut.code).toContain('__stageOmitClientComponent(');
  });

  it('reports compile-time boundaryCheck violations and respects allowlist', () => {
    const badDecl = `
import { stage } from '@modern-js/runtime/stage';
const BadModal = stage.component(() => import('./Modal'), {
  ssr: false,
  hydrateOn: 'idle',
});
`;
    const resWarn = transformStageComponents(badDecl, file, {
      target: 'client',
      appDirectory: appDir,
      boundaryCheck: normalizeBoundaryCheck('warn'),
    });
    expect(resWarn.diagnostics.length).toBe(1);
    expect(resWarn.diagnostics[0].level).toBe('warn');
    expect(resWarn.diagnostics[0].message).toContain('ssr: false');

    const resAllowed = transformStageComponents(badDecl, file, {
      target: 'client',
      appDirectory: appDir,
      boundaryCheck: normalizeBoundaryCheck({
        mode: 'error',
        allowlist: ['routes/chat/page.tsx'],
      }),
    });
    expect(resAllowed.diagnostics.length).toBe(0);

    const badNeverFile = `
import { useState } from 'react';
export default function Footer() {
  const [open, setOpen] = useState(false);
  return <button onClick={() => setOpen(!open)}>toggle</button>;
}
`;
    const diags = inspectNeverComponentSource(
      badNeverFile,
      'src/Footer.tsx',
      'error',
    );
    expect(diags.length).toBe(2);
    expect(diags.some(d => d.message.includes('useState'))).toBe(true);
    expect(diags.some(d => d.message.includes('onClick'))).toBe(true);

    const cleanNeverFile = `
export default function Disclaimer({ text }: { text: string }) {
  return <footer><p>{text}</p></footer>;
}
`;
    expect(
      inspectNeverComponentSource(cleanNeverFile, 'src/Disclaimer.tsx'),
    ).toHaveLength(0);
  });
});

describe('RFC V6 parse, route-scoped leakCheck, 3-tier selectiveCss, and plan fixes', () => {
  it('parses stage.import, stage.component with prefetch, and <Stage> wrapping a statically imported component', () => {
    const src = `
import { stage, Stage } from '@modern-js/runtime/stage';
import HeavyStatic from './HeavyStatic';

export const loadEditor = stage.import.critical(() => import('./EditorCore'));
const Sidebar = stage.component(() => import('./Sidebar'), {
  hydrateOn: 'interaction',
  prefetch: 'idle',
  name: 'sidebar',
});

export function Page() {
  return (
    <Stage hydrateOn="idle">
      <HeavyStatic />
    </Stage>
  );
}
`;
    const parsed = parseStageDeclarations(
      src,
      'src/page.tsx',
      new Set([
        'critical',
        'visible',
        'interactive',
        'idle',
        'viewport',
        'interaction',
      ]),
    );
    expect(parsed.warnings).toHaveLength(0);
    expect(parsed.declarations.map(d => `${d.stage}:${d.request}`)).toEqual([
      'critical:./EditorCore',
      'idle:./Sidebar',
    ]);
    expect(parsed.stageComponents).toHaveLength(1);
    expect(parsed.stageComponents?.[0].name).toBe('sidebar');
    expect(parsed.components?.[0]).toMatchObject({
      boundary: 'Stage',
      component: 'HeavyStatic',
      staticChildRequest: './HeavyStatic',
    });
  });

  it('detects route-scoped leaks in BOTH entry.initial and current route.chunks without false-positiving other routes', () => {
    const scopeInitialChunks = new Map<string, Set<string | number>>([
      ['entry:main', new Set(['main'])],
      ['route:chat', new Set(['main', 'route-chat'])],
      ['route:admin', new Set(['main', 'route-admin'])],
    ]);
    const chunkModules = new Map<string | number, Set<string>>([
      ['main', new Set(['src/entry.tsx'])],
      // HistoryList leaked into route-chat's first-screen chunk (NOT main!)
      [
        'route-chat',
        new Set([
          'src/routes/chat/page.tsx',
          'src/routes/chat/Header.tsx',
          'src/components/HistoryList.tsx',
        ]),
      ],
      // SkillGallery is legitimately statically imported in route-admin only
      [
        'route-admin',
        new Set([
          'src/routes/admin/page.tsx',
          'src/components/SkillGallery.tsx',
        ]),
      ],
    ]);
    const staticIncoming = new Map<string, Set<string>>([
      [
        'src/components/HistoryList.tsx',
        new Set(['src/routes/chat/Header.tsx']),
      ],
      ['src/routes/chat/Header.tsx', new Set(['src/routes/chat/page.tsx'])],
      [
        'src/components/SkillGallery.tsx',
        new Set(['src/routes/admin/page.tsx']),
      ],
    ]);

    const res = analyzeRouteScopedLeaks({
      scopeInitialChunks,
      chunkModules,
      staticIncoming,
      deferred: [
        {
          scope: 'route:chat',
          targetModule: 'src/components/HistoryList.tsx',
          declaredAt: 'src/routes/chat/page.tsx:12',
        },
        {
          scope: 'route:chat',
          targetModule: 'src/components/SkillGallery.tsx',
          declaredAt: 'src/routes/chat/page.tsx:18',
        },
      ],
    });

    // Caught leak in route:chat's own first-screen route chunk with shortest static chain!
    expect(res.leaks).toHaveLength(1);
    expect(res.leaks[0]).toMatchObject({
      scope: 'route:chat',
      module: 'src/components/HistoryList.tsx',
      leakedIntoChunk: 'route-chat',
      shortestStaticChain: [
        'src/routes/chat/page.tsx',
        'src/routes/chat/Header.tsx',
        'src/components/HistoryList.tsx',
      ],
    });

    // SkillGallery in route:admin is NOT flagged as a leak for route:chat; tracked separately
    expect(res.otherRouteStaticUsages).toHaveLength(1);
    expect(res.otherRouteStaticUsages[0].staticallyUsedIn).toEqual([
      'route:admin',
    ]);
  });

  it('classifies CSS into criticalCss, ssrAsyncCss (visible / viewport), and clientOnlyAsyncCss', () => {
    const chunks = new Map<string | number, ChunkInfo>([
      [
        'main',
        {
          id: 'main',
          name: 'main',
          js: ['/main.js'],
          css: ['/main.css'],
          size: 5000,
          fileSizes: { '/main.css': 1000 },
        },
      ],
      [
        'route-chat',
        {
          id: 'route-chat',
          name: 'chat',
          js: ['/chat.js'],
          css: ['/chat.css'],
          size: 3000,
          fileSizes: { '/chat.css': 800 },
        },
      ],
      [
        'c-ssr',
        {
          id: 'c-ssr',
          name: 'stage_ssr_11111111',
          js: ['/sidebar.js'],
          css: ['/sidebar.css'],
          size: 4000,
          fileSizes: { '/sidebar.css': 600 },
        },
      ],
      [
        'c-vp',
        {
          id: 'c-vp',
          name: 'stage_vp_22222222',
          js: ['/skills.js'],
          css: ['/skills.css'],
          size: 4000,
          fileSizes: { '/skills.css': 700 },
        },
      ],
      [
        'c-csr',
        {
          id: 'c-csr',
          name: 'stage_csr_33333333',
          js: ['/modal.js'],
          css: ['/modal.css'],
          size: 4000,
          fileSizes: { '/modal.css': 900 },
        },
      ],
    ]);
    const snapshot: Snapshot = {
      chunks,
      entries: new Map([
        [
          'main',
          {
            initial: new Set(['main']),
            reachable: new Set([
              'main',
              'route-chat',
              'c-ssr',
              'c-vp',
              'c-csr',
            ]),
            serverRendered: true,
            streaming: true,
          },
        ],
      ]),
      routes: new Map([
        [
          'chat',
          {
            entry: 'main',
            chunks: ['route-chat'],
            own: new Set(['route-chat']),
            reachable: new Set(['route-chat', 'c-ssr', 'c-vp', 'c-csr']),
          },
        ],
      ]),
      declarations: [],
    };

    const classified = classifySelectiveCss(snapshot);
    expect(classified.audit.criticalCss.files).toEqual([
      '/main.css',
      '/chat.css',
    ]);
    expect(classified.audit.criticalCss.gzipBytes).toBe(1800);
    expect(classified.audit.ssrAsyncCss.visible.files).toEqual([
      '/sidebar.css',
    ]);
    expect(classified.audit.ssrAsyncCss.viewport.files).toEqual([
      '/skills.css',
    ]);
    expect(classified.audit.clientOnlyAsyncCss.files).toEqual(['/modal.css']);
    expect(classified.routes.chat.clientOnly).toEqual(['/modal.css']);
    expect(classified.routes.chat.ssrViewport).toEqual(['/skills.css']);
  });

  it('warns instead of silently skipping initial-chunk stagedImport, keeps explicit critical on strict budgetMode, and protects deferred chunks from auto-preload', () => {
    const chunks = new Map<string | number, ChunkInfo>([
      [
        'main',
        { id: 'main', name: 'main', js: ['/main.js'], css: [], size: 10000 },
      ],
      [
        'editor',
        {
          id: 'editor',
          name: 'editor',
          js: ['/editor.js'],
          css: [],
          size: 50000,
          fileSizes: { '/editor.js': 50000 },
        },
      ],
      [
        'deferred',
        {
          id: 'deferred',
          name: 'stage_ssr_abc12345',
          js: ['/deferred.js'],
          css: [],
          size: 10000,
          fileSizes: { '/deferred.js': 10000 },
        },
      ],
    ]);
    const snapshot: Snapshot = {
      chunks,
      deferredComponentChunks: new Set(['deferred']),
      entries: new Map([
        [
          'main',
          {
            initial: new Set(['main']),
            reachable: new Set(['main', 'editor', 'deferred']),
            serverRendered: true,
            streaming: true,
          },
        ],
      ]),
      routes: new Map([
        [
          'chat',
          {
            entry: 'main',
            chunks: ['deferred'],
            own: new Set(),
            reachable: new Set(['deferred']),
          },
        ],
      ]),
      declarations: [
        // Already in initial chunk -> must warn (not silently skip!)
        {
          stage: 'idle',
          file: 'src/a.tsx',
          line: 5,
          request: './Leaked',
          chunks: ['main'],
          depth: 0,
          declaringChunks: ['main'],
        },
        // Explicit critical exceeding small budget -> under budgetMode: 'error', kept as critical + error emitted
        {
          stage: 'critical',
          file: 'src/a.tsx',
          line: 10,
          request: './EditorCore',
          chunks: ['editor'],
          depth: 1,
          declaringChunks: ['main'],
        },
      ],
    };

    const stages = normalizeResourceStages({
      budget: { critical: { size: '10kB', requests: 1 } },
      budgetMode: 'error',
      streamingRoutePreload: true,
    });
    const plan = planResourceStages(snapshot, stages, { routeRule: true });

    expect(
      plan.warnings.some(w => w.includes('already bundled into initial entry')),
    ).toBe(true);
    expect(plan.errors.some(e => e.includes('without silent downgrade'))).toBe(
      true,
    );
    const entryTarget = plan.targets.find(
      t => t.kind === 'entry' && t.name === 'main',
    )!;
    expect(entryTarget.critical.map(f => f.h)).toContain('/editor.js');
    expect(entryTarget.lists.visible ?? []).not.toContain('editor');
    // Reverse preload guard: deferred component chunk was NOT auto-preloaded by streamingRoutePreload
    const routeTarget = plan.targets.find(
      t => t.kind === 'route' && t.name === 'chat',
    );
    expect(routeTarget?.sharedCritical ?? []).toHaveLength(0);
  });
});
