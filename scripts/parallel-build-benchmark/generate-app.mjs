#!/usr/bin/env node
// Generates a synthetic Modern.js app with a server environment (SSR is
// enabled as the example) whose module count scales with the
// `--routes` and `--components` arguments: every route page imports its own
// set of components (a .tsx and a .css module each), half of the routes have
// a data loader, and a handful of util modules are shared.
//
//   node generate-app.mjs --out <dir> --template <ssr fixture dir> \
//     --routes 100 --components 50 [--js-loader]
//
// `--template` is an installed Modern.js app (its node_modules is symlinked),
// for example tests/integration/ssr/fixtures/base in the Modern.js repo.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, arg, i, all) => {
    if (arg.startsWith('--')) {
      const next = all[i + 1];
      acc.push([arg.slice(2), next && !next.startsWith('--') ? next : 'true']);
    }
    return acc;
  }, []),
);

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(args.out);
const template = path.resolve(args.template);
const routes = Number(args.routes ?? 50);
const components = Number(args.components ?? 20);
const jsLoader = args['js-loader'] === 'true';
const loaderPath = path.join(here, 'babel-passthrough-loader.cjs');
const statsPath = path.join(out, '.bench-stats.json');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'src', 'routes'), { recursive: true });
fs.mkdirSync(path.join(out, 'src', 'components'), { recursive: true });
fs.mkdirSync(path.join(out, 'src', 'lib'), { recursive: true });

