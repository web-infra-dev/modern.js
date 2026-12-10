// Installed only in an isolated tests/node_modules/puppeteer directory.
const { randomUUID } = require('node:crypto');
const { appendFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { real, ignoreUrls, allowErrors } = require('./settings.json');
const puppeteer = require(real);

function matcher(pattern) {
  const explicit = pattern.match(/^\/(.*)\/([imsu]*)$/);
  if (explicit) {
    const regex = new RegExp(explicit[1], explicit[2]);
    return value => regex.test(value);
  }
  return value => value.includes(pattern);
}

const ignore = ignoreUrls.map(matcher);
const allow = allowErrors.map(matcher);

function observe(page, file) {
  function record(kind, message) {
    if (!allow.some(matches => matches(message))) {
      appendFileSync(file, JSON.stringify({ kind, message }) + '\n');
    }
  }
  page.on('pageerror', error => record('pageErrors', String(error)));
  page.on('response', response => {
    const url = response.url();
    if (
      response.status() >= 400 &&
      new URL(url).pathname !== '/favicon.ico' &&
      !ignore.some(matches => matches(url))
    ) {
      record('failedRequests', response.status() + ' ' + url);
    }
  });
  page.on('console', msg => {
    if (
      msg.type() === 'error' &&
      /hydration failed|did not match|error while hydrating/i.test(msg.text())
    ) {
      record('hydrationErrors', msg.text());
    }
  });
}

async function fetchSourceMap(scriptUrl, readText) {
  try {
    const text = await readText();
    const ref = text.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
    if (!ref) return null;
    const url = new URL(ref, scriptUrl);
    if (url.protocol !== 'data:' && url.origin !== new URL(scriptUrl).origin)
      return null;
    // Fetch outside the page so network assertions see only application traffic.
    const response = await fetch(url);
    if (!response.ok) return null;
    const map = await response.json();
    return map?.version === 3 &&
      Array.isArray(map.sources) &&
      typeof map.mappings === 'string'
      ? map
      : null;
  } catch {
    // Navigation can evict a response body, or teardown can stop its server.
    return null;
  }
}

async function writePageCoverage(page, maps, dir) {
  const scripts = await page.coverage.stopJSCoverage();
  const entries = [];
  for (const { url, text, rawScriptCoverage } of scripts) {
    const map =
      (await maps.get(url)) ?? (await fetchSourceMap(url, () => text));
    if (map) entries.push({ url, text, map, rawScriptCoverage });
  }
  if (entries.length) {
    writeFileSync(
      path.join(dir, `browser-${randomUUID()}.json`),
      JSON.stringify(entries),
    );
  }
}

function flushBeforeClose(target, method, flush) {
  const close = target[method].bind(target);
  target[method] = async (...args) => {
    try {
      await flush();
    } finally {
      await close(...args);
    }
  };
}

async function instrumentPages(browser, configure) {
  const instrumented = new WeakSet();
  async function instrumentPage(page) {
    if (!instrumented.has(page)) {
      instrumented.add(page);
      await configure(page);
    }
    return page;
  }
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => instrumentPage(await newPage(...args));
  await Promise.all((await browser.pages()).map(instrumentPage));
}

async function captureBrowserCoverage(browser, dir) {
  const active = new Set();
  await instrumentPages(browser, async page => {
    const maps = new Map();
    page.on('response', response => {
      if (
        response.status() < 400 &&
        (response.request().resourceType() === 'script' ||
          /javascript|ecmascript/i.test(
            response.headers()['content-type'] ?? '',
          ))
      ) {
        const url = response.url();
        if (!maps.has(url)) {
          const pending = fetchSourceMap(url, () => response.text());
          maps.set(url, pending);
          // A reload can supply a response whose earlier body was evicted.
          pending.then(map => {
            if (!map) maps.delete(url);
          });
        }
      }
    });
    await page.coverage.startJSCoverage({
      resetOnNavigation: false,
      includeRawScriptCoverage: true,
    });
    let flushing;
    function flush() {
      if (!flushing && !page.isClosed()) {
        flushing = writePageCoverage(page, maps, dir).finally(() =>
          active.delete(flush),
        );
      }
      return flushing;
    }
    active.add(flush);
    flushBeforeClose(page, 'close', flush);
  });

  async function flushPages() {
    const results = await Promise.allSettled([...active].map(flush => flush()));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  flushBeforeClose(browser, 'close', flushPages);
  flushBeforeClose(browser, 'disconnect', flushPages);
}

function positiveTimeout(value) {
  const ms = Number(value);
  if (/^\d+$/.test(value) && Number.isSafeInteger(ms) && ms > 0) return ms;
}

function limitClose(target, timeoutMs, onTimeout) {
  const close = target.close.bind(target);
  target.close = async (...args) => {
    let timer;
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      });
      return await Promise.race([close(...args), timeout.then(onTimeout)]);
    } finally {
      clearTimeout(timer);
    }
  };
}

async function applyMutationTimeouts(browser) {
  const defaultTimeoutMs = positiveTimeout(
    process.env.BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS,
  );
  const navigationTimeoutMs = positiveTimeout(
    process.env.BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS,
  );
  const closeTimeoutMs = positiveTimeout(
    process.env.BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS,
  );
  if (!defaultTimeoutMs && !navigationTimeoutMs && !closeTimeoutMs) return;

  await instrumentPages(browser, page => {
    if (defaultTimeoutMs && typeof page.setDefaultTimeout === 'function')
      page.setDefaultTimeout(defaultTimeoutMs);
    if (
      navigationTimeoutMs &&
      typeof page.setDefaultNavigationTimeout === 'function'
    )
      page.setDefaultNavigationTimeout(navigationTimeoutMs);
    if (closeTimeoutMs) limitClose(page, closeTimeoutMs);
  });
  if (closeTimeoutMs) {
    limitClose(browser, closeTimeoutMs, () => {
      try {
        browser.process?.()?.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
      }
    });
  }
}

const SILENT_MAC_FLAGS = [
  '--disable-crash-reporter',
  '--disable-breakpad',
  '--single-process',
];

function normalizeLaunchArgs(args) {
  if (process.platform !== 'darwin') return args;
  const [options = {}, ...rest] = args;
  const flags = [...(options.args ?? [])];
  for (const flag of SILENT_MAC_FLAGS) {
    if (!flags.includes(flag)) flags.push(flag);
  }
  return [
    {
      ...options,
      headless: 'shell',
      pipe: true,
      args: flags,
    },
    ...rest,
  ];
}

async function instrument(method, args) {
  const effectiveArgs = method === 'launch' ? normalizeLaunchArgs(args) : args;
  const browser = await puppeteer[method](...effectiveArgs);
  const file = process.env.BEHAVIOR_SAFETY_FILE;
  if (file) {
    const newPage = browser.newPage.bind(browser);
    browser.newPage = async (...args) => {
      const page = await newPage(...args);
      observe(page, file);
      return page;
    };
  }
  const dir = process.env.BEHAVIOR_BROWSER_COVERAGE_DIR;
  if (dir) await captureBrowserCoverage(browser, dir);
  else await applyMutationTimeouts(browser);
  return browser;
}

const wrapped = {
  ...puppeteer,
  launch: (...args) => instrument('launch', args),
  connect: (...args) => instrument('connect', args),
};
module.exports = wrapped;
module.exports.default = wrapped;
