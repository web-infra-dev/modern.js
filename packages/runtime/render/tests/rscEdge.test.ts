import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from '@rstest/core';

describe('@modern-js/render/rsc WinterTC Edge compatibility', () => {
  it('emits edge-native RSC imports with zero node:* dependencies and supports moduleLoading override under react-server', () => {
    const builtRscPath = path.resolve(
      __dirname,
      '../dist/esm/server/rsc/rsc.js',
    );
    const builtRsc = fs.readFileSync(builtRscPath, 'utf8');
    expect(builtRsc).toContain('react-server-dom-rspack/server.edge');
    expect(builtRsc).toContain('react-server-dom-rspack/client.edge');
    expect(builtRsc).not.toContain('react-server-dom-rspack/server.node');
    expect(builtRsc).not.toContain('react-server-dom-rspack/client.node');
    expect(builtRsc).not.toMatch(/from\s+["']node:/);

    const script = `
      globalThis.__rspack_rsc_manifest__ = {
        clientManifest: {},
        moduleLoading: { prefix: '/' },
        serverManifest: {},
        serverConsumerModuleMap: {},
        entryCssFiles: {},
        entryJsFiles: [],
      };
      const React = await import('react');
      const { renderRsc } = await import('@modern-js/render/rsc');
      const stream = renderRsc({
        element: React.createElement('div', null, 'hello-edge-rsc'),
        moduleLoading: { prefix: 'https://producer.example/' },
      });
      const text = await new Response(stream).text();
      console.log(JSON.stringify({
        text,
        restoredPrefix: globalThis.__rspack_rsc_manifest__.moduleLoading.prefix,
      }));
    `;
    const output = execFileSync(
      process.execPath,
      ['--conditions=react-server', '--input-type=module', '-e', script],
      {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(output.trim());
    expect(parsed.text).toContain('hello-edge-rsc');
    expect(parsed.restoredPrefix).toBe('/');
  });
});