const write = (rel, content) => {
  const file = path.join(out, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

// package.json / tsconfig / env typings come from the template app.
const pkg = JSON.parse(
  fs.readFileSync(path.join(template, 'package.json'), 'utf8'),
);
pkg.name = `bench-parallel-${routes}x${components}${jsLoader ? '-jsloader' : ''}`;
write('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
fs.copyFileSync(
  path.join(template, 'tsconfig.json'),
  path.join(out, 'tsconfig.json'),
);
const envTypes = path.join(template, 'src', 'modern-app-env.d.ts');
if (fs.existsSync(envTypes)) {
  fs.copyFileSync(envTypes, path.join(out, 'src', 'modern-app-env.d.ts'));
}
fs.symlinkSync(
  path.join(template, 'node_modules'),
  path.join(out, 'node_modules'),
);

const posix = p => p.split(path.sep).join('/');

write(
  'modern.config.ts',
  `import { appTools, defineConfig } from '@modern-js/app-tools';
import fs from 'fs';

// Records the module count of every compiler so the benchmark can report it.
const statsPlugin = {
  apply(compiler: any) {
    compiler.hooks.done.tap('bench-stats', (stats: any) => {
      const modules = stats.toJson({ all: false, modules: true }).modules.length;
      const file = '${posix(statsPath)}';
      const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      current[compiler.options.name] = modules;
      fs.writeFileSync(file, JSON.stringify(current));
    });
  },
};

export default defineConfig({
  plugins: [appTools()],
  server: { ssr: { mode: 'stream' } },
  output: { polyfill: 'off', disableTsChecker: true },
  performance: {
    buildCache: false,
    parallelBuild: process.env.BENCH_PARALLEL_BUILD === 'true',
  },
  tools: {
    rspack: config => {
      config.plugins = [...(config.plugins || []), statsPlugin];
    },${
      jsLoader
        ? `
    bundlerChain(chain) {
      chain.module
        .rule('bench-js-loader')
        .test(/\\.tsx$/)
        .use('bench-js-loader')
        .loader('${posix(loaderPath)}')
        .end();
    },`
        : ''
    }
  },
});
`,
);

// Shared util modules.
for (let k = 0; k < 10; k += 1) {
  write(
    `src/lib/util${k}.ts`,
    `export const scale${k} = (value: number, factor = ${k + 1}) => value * factor + ${k};
export const label${k} = (name: string) => \`${k}:\${name}\`.toUpperCase();
export const pick${k} = <T,>(items: T[], index: number): T | undefined =>
  items[(index + ${k}) % Math.max(items.length, 1)];
export const sum${k} = (items: number[]) => items.reduce((a, b) => a + b, ${k});
`,
  );
}

write(
  'src/routes/layout.tsx',
  `import { Link, Outlet } from '@modern-js/runtime/router';

export default function Layout() {
  return (
    <div className="layout">
      <nav>
        <Link to="/">home</Link>
        <Link to="/r1">r1</Link>
        <Link to="/r${Math.max(routes, 1)}">r${Math.max(routes, 1)}</Link>
      </nav>
      <Outlet />
    </div>
  );
}
`,
);

write(
  'src/routes/page.tsx',
  `export default function Home() {
  return <main className="home">bench home: ${routes} routes x ${components} components</main>;
}
`,
);

for (let i = 1; i <= routes; i += 1) {
  const imports = [];
  const uses = [];
  for (let j = 1; j <= components; j += 1) {
    imports.push(`import C${j} from '../../components/r${i}/c${j}';`);
    uses.push(`      <C${j} index={${j}} title="r${i}-c${j}" />`);
    write(
      `src/components/r${i}/c${j}.css`,
      `.r${i}-c${j} { display: flex; gap: ${(j % 8) + 1}px; padding: ${(i % 5) + 1}px; }
.r${i}-c${j} .value { font-weight: ${j % 2 ? 600 : 400}; color: #${((i * 7919 + j * 104729) % 0xffffff).toString(16).padStart(6, '0')}; }
.r${i}-c${j}:hover { opacity: 0.${(j % 9) + 1}; }
`,
    );
    const k = (i + j) % 10;
    write(
      `src/components/r${i}/c${j}.tsx`,
      `import { useCallback, useEffect, useMemo, useState } from 'react';
import { label${k}, pick${k}, scale${k}, sum${k} } from '../../lib/util${k}';
import './c${j}.css';

export interface C${j}Props {
  index: number;
  title: string;
  items?: number[];
}

const DEFAULT_ITEMS = [${Array.from({ length: 6 }, (_, n) => (i * j + n) % 97).join(', ')}];

export default function C${j}({ index, title, items = DEFAULT_ITEMS }: C${j}Props) {
  const [count, setCount] = useState(index);
  const [open, setOpen] = useState(${j % 2 === 0});
  const total = useMemo(() => sum${k}(items.map(item => scale${k}(item, index))), [items, index]);
  const picked = useMemo(() => pick${k}(items, count), [items, count]);
  const increment = useCallback(() => setCount(value => value + ${(j % 3) + 1}), []);
  const toggle = useCallback(() => setOpen(value => !value), []);

  useEffect(() => {
    if (count > ${50 + j}) {
      setCount(index);
    }
  }, [count, index]);

  return (
    <section className="r${i}-c${j}" data-route="r${i}" data-component="c${j}">
      <h3>{label${k}(title)}</h3>
      <button type="button" onClick={increment}>
        count {count}
      </button>
      <button type="button" onClick={toggle}>
        {open ? 'hide' : 'show'}
      </button>
      {open ? (
        <ul>
          {items.map((item, n) => (
            <li key={n} className="value">
              {item} / {scale${k}(item, n)}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="value">
        total {total}, picked {picked ?? 'none'}
      </p>
    </section>
  );
}
`,
    );
  }
  const hasLoader = i % 2 === 0;
  if (hasLoader) {
    write(
      `src/routes/r${i}/page.loader.ts`,
      `export default async () => ({ route: 'r${i}', generatedAt: ${i * 1000}, items: [${i}, ${i + 1}, ${i + 2}] });
`,
    );
  }
  write(
    `src/routes/r${i}/page.tsx`,
    `${hasLoader ? "import { useLoaderData } from '@modern-js/runtime/router';\n" : ''}${imports.join('\n')}

export default function R${i}() {
${hasLoader ? '  const data = useLoaderData() as { route: string; items: number[] };\n' : ''}  return (
    <main className="route-r${i}">
      <h2>route r${i}${hasLoader ? ' {data.route}' : ''}</h2>
${uses.join('\n')}
    </main>
  );
}
`,
  );
}

console.log(
  JSON.stringify({
    out,
    routes,
    components,
    jsLoader,
    files: routes * (components * 2 + 1) + Math.floor(routes / 2) + 12,
  }),
);
