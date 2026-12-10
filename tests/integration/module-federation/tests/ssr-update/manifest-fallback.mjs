import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createFixture, writeGeneration, colors } from './dev-fixture.mjs';
import { packageAudit } from './packages.mjs';
import {
  allocateDevPorts,
  cleanupScenarioWorkspace,
  closeHttpServer,
  eventually as pollEventually,
  extractBridgeFrames,
  launchDevBrowser,
  pause,
  scenarioDirectory,
  spawnModern,
  stopProcesses,
} from './dev-support.mjs';

const eventually = (label, predicate, timeout = 90000) =>
  pollEventually(label, predicate, { timeout });

export async function runManifestFallbackScenario(mode) {
  const csr = mode === 'service-csr';
  const ordinary = mode === 'ordinary';
  const ports = await allocateDevPorts({ gateway: true });
  const root = await scenarioDirectory(`mf-manifest-fallback-${mode}-`);
  const fixture = await createFixture(root, mode, ports);
  await fs.writeFile(
    path.join(root, 'packages.json'),
    JSON.stringify(packageAudit(), null, 2),
  );
  const children = [];
  const evidence = {
    mode,
    ports,
    root,
    edits: [],
    navigations: [],
    serviceRequests: [],
    serviceResponses: [],
    manifestGateway: [],
    browserConsole: [],
    browserRequests: [],
    browserErrors: [],
  };
  let browser;
  let stopping = false;
  let lastManifest;
  let lastSSRHTML;
  let frozenManifest;
  let heldServiceRequest;
  let intentionalCompilationFailure = false;
  const isExpectedCompileError = message =>
    intentionalCompilationFailure &&
    ((message.includes('src/routes/remote/version.ts') &&
      message.includes('Syntax Error: Expression expected')) ||
      /^Error:\s+× Module build failed \(from builtin:swc-loader\):\s*$/.test(
        message,
      ));

  const gateway = http.createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('access-control-allow-origin', '*');
    if (request.url?.split('?')[0] !== '/static/mf-manifest.json') {
      response.writeHead(404).end();
      return;
    }
    try {
      const text =
        frozenManifest ??
        (await fetch(fixture.providerManifestURL, {
          headers:
            request.headers['x-modern-mf-dev-wait'] === '1'
              ? { 'x-modern-mf-dev-wait': '1' }
              : undefined,
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        }).then(async upstream => {
          if (!upstream.ok)
            throw new Error(`Producer manifest HTTP ${upstream.status}`);
          return upstream.text();
        }));
      response.setHeader('content-type', 'application/json');
      response.end(text);
    } catch (error) {
      response.writeHead(503).end(String(error.message));
    }
  });

  function launch(app) {
    const record = spawnModern({
      appTools: fixture.appTools,
      root,
      app,
      command: 'dev',
      prefix: `${mode}:${app}`,
    });
    children.push(record);
    return record;
  }
  function assertRunning() {
    for (const { name, child, log, error } of children) {
      if (error || child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          `${name} exited: ${error || child.exitCode || child.signalCode}\n${log.slice(-16000)}`,
        );
    }
  }
  async function verifyPort(record, expected) {
    await eventually(`${record.name} advertises its allocated port`, () => {
      assertRunning();
      const advertised = record.log.match(
        /Local:\s+https?:\/\/localhost:(\d+)\//,
      );
      if (!advertised) return false;
      assert.equal(
        Number(advertised[1]),
        expected,
        `${record.name} silently changed port`,
      );
      return true;
    });
  }
  const manifest = async (direct = false) => {
    assertRunning();
    const response = await fetch(
      direct ? fixture.providerManifestURL : fixture.manifestURL,
      { cache: 'no-store', signal: AbortSignal.timeout(5000) },
    );
    if (!response.ok) return;
    const text = await response.text();
    const json = JSON.parse(text);
    assert.equal(
      json.name,
      fixture.providerName,
      'Unexpected producer owns the allocated port',
    );
    const value = {
      json,
      text,
      hash: createHash('sha256').update(text).digest('hex'),
    };
    if (!direct) lastManifest = value;
    return value;
  };
  const expectHTTP = async (ui, loader) =>
    eventually(
      csr ? 'HTTP CSR document shell' : `HTTP SSR ${ui}/${loader}`,
      async () => {
        assertRunning();
        const selectedManifest = await manifest();
        if (!selectedManifest) return false;
        const response = await fetch(fixture.hostURL, {
          cache: 'no-store',
          signal: AbortSignal.timeout(10000),
        });
        const html = await response.text();
        lastSSRHTML = html;
        const frames = extractBridgeFrames(html);
        if (csr) {
          assert.ok(
            response.ok &&
              html.includes('id="root"') &&
              !frames.length &&
              !html.includes('data-testid="dev-remote"'),
            'CSR Host must serve a shell without provider SSR output',
          );
          return html;
        }
        const providerHTML = ordinary
          ? html
          : frames
              .filter(frame => frame.type === 'html')
              .map(frame => frame.html)
              .join('');
        const compiledIdentity = providerHTML.match(
          /data-build-id="([^"]+)"/,
        )?.[1];
        assert.ok(
          response.ok &&
            html.includes(`Automatic ${mode} development update`) &&
            providerHTML.includes('data-testid="dev-remote"') &&
            providerHTML.includes(`data-ui="${ui}"`) &&
            providerHTML.includes(`data-loader="${loader}"`) &&
            compiledIdentity &&
            (ordinary
              ? !frames.length
              : frames.some(frame => frame.type === 'done')) &&
            !frames.some(frame => frame.type === 'error'),
        );
        assert.equal(
          compiledIdentity,
          `${fixture.providerName}:${selectedManifest.json.metaData.buildInfo.buildVersion}`,
          'SSR executes the Node compilation selected by the manifest',
        );
        return html;
      },
    );

  async function stop() {
    if (stopping) return;
    stopping = true;
    frozenManifest = undefined;
    await heldServiceRequest?.abort().catch(() => {});
    await browser?.close().catch(() => {});
    await closeHttpServer(gateway);
    await stopProcesses(children);
    await Promise.all(
      children.map(({ name, log }) =>
        fs.writeFile(path.join(root, `${name}.log`), log),
      ),
    );
    if (lastSSRHTML !== undefined)
      await fs.writeFile(path.join(root, 'last-ssr.html'), lastSSRHTML);
    await fs.writeFile(
      path.join(root, 'result.json'),
      JSON.stringify(evidence, null, 2),
    );
    await cleanupScenarioWorkspace(root);
  }

  try {
    await new Promise((resolve, reject) => {
      gateway.once('error', reject);
      gateway.listen(ports.manifest, resolve);
    });
    assert.equal(gateway.address().port, ports.manifest);
    const provider = launch('provider');
    const initialManifest = await eventually('producer manifest', () =>
      manifest(),
    );
    await verifyPort(provider, ports.provider);
    const host = launch('host');
    await expectHTTP('v1', 'v1');
    await verifyPort(host, ports.host);
    browser = await launchDevBrowser(root);
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => {
      const message = String(error);
      const expectedCompilationFailure = isExpectedCompileError(message);
      if (!expectedCompilationFailure) errors.push(message);
    });
    page.on('console', message => {
      const expectedCompilationFailure = isExpectedCompileError(message.text());
      if (message.type() === 'error' && !expectedCompilationFailure)
        errors.push(message.text());
    });
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        evidence.navigations.push({ url: request.url(), at: Date.now() });
      if (
        request.method() === 'POST' &&
        request.url().includes('/_modern/mf/service/')
      )
        evidence.serviceRequests.push({
          url: request.url(),
          body: request.postData(),
          at: Date.now(),
        });
    });
    function recordServiceResponse(response, label) {
      if (
        response.request().method() === 'POST' &&
        response.url().includes('/_modern/mf/service/')
      ) {
        if (csr && response.ok()) return;
        evidence.serviceResponses.push({
          page: label,
          url: response.url(),
          status: response.status(),
          at: Date.now(),
        });
      }
    }
    async function installServiceRecorder(target, label) {
      if (!csr) return;
      await target.exposeFunction('__recordServiceResponse', value => {
        const record = { ...value, page: label, at: Date.now() };
        try {
          if (value.body)
            record.frames = value.body
              .trim()
              .split('\n')
              .map(line => JSON.parse(line));
        } catch (error) {
          record.error = String(error);
        }
        evidence.serviceResponses.push(record);
      });
      await target.evaluateOnNewDocument(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const response = await originalFetch(...args);
          if (response.ok && response.url.includes('/_modern/mf/service/')) {
            void response
              .clone()
              .text()
              .then(body =>
                window.__recordServiceResponse({
                  url: response.url,
                  status: response.status,
                  body,
                }),
              )
              .catch(error =>
                window.__recordServiceResponse({
                  url: response.url,
                  status: response.status,
                  error: String(error),
                }),
              );
          }
          return response;
        };
      });
    }
    page.on('response', response => recordServiceResponse(response, 'main'));
    await installServiceRecorder(page, 'main');
    await page.goto(fixture.hostURL, { waitUntil: 'load' });

    async function expectBrowser(
      ui,
      loader,
      color,
      target = page,
      serviceSince = 0,
    ) {
      await target.bringToFront();
      await target.waitForFunction(
        expected => {
          const remote = document.querySelector('[data-testid="dev-remote"]');
          return (
            remote?.getAttribute('data-ui') === expected.ui &&
            remote?.getAttribute('data-loader') === expected.loader &&
            getComputedStyle(remote).color === expected.color &&
            document
              .querySelector('#dev-counter')
              ?.getAttribute('data-hydrated') === 'true'
          );
        },
        { timeout: 90000, polling: 100 },
        { ui, loader, color },
      );
      const identity = await target.$eval(
        '[data-testid="dev-remote"]',
        node => ({
          runtime: node.getAttribute('data-runtime-id'),
          compiled: node
            .querySelector('[data-build-id]')
            .getAttribute('data-build-id'),
        }),
      );
      const selected = await manifest();
      assert.equal(identity.runtime, identity.compiled);
      assert.equal(
        identity.compiled,
        `${fixture.providerName}:${selected.json.metaData.buildInfo.buildVersion}`,
      );
      const before = await target.$eval(
        '#dev-counter',
        node => node.textContent,
      );
      await target.click('#dev-counter');
      await target.waitForFunction(
        previous =>
          document.querySelector('#dev-counter')?.textContent !== previous,
        {},
        before,
      );
      if (csr)
        await eventually(`real Service HTTP HTML ${ui}/${loader}`, () =>
          evidence.serviceResponses.some(response => {
            if (
              response.status !== 200 ||
              response.at < serviceSince ||
              response.page !== (target === page ? 'main' : 'stale-service')
            )
              return false;
            const frames = response.frames || [];
            const html = frames
              .filter(frame => frame.type === 'html')
              .map(frame => frame.html)
              .join('');
            return (
              html.includes('data-testid="dev-remote"') &&
              html.includes(`data-ui="${ui}"`) &&
              html.includes(`data-loader="${loader}"`) &&
              frames.some(frame => frame.type === 'done') &&
              !frames.some(frame => frame.type === 'error')
            );
          }),
        );
    }

    async function stableNavigation(label) {
      const count = evidence.navigations.length;
      await pause(600);
      assert.equal(
        evidence.navigations.length,
        count,
        `${label}: reload loop or duplicate delayed reload`,
      );
    }

    async function edit(
      label,
      values,
      action = () => writeGeneration(root, values),
    ) {
      const before = (await manifest().catch(() => undefined)) || lastManifest;
      const navigations = evidence.navigations.length;
      const started = Date.now();
      await action();
      const current = await eventually(
        `${label}: successful compilation changes manifest`,
        async () => {
          const value = await manifest();
          return (
            value &&
            value.hash !== before.hash &&
            value.json.metaData.buildInfo.buildVersion !==
              before.json.metaData.buildInfo.buildVersion &&
            value
          );
        },
      );
      await expectHTTP(values.ui, values.loader);
      await stableNavigation(`${label}: Node update`);
      assert.equal(
        evidence.navigations.length,
        navigations,
        `${label}: Node readiness reloaded the browser`,
      );
      await page.reload({ waitUntil: 'load' });
      await expectBrowser(
        values.ui,
        values.loader,
        values.color,
        page,
        started,
      );
      assert.equal(evidence.navigations.length, navigations + 1);
      assert.equal(new URL(page.url()).searchParams.has('csr'), false);
      evidence.edits.push({
        label,
        ...values,
        newBuildVersion: current.json.metaData.buildInfo.buildVersion,
      });
    }

    await expectBrowser('v1', 'v1', colors.first);
    assert.ok(initialManifest.json);
    if (!mode.startsWith('service')) {
      await edit('component, CSS and loader change', {
        ui: 'v2',
        loader: 'v2',
        color: colors.css,
      });
    }
    if (mode === 'bridge') {
      const syntaxFile = path.join(
        root,
        'provider/src/routes/remote/version.ts',
      );
      const logStart = provider.log.length;
      const navigationBeforeError = evidence.navigations.length;
      intentionalCompilationFailure = true;
      await fs.writeFile(syntaxFile, 'export const version = ;\n');
      await eventually('producer reports syntax failure', () =>
        /(?:Unexpected token|Expression expected|Expected|Syntax Error|Module build failed|error\s)/i.test(
          provider.log.slice(logStart),
        ),
      );
      await eventually(
        'failed compilation keeps the producer manifest unavailable',
        async () => {
          const response = await fetch(fixture.providerManifestURL, {
            cache: 'no-store',
            signal: AbortSignal.timeout(5000),
          });
          await response.text();
          return (
            response.status === 503 &&
            response.headers.get('cache-control')?.includes('no-store')
          );
        },
        15000,
      );
      await pause(600);
      assert.equal(
        evidence.navigations.length,
        navigationBeforeError,
        'A failed producer compilation reloaded the consumer',
      );
      await edit('compilation error recovery', {
        ui: 'v3',
        loader: 'v3',
        color: colors.first,
      });
      intentionalCompilationFailure = false;
      await edit(
        'rapid saves converge',
        { ui: 'v5', loader: 'v5', color: colors.second },
        async () => {
          await writeGeneration(root, {
            ui: 'v4',
            loader: 'v4',
            color: colors.first,
          });
          await writeGeneration(root, {
            ui: 'v5',
            loader: 'v5',
            color: colors.second,
          });
        },
      );
    }
    if (mode.startsWith('service')) {
      const latePage = await browser.newPage();
      const oldManifest = await manifest();
      const recovery = {
        navigations: [],
        serviceRequests: [],
        oldManifest: oldManifest.hash,
      };
      evidence.serviceRecovery = recovery;
      let awaitingService = true;
      let mismatch;
      let mismatchError;
      let staleBody;
      latePage.on('pageerror', error => errors.push(String(error)));
      latePage.on('console', message => {
        if (message.type() === 'error') errors.push(message.text());
      });
      latePage.on('request', request => {
        if (
          request.method() === 'POST' &&
          request.url().includes('/_modern/mf/service/')
        ) {
          recovery.serviceRequests.push({
            at: Date.now(),
            body: JSON.parse(request.postData()),
          });
        }
        if (
          request.isNavigationRequest() &&
          request.frame() === latePage.mainFrame()
        )
          recovery.navigations.push({
            url: request.url(),
            at: Date.now(),
          });
        if (
          awaitingService &&
          request.method() === 'POST' &&
          request.url().includes('/_modern/mf/service/')
        ) {
          awaitingService = false;
          heldServiceRequest = request;
          staleBody = JSON.parse(request.postData());
          return;
        }
        void request.continue().catch(() => {});
      });
      latePage.on('response', response => {
        recordServiceResponse(response, 'stale-service');
      });
      try {
        await installServiceRecorder(latePage, 'stale-service');
        await latePage.exposeFunction(
          '__recordSelectedServiceResponse',
          value => {
            if (value.error) mismatchError = new Error(value.error);
            else mismatch = value;
            frozenManifest = undefined;
          },
        );
        await latePage.evaluateOnNewDocument(() => {
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await originalFetch(...args);
            if (
              response.status === 200 &&
              response.url.includes('/_modern/mf/service/')
            ) {
              try {
                await window.__recordSelectedServiceResponse({
                  status: response.status,
                  headers: Object.fromEntries(response.headers),
                  body: await response.clone().text(),
                });
              } catch (error) {
                await window.__recordSelectedServiceResponse({
                  error: String(error),
                });
              }
            }
            return response;
          };
        });
        await latePage.setRequestInterception(true);
        await latePage.goto(`${fixture.hostURL}/?late=1`, {
          waitUntil: 'load',
        });
        await latePage.waitForSelector('#dev-toggle');
        await latePage.evaluate(() => history.replaceState(null, '', '/'));
        frozenManifest = oldManifest.text;
        await latePage.click('#dev-toggle');
        await eventually(
          'actual browser Service POST is pending',
          () => heldServiceRequest,
        );
        assert.equal(Object.hasOwn(staleBody, 'buildVersion'), false);
        const navigations = recovery.navigations.length;
        await writeGeneration(root, {
          ui: 'v6',
          loader: 'v6',
          color: colors.first,
        });
        const nextManifest = await eventually(
          'producer compiled behind frozen manifest URL',
          async () => {
            const value = await manifest(true);
            return value && value.hash !== oldManifest.hash && value;
          },
        );
        assert.equal((await manifest()).hash, oldManifest.hash);
        assert.equal(recovery.navigations.length, navigations);
        const pending = heldServiceRequest;
        heldServiceRequest = undefined;
        await pending.continue();
        await eventually(
          'producer serves the current release through the unchanged ingress',
          () => mismatch || mismatchError,
        );
        if (mismatchError) throw mismatchError;
        assert.equal(mismatch.status, 200);
        const selectedFrames = mismatch.body
          .trim()
          .split('\n')
          .map(line => JSON.parse(line));
        const selectedClient = selectedFrames.find(
          frame => frame.type === 'meta',
        ).client;
        assert.equal(
          selectedClient.snapshot.buildVersion,
          nextManifest.json.metaData.buildInfo.buildVersion,
        );
        assert.ok(
          selectedFrames
            .filter(frame => frame.type === 'html')
            .map(frame => frame.html)
            .join('')
            .includes('data-ui="v6"'),
        );
        await expectBrowser('v6', 'v6', colors.first, latePage);
        assert.equal(mismatch.headers['cache-control'], 'no-store');
        await expectHTTP('v6', 'v6');
        await pause(500);
        assert.equal(recovery.navigations.length, navigations);
        assert.equal(
          recovery.serviceRequests.filter(
            request =>
              request.body.request.instanceId === staleBody.request.instanceId,
          ).length,
          1,
        );
        await latePage.reload({ waitUntil: 'load' });
        await expectBrowser('v6', 'v6', colors.first, latePage);
        assert.equal(new URL(latePage.url()).searchParams.has('csr'), false);
        const settled = recovery.navigations.length;
        await pause(800);
        assert.equal(recovery.navigations.length, settled);
        assert.equal(settled - navigations, 1);
        assert.equal(recovery.serviceRequests.length, csr ? 2 : 1);
        assert.equal(evidence.navigations.length, 1);
        await page.reload({ waitUntil: 'load' });
        await expectBrowser('v6', 'v6', colors.first);
        await stableNavigation('Service recovery');
      } finally {
        frozenManifest = undefined;
        await heldServiceRequest?.abort().catch(() => {});
        heldServiceRequest = undefined;
        await latePage.close();
      }
    }
    assert.deepEqual(errors, [], 'Unexpected browser execution errors');
    evidence.passed = true;
  } catch (error) {
    evidence.failure = String(error.stack || error);
    for (const { name, log } of children)
      console.error(`[${name}]\n${log.slice(-16000)}`);
    throw error;
  } finally {
    await stop();
  }
}
