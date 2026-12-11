import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(
  new URL('../../../tests/package.json', import.meta.url),
);
const puppeteer = require('puppeteer');
const { launchOptions, killApp, getPort } = require('./utils/modernTestUtils');

// With --single-process, pages share a V8 isolate: stopping coverage on one drains it for all.
const SILENT_MAC_FLAGS = ['--disable-crash-reporter', '--disable-breakpad'];

export async function browserOptions() {
  if (process.platform === 'darwin') {
    const args = [...(launchOptions.args ?? [])];
    for (const flag of SILENT_MAC_FLAGS) {
      if (!args.includes(flag)) args.push(flag);
    }
    return {
      ...launchOptions,
      headless: 'shell',
      pipe: true,
      args,
    };
  }
  return launchOptions;
}

export async function capture(app, visit, env, options) {
  const port = await getPort();
  const cli = fileURLToPath(
    new URL(
      '../../../tests/node_modules/@modern-js/app-tools/bin/modern.js',
      import.meta.url,
    ),
  );
  const server = spawn(process.execPath, [cli, 'dev'], {
    cwd: app,
    env: { ...process.env, ...env, PORT: port, NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      let log = '';
      const started = chunk => {
        log = (log + chunk).slice(-8192);
        if (/> Local:/i.test(log)) resolve();
      };
      server.stdout.on('data', started);
      server.stderr.on('data', started);
      server.once('error', reject);
      server.once('exit', code =>
        reject(new Error(`Dev server exited (${code}): ${log}`)),
      );
    });
    browser = await puppeteer.launch(options);
    const page = await browser.newPage();
    await page.coverage.startJSCoverage({
      resetOnNavigation: false,
      includeRawScriptCoverage: true,
    });
    const response = await page.goto(`http://localhost:${port}${visit}`, {
      waitUntil: 'networkidle0',
    });
    assert.ok(response.ok(), `Navigation failed: ${response.status()}`);
    const scripts = await page.coverage.stopJSCoverage();
    const entries = [];
    for (const script of scripts) {
      const ref = script.text.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
      if (!ref) continue;
      const url = new URL(ref, script.url);
      if (url.protocol !== 'data:' && url.origin !== new URL(page.url()).origin)
        continue;
      const res = await fetch(url);
      assert.ok(res.ok, `Cannot read source map for ${script.url}`);
      entries.push({ ...script, map: await res.json() });
    }
    return entries;
  } finally {
    try {
      await browser?.close();
    } finally {
      if (server.exitCode === null && server.pid) await killApp(server);
    }
  }
}
