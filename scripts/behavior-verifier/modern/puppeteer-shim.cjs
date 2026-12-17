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

function observePageErrors(page, record, append) {
  if (page.browser().protocol !== 'cdp') {
    page.on('pageerror', error => record('pageErrors', String(error)));
    return;
  }
  // Reuse the sessions that feed Puppeteer's pageerror, including workers.
  // A second Runtime.enable could replay exceptions from before observation.
  const observed = new WeakSet();
  function observeTarget(target) {
    const { client } = target;
    if (observed.has(client)) return;
    observed.add(client);
    const session = randomUUID();
    client.on('Runtime.exceptionThrown', ({ exceptionDetails: details }) => {
      const message = String(puppeteer.createClientError(details));
      if (!/^Uncaught \(in promise\)(?:\s|$)/.test(details.text)) {
        record('pageErrors', message);
        return;
      }
      // Read the preview without calling getters or handling the promise.
      const reason =
        details.exception?.preview?.properties.find(
          p => p.name === 'message' && p.type === 'string',
        )?.value ?? message;
      record('pageErrors', message, {
        rejectionId: `${session}:${details.exceptionId}`,
        reason,
        url: target.url(),
      });
    });
    client.on('Runtime.exceptionRevoked', ({ exceptionId }) => {
      append({
        kind: 'rejectionHandled',
        rejectionId: `${session}:${exceptionId}`,
      });
    });
  }
  observeTarget(page.mainFrame());
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) observeTarget(frame);
  });
  page.on('workercreated', observeTarget);
  for (const worker of page.workers()) observeTarget(worker);
}

