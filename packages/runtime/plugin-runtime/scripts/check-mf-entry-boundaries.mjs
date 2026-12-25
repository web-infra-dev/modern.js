import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
async function graph(output, entry) {
  const files = new Set();
  const imports = new Set();
  async function visit(file) {
    if (files.has(file)) return;
    files.add(file);
    const text = await readFile(file, 'utf8');
    for (const [, dependency] of text.matchAll(
      /(?:from\s*|import\s*|(?:import|require)\()\s*['"]([^'"]+)['"]/g,
    )) {
      if (dependency.startsWith('.'))
        await visit(resolve(dirname(file), dependency));
      else imports.add(dependency);
    }
  }
  await visit(resolve(output, entry));
  return { files, imports };
}

for (const [format, extension] of [
  ['esm', 'mjs'],
  ['cjs', 'js'],
]) {
  const output = resolve(dist, format);
  for (const [entryName, forbiddenNames] of [
    [
      'mf.mjs',
      [
        'mf/callbacks.node.mjs',
        'mf/provider.node.mjs',
        'mf/remote.node.mjs',
        'application/server.mjs',
        'core/application/cancellation.mjs',
      ],
    ],
    [
      'mf.node.mjs',
      [
        'mf/callbacks.mjs',
        'mf/provider.mjs',
        'mf/remote.mjs',
        'mf/navigation.mjs',
        'application/index.mjs',
      ],
    ],
  ]) {
    const entry = entryName.replace(/mjs$/, extension);
    const forbidden = forbiddenNames.map(name =>
      name.replace(/mjs$/, extension),
    );
    const { files, imports } = await graph(output, entry);
    for (const name of forbidden)
      assert(
        !files.has(resolve(output, name)),
        `${entry} imported the opposite runtime: ${name}`,
      );
    if (entryName === 'mf.mjs') {
      assert(
        ![...imports].some(name =>
          /^(node:|@module-federation\/bridge-react\/(server|ssr-node)$)/.test(
            name,
          ),
        ),
        'Browser MF entry imported Node rendering',
      );
    } else {
      assert(
        !imports.has('react-dom/client'),
        'Node MF entry imported a DOM renderer',
      );
    }
    console.log(
      `${format}/${entry}: MF runtime boundary passed (${files.size} local modules)`,
    );
  }
}

// The document kernel must not pull optional application/Bridge capabilities.
for (const [format, extension] of [
  ['esm', 'mjs'],
  ['cjs', 'js'],
]) {
  const output = resolve(dist, format);
  for (const entry of [
    'core/browser/index',
    'core/react/index',
    'core/application/instance',
  ]) {
    const { files, imports } = await graph(output, `${entry}.${extension}`);
    for (const file of files) {
      assert(
        !file.startsWith(resolve(output, 'application') + '/'),
        `${entry} imported Bridge recovery: ${file}`,
      );
      assert(
        !file.startsWith(resolve(output, 'mf') + '/'),
        `${entry} imported MF: ${file}`,
      );
      assert(
        !file.endsWith(`/core/application/cancellation.${extension}`),
        `${entry} imported optional preparation cancellation`,
      );
      assert(
        !file.endsWith(`/core/react/scopeDefinition.${extension}`),
        `${entry} imported fragment routing`,
      );
    }
    assert(
      ![...imports].some(
        name =>
          name.startsWith('node:') || name.startsWith('@module-federation/'),
      ),
      `${entry} imported an optional platform`,
    );
    console.log(
      `${format}/${entry}: document capability boundary passed (${files.size} local modules)`,
    );
  }

  // The pure data-loader subpath must have zero React or Node dependencies.
  const dataLoaderGraph = await graph(output, `data-loader.${extension}`);
  assert(
    ![...dataLoaderGraph.imports].some(
      name =>
        /^(react|react-dom|scheduler|node:)/.test(name) ||
        (name.startsWith('@module-federation/bridge-react') &&
          name !== '@module-federation/bridge-react/data-loader'),
    ),
    `${format}/data-loader.${extension} must not import React, bridge-react React entries, or Node builtins: ${[...dataLoaderGraph.imports].join(', ')}`,
  );
  console.log(
    `${format}/data-loader.${extension}: pure data-loader boundary passed (${dataLoaderGraph.files.size} local modules)`,
  );

  // The public mf/discovery subpath must stay lightweight with zero Node builtins or DOM renderers.
  const discoveryGraph = await graph(output, `mf/discovery.${extension}`);
  assert(
    ![...discoveryGraph.imports].some(
      name =>
        name.startsWith('node:') ||
        name.startsWith('react-dom') ||
        name.startsWith('@module-federation/bridge-react'),
    ),
    `${format}/mf/discovery.${extension} must not import Node builtins, react-dom, or bridge-react: ${[...discoveryGraph.imports].join(', ')}`,
  );
  console.log(
    `${format}/mf/discovery.${extension}: discovery boundary passed (${discoveryGraph.files.size} local modules)`,
  );

  // The mf/provider browser and server entries must stay isolated from the opposite runtime.
  const providerBrowserGraph = await graph(output, `mf/provider.${extension}`);
  assert(
    ![...providerBrowserGraph.imports].some(name =>
      /^(node:|@module-federation\/bridge-react\/(server|ssr-node)$)/.test(
        name,
      ),
    ),
    `${format}/mf/provider.${extension} imported Node rendering`,
  );
  const providerServerGraph = await graph(
    output,
    `mf/provider.node.${extension}`,
  );
  assert(
    !providerServerGraph.imports.has('react-dom/client'),
    `${format}/mf/provider.node.${extension} imported a DOM renderer`,
  );
}
