import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

const [scratch, version] = process.argv.slice(2);
const repo = process.cwd();
const runtimeRequire = createRequire(path.join(repo, 'packages/runtime/plugin-runtime/package.json'));
const appRequire = createRequire(path.join(repo, 'packages/solutions/app-tools/package.json'));
const routeCode = path.join(repo, 'packages/runtime/plugin-runtime/dist/cjs/router/cli/code');
const { fs: frameworkFs } = runtimeRequire('@modern-js/utils');
const { walk } = runtimeRequire(path.join(routeCode, 'nestedRoutes.js'));
const { fileSystemRoutes } = runtimeRequire(path.join(routeCode, 'templates.js'));
const { createRsbuild } = await import(appRequire.resolve('@rsbuild/core'));
const root = path.join(scratch, 'routes');
const dir = path.join(root, 'pricing');
const files = {
  'page.data.ts': 'export const loader = (): string => "server-loader";',
  'page.tsx': 'export default () => null;',
  'page.data.client.ts': 'export const loader = (): string => "client-loader";',
};
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(root, 'layout.tsx'), 'export default () => null;');
for (const d of [dir, path.join(root, 'pricing.data.variant')]) {
  fs.mkdirSync(d, { recursive: true });
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(d, name), source);
}
const filesystem = execFileSync('findmnt', ['-n', '-o', 'FSTYPE', '-T', dir], { encoding: 'utf8' }).trim();
const raw = [];
for await (const entry of await fs.promises.opendir(dir)) raw.push(entry.name);
console.log(JSON.stringify({ version, node: process.version, platform: process.platform, filesystem, opendir: raw, nativeReaddir: await fs.promises.readdir(dir) }));

const scenarios = [];
const original = frameworkFs.readdir;
for (const controlled of [false, true]) {
  let seen;
  frameworkFs.readdir = async function (dirname, ...args) {
    const items = await original.call(this, dirname, ...args);
    if (dirname !== dir) return items;
    seen = controlled ? Object.keys(files) : items;
    return seen;
  };
  let routes;
  try {
    routes = await walk({ dirname: root, rootDir: root, entryName: 'main', isMainEntry: true, alias: { basename: root, name: '@routes' } });
  } finally {
    frameworkFs.readdir = original;
  }
  const code = await fileSystemRoutes({ metaName: 'modern-js', routes, ssrMode: 'stream', nestedRoutesEntry: root, entryName: 'main', internalDirectory: scratch });
  for (const segment of controlled ? ['pricing'] : ['pricing', 'pricing.data.variant']) {
    const id = segment + '/page';
    const line = code.split('\n').find(l => l.trimStart().startsWith('import ') && l.includes('&routeId=' + id + '&'));
    assert.ok(line, 'Server data import should exist for ' + id);
    const request = line.match(/from "([^"]+)"/)[1];
    scenarios.push({ mode: controlled ? 'component-first' : 'natural', segment, id, order: segment === 'pricing' ? seen : await frameworkFs.readdir(path.join(root, segment)), request });
  }
}
fs.writeFileSync(path.join(scratch, 'entry.ts'), scenarios.map(({request}, i) => 'import {loader as load' + i + '} from ' + JSON.stringify(request) + ';').join('\n') + '\nglobalThis.routeLoaders = [' + scenarios.map((_,i) => 'load'+i).join(',') + '];');
const build = await createRsbuild({ cwd: scratch, rsbuildConfig: {
  source: { entry: { index: './entry.ts' } },
  resolve: { alias: { '@routes': root } },
  output: { minify: false },
  performance: { printFileSize: false, chunkSplit: {strategy:'all-in-one'} },
  tools: { bundlerChain(chain) {
    chain.module.rule('ssr-data-loader').test(/\.(loader|data|data\.client)\.tsx?$/).use('data-loader').loader(path.join(repo,'packages/cli/plugin-data-loader/dist/cjs/cli/loader.js'));
  } },
} });
const compiler = await build.createCompiler();
const stats = await new Promise((resolve, reject) => compiler.run((error, stats) => error ? reject(error) : resolve(stats)));
await new Promise((resolve,reject) => compiler.close(err => err ? reject(err) : resolve()));
assert.deepEqual(stats.toJson({all:false,errors:true}).errors, []);
const sandbox = vm.createContext({ fetch, URL, Request, Response, Headers, AbortController, TextEncoder, TextDecoder, ReadableStream, console, setTimeout, clearTimeout });
sandbox.self = sandbox;
for (const file of fs.readdirSync(path.join(scratch,'dist/static/js')).filter(f=>f.endsWith('.js'))) {
  vm.runInContext(fs.readFileSync(path.join(scratch,'dist/static/js',file),'utf8'), sandbox);
}
const requests = [];
const server = http.createServer((req,res) => {
  requests.push(req.url);
  res.writeHead(504);
  res.end('gateway-504-marker');
});
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
try {
  for (const [i,scenario] of scenarios.entries()) {
    requests.length = 0;
    const pathname = '/' + scenario.segment.replaceAll('.', '/');
    const url = 'http://127.0.0.1:' + server.address().port + pathname;
    const result = await Promise.resolve().then(()=>sandbox.routeLoaders[i]({params:{}, request:new Request(url)})).catch(e=>e.message);
    const queryFlag = new URLSearchParams(scenario.request.split('?')[1]).get('clientData');
    const row = { version, filesystem, ...scenario, queryFlag, result, count:requests.length, httpPaths:[...requests] };
    console.log('RESULT ' + JSON.stringify(row));
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n- **' + filesystem + ' / ' + scenario.mode + ' / ' + scenario.segment + '** — ' + result + ', HTTP requests: ' + requests.length + '. Scanner order: `' + scenario.order.join(' → ') + '`.\n');
    }
    const naturalBaseline = version !== 'after' && scenario.mode === 'natural' && scenario.segment === 'pricing';
    if (version === 'after' || (naturalBaseline && requests.length === 0)) {
      assert.equal(result,'client-loader');
      assert.equal(requests.length,0);
    } else {
      assert.equal(result,'gateway-504-marker');
      assert.equal(requests.length,1);
      const target = new URL(requests[0],url);
      assert.equal(target.searchParams.get('__loader'),scenario.id);
      assert.equal(target.searchParams.get('__ssrDirect'),'true');
    }
  }
} finally {
  await new Promise(resolve=>server.close(resolve));
}