function observe(page, file) {
  const append = event => appendFileSync(file, JSON.stringify(event) + '\n');
  function record(kind, message, extra) {
    // Match the original guard message, not diagnostic text.
    if (!allow.some(matches => matches(message))) {
      append({ kind, message, ...extra });
    }
  }
  observePageErrors(page, record, append);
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

async function instrumentPages(browser, configure, flush) {
  const instrumented = new WeakMap();
  const pending = new Set();
  let failure;
  async function instrumentPage(page) {
    if (!page || page.isClosed()) return page;
    if (!instrumented.has(page)) {
      instrumented.set(
        page,
        Promise.resolve().then(() => configure(page)),
      );
    }
    try {
      await instrumented.get(page);
    } catch (error) {
      if (!page.isClosed() && error.name !== 'TargetCloseError') throw error;
    }
    return page;
  }
  browser.on('targetcreated', target => {
    if (target.type() !== 'page') return;
    const setup = target
      .page()
      .then(instrumentPage)
      .catch(error => {
        // A popup may disappear before Puppeteer can even acquire its page.
        if (
          error.name !== 'TargetCloseError' &&
          browser.targets().includes(target)
        )
          failure ??= error;
      });
    pending.add(setup);
    setup.then(() => pending.delete(setup));
  });
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => instrumentPage(await newPage(...args));
  await Promise.all((await browser.pages()).map(instrumentPage));
  const finish = async () => {
    await Promise.all(pending);
    await flush?.();
    if (failure) throw failure;
  };
  flushBeforeClose(browser, 'close', finish);
  flushBeforeClose(browser, 'disconnect', finish);
}

async function captureBrowserCoverage(browser, dir) {
  const active = new Set();
  await instrumentPages(
    browser,
    async page => {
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
    },
    flushPages,
  );

  async function flushPages() {
    const results = await Promise.allSettled([...active].map(flush => flush()));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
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

// Serialized by Puppeteer. Each frame/document has its own cumulative counter.
// Publish partial batches at the end of the JS turn: on reload, Chromium can
// destroy the execution context before Puppeteer delivers a pagehide binding.
function installDocumentReporter() {
  const g = globalThis;
  if (!g.__BEHAVIOR_MUTATION_REPORT__) {
    const token = g.crypto.getRandomValues(new Uint32Array(4)).join('-');
    let queued = false;
    const publish = () =>
      g.__BEHAVIOR_MUTATION_NOTIFY__?.(token, g.__BEHAVIOR_MUTATION_HITS__);
    const report = () => {
      const total = g.__BEHAVIOR_MUTATION_HITS__;
      if (total <= 16 || total % 256 === 0) publish();
      else if (!queued) {
        queued = true;
        Promise.resolve().then(() => {
          queued = false;
          publish();
        });
      }
    };
    report.token = token;
    g.__BEHAVIOR_MUTATION_REPORT__ = report;
    g.addEventListener('pagehide', publish);
  }
  return [
    g.__BEHAVIOR_MUTATION_REPORT__.token,
    g.__BEHAVIOR_MUTATION_HITS__ || 0,
  ];
}

async function trackMutationHits(page, markerFile, active) {
  const seen = new Map();
  function record(token, total) {
    const previous = seen.get(token) ?? 0;
    if (!Number.isSafeInteger(total) || total <= previous) return;
    appendFileSync(markerFile, `${total - previous}\n`);
    seen.set(token, total);
  }
  let gone = false;
  const forget = () => {
    gone = true;
    active.delete(flush);
  };
  page.once('close', forget);
  page.once('error', forget); // Crashed renderer
  async function flush() {
    if (gone || page.isClosed()) return;
    await Promise.all(
      page.frames().map(async frame => {
        let snapshot;
        try {
          snapshot = await frame.evaluate(installDocumentReporter);
        } catch (error) {
          if (
            gone ||
            page.isClosed() ||
            frame.detached ||
            error.name === 'TargetCloseError' ||
            /Execution context was destroyed|Cannot find context with specified id/.test(
              error.message,
            )
          )
            return;
          throw error;
        }
        record(...snapshot);
      }),
    );
  }
  // instrumentPages memoizes setup even when newPage races targetcreated.
  await page.exposeFunction('__BEHAVIOR_MUTATION_NOTIFY__', record);
  await page.evaluateOnNewDocument(installDocumentReporter);
  await flush(); // Also install on existing documents and pick up early hits.
  if (!gone) active.add(flush);
  flushBeforeClose(page, 'close', flush);
}

async function configureMutationPages(browser) {
  const spec = JSON.parse(process.env.LAYER3_MUTATION_SPEC ?? 'null');
  const markerFile = spec?.targetRuntime === 'browser' && spec.markerFile;
  const defaultTimeoutMs = positiveTimeout(
    process.env.BEHAVIOR_MUTATION_DEFAULT_TIMEOUT_MS,
  );
  const navigationTimeoutMs = positiveTimeout(
    process.env.BEHAVIOR_MUTATION_NAVIGATION_TIMEOUT_MS,
  );
  const closeTimeoutMs = positiveTimeout(
    process.env.BEHAVIOR_MUTATION_CLOSE_TIMEOUT_MS,
  );
  if (
    !markerFile &&
    !defaultTimeoutMs &&
    !navigationTimeoutMs &&
    !closeTimeoutMs
  )
    return;

  const active = new Set();
  await instrumentPages(
    browser,
    async page => {
      if (markerFile) await trackMutationHits(page, markerFile, active);
      if (defaultTimeoutMs && typeof page.setDefaultTimeout === 'function')
        page.setDefaultTimeout(defaultTimeoutMs);
      if (
        navigationTimeoutMs &&
        typeof page.setDefaultNavigationTimeout === 'function'
      )
        page.setDefaultNavigationTimeout(navigationTimeoutMs);
      if (closeTimeoutMs) limitClose(page, closeTimeoutMs);
    },
    () => Promise.all([...active].map(flush => flush())),
  );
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

// With --single-process, pages share a V8 isolate: stopping coverage on one drains it for all.
const SILENT_MAC_FLAGS = ['--disable-crash-reporter', '--disable-breakpad'];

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

async function configurePerturbation(browser) {
  const latencyMs =
    positiveTimeout(process.env.BEHAVIOR_PERTURB_LATENCY_MS) ?? 0;
  const staggerMs =
    positiveTimeout(process.env.BEHAVIOR_PERTURB_STAGGER_MS) ?? 0;
  const cpuRate = Number(process.env.BEHAVIOR_PERTURB_CPU_RATE);
  if (!latencyMs && !staggerMs && !(cpuRate > 1)) return;
  let failure;
  await instrumentPages(
    browser,
    async page => {
      const session = await page.createCDPSession();
      if (cpuRate > 1)
        await session.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      if (!latencyMs && !staggerMs) return;
      let seq = 0;
      session.on('Fetch.requestPaused', async ({ requestId, resourceType }) => {
        try {
          if (['XHR', 'Fetch', 'Script'].includes(resourceType)) {
            const ms = latencyMs + (seq++ % 6) * staggerMs;
            await new Promise(resolve => setTimeout(resolve, ms).unref());
          }
          await session.send('Fetch.continueRequest', { requestId });
        } catch (error) {
          if (
            !page.isClosed() &&
            error.name !== 'TargetCloseError' &&
            !/Target closed|Session closed|Connection closed/i.test(
              error.message,
            )
          )
            failure ??= error;
        }
      });
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    },
    () => {
      if (failure) throw failure;
    },
  );
}

async function instrument(method, args) {
  const effectiveArgs = method === 'launch' ? normalizeLaunchArgs(args) : args;
  const browser = await puppeteer[method](...effectiveArgs);
  try {
    const marker = process.env.BEHAVIOR_BROWSER_USED_FILE;
    if (marker) writeFileSync(marker, '1');
    await configurePerturbation(browser);
    const file = process.env.BEHAVIOR_SAFETY_FILE;
    if (file) await instrumentPages(browser, page => observe(page, file));
    const dir = process.env.BEHAVIOR_BROWSER_COVERAGE_DIR;
    if (dir) await captureBrowserCoverage(browser, dir);
    else await configureMutationPages(browser);
    return browser;
  } catch (error) {
    try {
      await (method === 'connect' ? browser.disconnect() : browser.close());
    } catch {
      // Preserve the original instrumentation failure.
    }
    throw error;
  }
}

const wrapped = {
  ...puppeteer,
  launch: (...args) => instrument('launch', args),
  connect: (...args) => instrument('connect', args),
};
module.exports = wrapped;
module.exports.default = wrapped;
