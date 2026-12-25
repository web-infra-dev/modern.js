import { describeLab } from './fixture';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Existing Modern SSRLiveReload may emit a script warning during dev client-only mounting.
const DEV_LIVE_RELOAD_SCRIPT_WARNING =
  'Encountered a script tag while rendering React component. Scripts inside React components are never executed when rendering on the client. Consider using template tag instead (https://developer.mozilla.org/en-US/docs/Web/HTML/Element/template).';

function expectConsole(errors: string[], mode: string) {
  expect(
    mode === 'dev'
      ? errors.filter(message => message !== DEV_LIVE_RELOAD_SCRIPT_WARNING)
      : errors,
  ).toEqual([]);
}

function bridgeFrames(html: string) {
  return [
    ...html.matchAll(
      /window\.__MF_BRIDGE_SSR__\.accept\.apply\(window\.__MF_BRIDGE_SSR__,(\[[\s\S]*?\])\)<\/script>/g,
    ),
  ].map(
    match => JSON.parse(match[1]) as [string, { type: string; html?: string }],
  );
}

const inputs = [
  {
    source: 'current',
    name: 'CurrentWeather',
    route: 'current',
    content: 'Mostly sunny',
  },
  {
    source: 'loader',
    name: 'WeatherForecast',
    route: 'forecast',
    content: 'Your next five days',
  },
  {
    source: 'preloaded',
    name: 'AirQuality',
    route: 'air',
    content: 'Fresh air, open windows',
  },
] as const;

for (const api of ['factory', 'declarative'] as const) {
  describeLab(
    `Weather Bridge ${api}`,
    getContext => {
      it('first resolves distinct exports in a fresh service process, with compiled dependency evidence', async () => {
        const { lab, workspace } = getContext();
        const evaluations = () =>
          [
            ...(lab.logs.get('host-v1') || '').matchAll(
              /\[BRIDGE_EVALUATED:(export|page):(\w+)\]/g,
            ),
          ].map(match => `${match[1]}:${match[2]}`);
        expect(evaluations()).not.toContain('export:CurrentWeather');
        expect(evaluations()).not.toContain('export:WeatherForecast');
        const get = async (only: string) => {
          const response = await fetch(
            `${lab.url}/bridge-inputs?api=${api}&only=${only}`,
          );
          expect(response.status).toBe(200);
          const body = await response.text();
          const frames = bridgeFrames(body);
          expect(frames.some(([, frame]) => frame.type === 'error')).toBe(
            false,
          );
          expect(body).not.toContain('BRIDGE_NO_SSR_LOADER_CALLED');
          return frames;
        };
        expect(await get('none')).toEqual([]);
        expect(evaluations()).toEqual(['export:AirQuality']);
        expect(lab.weatherRequests).toEqual([]);
        for (const source of ['preloaded', 'current', 'loader']) {
          const input = inputs.find(input => input.source === source)!;
          const before = evaluations();
          if (source !== 'preloaded') {
            expect(before).not.toContain(`export:${input.name}`);
          }
          expect(before).not.toContain(`page:${input.name}`);
          const frames = await get(source);
          const html = frames
            .filter(([, frame]) => frame.type === 'html')
            .map(([, frame]) => frame.html)
            .join('');
          expect(html).toContain(input.content);
          expect(html).toContain(`data-testid="weather-${input.route}"`);
          expect(html).toContain('10:30 CST');
          expect(html).not.toContain('data-testid="scope-root"');
          expect(html).not.toContain('Root loader retained');
          for (const other of inputs.filter(other => other !== input)) {
            expect(html).not.toContain(`data-testid="weather-${other.route}"`);
          }
          expect(
            frames.filter(([, frame]) => frame.type === 'ready'),
          ).toHaveLength(1);
          expect(
            frames.filter(([, frame]) => frame.type === 'done'),
          ).toHaveLength(1);
          expect(frames.some(([, frame]) => frame.type === 'data')).toBe(false);
          expect(
            evaluations().filter(item => item === `export:${input.name}`),
          ).toHaveLength(1);
          expect(
            evaluations().filter(item => item === `page:${input.name}`),
          ).toHaveLength(1);
          if (source !== 'loader') {
            expect(evaluations()).not.toContain('export:WeatherForecast');
            expect(evaluations()).not.toContain('page:WeatherForecast');
          }
        }
        expect(lab.weatherRequests).toEqual(['air', 'current', 'forecast']);
        const browserGraphs = (await (
          await fetch(
            `http://localhost:${lab.ports.provider}/static/route-scope-graph.json`,
          )
        ).json()) as Record<string, string[]>;
        const serverGraphs = JSON.parse(
          await readFile(
            path.join(
              workspace,
              'provider/dist/bundles/static/route-scope-graph.json',
            ),
            'utf8',
          ),
        ) as Record<string, string[]>;
        for (const graphs of [browserGraphs, serverGraphs])
          for (const input of inputs) {
            const graph = graphs[input.name].join('\n').replaceAll('\\', '/');
            expect(graph).toContain(
              `/src/routes/weather/${input.route}/page.tsx`,
            );
            expect(graph).not.toContain('/src/routes/__applications/');
            for (const other of inputs.filter(other => other !== input)) {
              expect(graph).not.toContain(
                `/src/routes/weather/${other.route}/page.tsx`,
              );
              expect(graph).not.toContain(`/src/exports/${other.name}App.tsx`);
            }
          }
        const browserHost = (await (
          await fetch(`${lab.url}/static/bridge-input-graph.json`)
        ).json()) as {
          roots: string[];
          reachable: string[];
          remotes: { id: string; issuers: string[] }[];
        };
        const serverHost = JSON.parse(
          await readFile(
            path.join(
              workspace,
              'host/dist/bundles/static/bridge-input-graph.json',
            ),
            'utf8',
          ),
        ) as typeof browserHost;
        for (const host of [browserHost, serverHost]) {
          expect(host.roots).toHaveLength(1);
          expect(host.reachable.join('\n')).toContain('AirQualityApp');
          expect(host.reachable.join('\n')).not.toContain('CurrentWeatherApp');
          expect(host.reachable.join('\n')).not.toContain('WeatherForecastApp');
          expect(
            host.remotes.some(remote =>
              /CurrentWeatherApp|WeatherForecastApp/.test(remote.id),
            ),
          ).toBe(false);
          expect(
            host.remotes.some(remote => remote.id.includes('AirQualityApp')),
          ).toBe(true);
        }
      });

      it('returns three weather applications and SSR frames, while noSSR stays client-only', async () => {
        const { lab } = getContext();
        const body = await (
          await fetch(`${lab.url}/bridge-inputs?api=${api}`)
        ).text();
        const frames = bridgeFrames(body);
        const html = frames
          .filter(([, frame]) => frame.type === 'html')
          .map(([, frame]) => frame.html)
          .join('');
        for (const input of inputs) expect(html).toContain(input.content);
        expect(
          frames.filter(([, frame]) => frame.type === 'done'),
        ).toHaveLength(3);
        expect(
          frames.filter(([, frame]) => frame.type === 'ready'),
        ).toHaveLength(3);
        expect(frames.some(([, frame]) => frame.type === 'error')).toBe(false);
        expect(body).toContain('bridge-client-placeholder');
        expect(html).not.toContain('Travel air quality');
        expect(body).not.toContain('BRIDGE_NO_SSR_LOADER_CALLED');
      });

      it('keeps visible server DOM, restored data, Root, Router and state through hydration and props updates', async () => {
        const { lab, page, consoleErrors, mode } = getContext();
        const start = lab.weatherRequests.length;
        const browserLoaders: string[] = [];
        page.on('request', request => {
          if (new URL(request.url()).searchParams.has('__loader'))
            browserLoaders.push(request.url());
        });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        await page.setRequestInterception(true);
        page.on('request', async request => {
          if (
            /^\/static\/js\/index(?:\.[\w]+)?\.js$/.test(
              new URL(request.url()).pathname,
            )
          )
            await gate;
          if (!request.isInterceptResolutionHandled()) await request.continue();
        });
        const navigation = page.goto(`${lab.url}/bridge-inputs?api=${api}`, {
          waitUntil: 'domcontentloaded',
        });
        const roots =
          '[data-testid^="bridge-input-"] [data-testid="weather-root"]';
        const serverElements = [
          roots,
          ...inputs.map(
            input =>
              `[data-testid="bridge-input-${input.source}"] [data-testid="weather-${input.route}"]`,
          ),
        ].join(', ');
        try {
          await page.waitForFunction(() =>
            ['current', 'forecast', 'air'].every(kind =>
              document.querySelector(`[data-testid="weather-${kind}"]`),
            ),
          );
          expect(
            await page.evaluate(
              () => document.documentElement.dataset.bridgeHostReady,
            ),
          ).toBeUndefined();
          expect(
            await page.evaluate(
              () => (window as any).__bridgeEvaluations || [],
            ),
          ).toEqual([]);
          expect(
            await page.$$eval(`${roots} [data-testid="weather-save"]`, nodes =>
              nodes.every(node => (node as HTMLButtonElement).disabled),
            ),
          ).toBe(true);
          expect(
            await page.$(
              '[data-testid="bridge-client-only"] [data-testid="weather-air"]',
            ),
          ).toBeNull();
          await page.evaluate(selector => {
            (window as any).__bridgeServerNodes = [
              ...document.querySelectorAll(selector),
            ];
          }, serverElements);
          expect(
            await page.$eval(
              '[data-testid="weather-current"]',
              node => node.getBoundingClientRect().height > 0,
            ),
          ).toBe(true);
          expect(lab.weatherRequests.slice(start).sort()).toEqual([
            'air',
            'current',
            'forecast',
          ]);
          release();
          await navigation;
          await page.waitForSelector('html[data-bridge-host-ready="true"]');
          await page.waitForFunction(
            selector =>
              [...document.querySelectorAll(selector)].every(
                node => (node as HTMLElement).dataset.ready === 'true',
              ),
            {},
            roots,
          );
          await page.waitForSelector(
            '[data-testid="bridge-client-only"] [data-testid="weather-air"]',
          );
          const expectedEvaluations = inputs
            .flatMap(input => [`export:${input.name}`, `page:${input.name}`])
            .sort();
          await page.waitForFunction(
            expected =>
              expected.every(value =>
                (window as any).__bridgeEvaluations?.includes(value),
              ),
            {},
            expectedEvaluations,
          );
          expect(
            await page.evaluate(() =>
              (window as any).__bridgeEvaluations.slice().sort(),
            ),
          ).toEqual(expectedEvaluations);
          expect(lab.weatherRequests.slice(start).sort()).toEqual([
            'air',
            'air',
            'current',
            'forecast',
          ]);
          expect(browserLoaders).toHaveLength(1);
          const current = '[data-testid="bridge-input-current"]';
          const forecast = '[data-testid="bridge-input-loader"]';
          await page.click(`${current} [data-testid="weather-save"]`);
          await page.click(`${current} [data-testid="weather-unit"]`);
          await page.click(`${forecast} [data-testid="weather-day-2"]`);
          await page.waitForFunction(() =>
            document
              .querySelector('[data-testid="weather-day-detail"]')
              ?.textContent?.includes('Wed · Light rain'),
          );
          const hostUrl = page.url();
          await page.click('[data-testid="bridge-rename"]');
          await page.waitForFunction(
            selector =>
              [
                ...document.querySelectorAll(
                  `${selector} [data-testid="weather-location"]`,
                ),
              ].every(node => node.textContent?.includes('West Lake')),
            {},
            roots,
          );
          expect(
            await page.$eval(`${current} [data-testid="weather-save"]`, node =>
              node.getAttribute('aria-pressed'),
            ),
          ).toBe('true');
          expect(
            await page.$eval(`${current} [data-testid="weather-unit"]`, node =>
              node.getAttribute('aria-pressed'),
            ),
          ).toBe('true');
          expect(
            await page.$eval(
              `${forecast} [data-testid="weather-day-2"]`,
              node => node.getAttribute('aria-pressed'),
            ),
          ).toBe('true');
          expect(page.url()).toBe(hostUrl);
          expect(
            await page.evaluate(
              selector =>
                (window as any).__bridgeServerNodes.every(
                  (node: Element, index: number) =>
                    node === document.querySelectorAll(selector)[index],
                ),
              serverElements,
            ),
          ).toBe(true);
          expect(new URL(page.url()).searchParams.has('csr')).toBe(false);
          expectConsole(consoleErrors, mode);
        } finally {
          release();
          await navigation;
        }
      });

      it('isolates repeated mounts and destroys state only for disconnected panels', async () => {
        const { lab, page, consoleErrors, mode } = getContext();
        await page.goto(`${lab.url}/bridge-inputs?api=${api}`, {
          waitUntil: 'networkidle0',
        });
        await page.click('.weather-board-info summary');
        const primary = '[data-testid="bridge-input-preloaded"]';
        const travel = '[data-testid="bridge-client-only"]';
        await page.waitForSelector(`${travel} [data-ready="true"]`);
        await page.click(`${primary} [data-testid="weather-save"]`);
        await page.click(`${primary} [data-testid="weather-air-details"]`);
        expect(
          await page.$(`${travel} [data-testid="weather-pollutants"]`),
        ).toBeNull();
        expect(
          await page.$eval(`${travel} [data-testid="weather-save"]`, node =>
            node.getAttribute('aria-pressed'),
          ),
        ).toBe('false');
        await page.click(`${travel} [data-testid="weather-save"]`);
        await page.evaluate(() => {
          (window as any).__travelNode = document.querySelector(
            '[data-testid="bridge-client-only"] [data-testid="weather-root"]',
          );
          (window as any).__primaryNode = document.querySelector(
            '[data-testid="bridge-input-preloaded"] [data-testid="weather-root"]',
          );
        });
        await page.click('[data-testid="bridge-toggle"]');
        await page.waitForFunction(
          () =>
            !document.querySelector(
              '[data-testid="bridge-input-preloaded"] [data-testid="weather-root"]',
            ),
        );
        await page.click('[data-testid="bridge-toggle"]');
        await page.waitForSelector(`${primary} [data-ready="true"]`);
        expect(
          await page.$eval(`${primary} [data-testid="weather-save"]`, node =>
            node.getAttribute('aria-pressed'),
          ),
        ).toBe('false');
        expect(
          await page.$(`${primary} [data-testid="weather-pollutants"]`),
        ).toBeNull();
        expect(
          await page.$eval(`${travel} [data-testid="weather-save"]`, node =>
            node.getAttribute('aria-pressed'),
          ),
        ).toBe('true');
        expect(
          await page.evaluate(
            () =>
              (window as any).__travelNode ===
              document.querySelector(
                '[data-testid="bridge-client-only"] [data-testid="weather-root"]',
              ),
          ),
        ).toBe(true);
        expect(
          await page.evaluate(() => (window as any).__primaryNode.isConnected),
        ).toBe(false);
        expectConsole(consoleErrors, mode);
      });

      if (api === 'factory') {
        it('serves the producer application independently and navigates within standalone routes', async () => {
          const { lab, page } = getContext();
          await page.goto(
            `http://localhost:${lab.ports.provider}/weather-application/forecast/wed`,
            { waitUntil: 'networkidle0' },
          );
          await page.waitForSelector(
            '[data-testid="weather-detail"][data-day="wed"]',
          );
          expect(
            await page.$eval(
              '[data-testid="outlook-resolved"]',
              node => node.textContent,
            ),
          ).toContain('umbrella');
          await page.click(
            'nav[aria-label="Weather pages"] a[href$="/overview"]',
          );
          await page.waitForSelector('[data-testid="weather-overview"]');
        });

        it('navigates, filters, saves and retains selections through host history and props changes', async () => {
          const { lab, page, click } = getContext();
          await page.goto(`${lab.url}/bridge-ssr`, {
            waitUntil: 'networkidle0',
          });
          await click('weather-save');
          await page.click('.hours button:nth-child(3)');
          await page.$eval(
            'input[aria-label="Adjust wind direction"]',
            node => {
              const input = node as HTMLInputElement;
              Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                'value',
              )!.set!.call(input, '120');
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
            },
          );
          await page.click(
            'nav[aria-label="Weather pages"] a[href$="/forecast"]',
          );
          await page.waitForSelector('[data-testid="weather-forecast"]');
          expect(new URL(page.url()).pathname).toBe('/bridge-ssr/forecast');
          await page.select('select[aria-label="Filter forecast"]', 'showers');
          expect(await page.$('[data-testid="forecast-today"]')).toBeNull();
          await click('forecast-wed');
          await page.waitForSelector('[data-testid="outlook-resolved"]');
          expect(new URL(page.url()).pathname).toBe('/bridge-ssr/forecast/wed');
          expect(
            await page.$eval('.hours button:nth-child(3)', node =>
              node.getAttribute('aria-pressed'),
            ),
          ).toBe('true');
          expect(
            await page.$eval(
              '[data-testid="wind-angle"]',
              node => node.textContent,
            ),
          ).toBe('120°');
          await click('save-day');
          await page.click(
            'nav[aria-label="Weather pages"] a[href$="/favorites"]',
          );
          await page.waitForSelector('[data-testid="weather-favorites"]');
          expect(
            await page.$eval(
              '[data-testid="weather-favorites"]',
              node => node.textContent,
            ),
          ).toContain('Wed');
          expect(
            await page.$eval(
              '[data-testid="favorite-count"]',
              node => node.textContent,
            ),
          ).toBe('2');
          await page.goBack();
          await page.waitForSelector('[data-testid="weather-detail"]');
          expect(
            await page.$eval('[data-testid="save-day"]', node =>
              node.getAttribute('aria-pressed'),
            ),
          ).toBe('true');
          await page.goBack();
          await page.waitForSelector('[data-testid="weather-forecast"]');
          expect(
            await page.$eval(
              'select',
              node => (node as HTMLSelectElement).value,
            ),
          ).toBe('showers');
          await page.goForward();
          await page.waitForSelector('[data-testid="weather-detail"]');
          await page.click('.weather-host-controls summary');
          await click('application-rename');
          await page.waitForFunction(() =>
            document
              .querySelector('[data-testid="weather-detail"] h2')
              ?.textContent?.includes('West Lake'),
          );
          expect(
            await page.$eval(
              '[data-testid="favorite-count"]',
              node => node.textContent,
            ),
          ).toBe('2');
        });

        it('renders styled deep-link SSR before host JavaScript and hydrates the same DOM without re-fetching', async () => {
          const { lab, page } = getContext();
          const probe = `weather-ssr-${Date.now()}`;
          const browserLoaders: string[] = [];
          let release!: () => void;
          const gate = new Promise<void>(resolve => {
            release = resolve;
          });
          await page.setRequestInterception(true);
          page.on('request', async request => {
            const url = new URL(request.url());
            if (url.searchParams.has('__loader'))
              browserLoaders.push(request.url());
            if (
              /^\/static\/js\/index(?:\.[\w]+)?\.js$/.test(url.pathname) &&
              url.port === String(lab.ports.host)
            )
              await gate;
            if (!request.isInterceptResolutionHandled())
              await request.continue();
          });
          const navigation = page.goto(
            `${lab.url}/bridge-ssr/forecast/wed?probe=${probe}`,
            { waitUntil: 'domcontentloaded' },
          );
          try {
            await page.waitForSelector('[data-testid="outlook-resolved"]');
            expect(
              await page.$eval(
                '.hours button',
                node => (node as HTMLButtonElement).disabled,
              ),
            ).toBe(true);
            expect(
              await page.$eval(
                '.weather-card',
                node => getComputedStyle(node).borderRadius,
              ),
            ).toBe('15px');
            await page.evaluate(() => {
              (window as any).__weatherServerNodes = [
                ...document.querySelectorAll(
                  '[data-testid="weather-application"], [data-testid="weather-detail"], [data-testid="outlook-resolved"]',
                ),
              ];
            });
            release();
            await navigation;
            await page.waitForSelector('.hours button:not(:disabled)');
            expect(
              await page.evaluate(() =>
                (window as any).__weatherServerNodes.every(
                  (node: Element) => node.isConnected,
                ),
              ),
            ).toBe(true);
            expect(browserLoaders).toEqual([]);
            expect(
              lab.bridgeRequests.filter(item => item.probe === probe),
            ).toHaveLength(1);
          } finally {
            release();
            await navigation;
          }
        });

        it('keeps detail controls interactive during a real deferred request, then recovers a failed request', async () => {
          const { lab, page, click } = getContext();
          const probe = `weather-pending-${Date.now()}`;
          const navigation = page.goto(
            `${lab.url}/bridge-ssr/forecast/today?probe=${probe}&hold=1`,
            { waitUntil: 'domcontentloaded' },
          );
          try {
            await page.waitForSelector('[data-testid="outlook-pending"]');
            await page.waitForSelector('.hours button:not(:disabled)');
            await click('save-day');
            await page.click('.hours button:nth-child(2)');
            expect(
              await page.$eval(
                '[data-testid="favorite-count"]',
                node => node.textContent,
              ),
            ).toBe('1');
            expect(
              lab.bridgeRequests.filter(item => item.probe === probe),
            ).toEqual([{ probe, completed: false, aborted: false }]);
            lab.releaseBridge(probe);
            await navigation;
            await page.waitForSelector('[data-testid="outlook-resolved"]');
            expect(
              await page.$eval('.hours button:nth-child(2)', node =>
                node.getAttribute('aria-pressed'),
              ),
            ).toBe('true');
            await page.click('.weather-app-service summary');
            await click('outlook-fail');
            await page.waitForSelector('[data-testid="outlook-error"]');
            await click('outlook-retry');
            await page.waitForSelector('[data-testid="outlook-resolved"]');
            expect(
              lab.bridgeRequests.filter(item => item.probe === probe),
            ).toHaveLength(3);
            expect(
              await page.$eval('[data-testid="save-day"]', node =>
                node.getAttribute('aria-pressed'),
              ),
            ).toBe('true');
          } finally {
            lab.releaseBridge(probe);
            await navigation;
          }
        });

        it('cancels an initially streamed outlook when its hydrated page is left', async () => {
          const { lab, page, click } = getContext();
          const probe = `weather-ssr-cancel-${Date.now()}`;
          const navigation = page.goto(
            `${lab.url}/bridge-ssr/forecast/today?probe=${probe}&hold=1`,
            { waitUntil: 'domcontentloaded' },
          );
          try {
            await page.waitForSelector('[data-testid="outlook-pending"]');
            await page.waitForSelector('.hours button:not(:disabled)');
            await click('save-day');
            await page.click(
              'nav[aria-label="Weather pages"] a[href$="/favorites"]',
            );
            await page.waitForSelector('[data-testid="weather-favorites"]');
            await expect
              .poll(
                () =>
                  lab.bridgeRequests.find(item => item.probe === probe)
                    ?.aborted,
                { timeout: 5000 },
              )
              .toBe(true);
            lab.releaseBridge(probe);
            await navigation;
            expect(await page.$('[data-testid="outlook-resolved"]')).toBeNull();
            expect(
              await page.$eval(
                '[data-testid="favorite-count"]',
                node => node.textContent,
              ),
            ).toBe('1');
          } finally {
            lab.releaseBridge(probe);
            await navigation;
          }
        });

        it('cancels pending data on navigation and unmount, then starts a fresh request on remount', async () => {
          const { lab, page, click } = getContext();
          const probe = `weather-cancel-${Date.now()}`;
          await page.goto(
            `${lab.url}/bridge-ssr/forecast/today?probe=${probe}`,
            {
              waitUntil: 'networkidle0',
            },
          );
          await page.click('.weather-app-service summary');
          await click('outlook-slow');
          await page.waitForSelector('[data-testid="outlook-pending"]');
          await expect
            .poll(() => lab.bridgeRequests.filter(item => item.probe === probe))
            .toHaveLength(2);
          await page.click(
            'nav[aria-label="Weather pages"] a[href$="/favorites"]',
          );
          await page.waitForSelector('[data-testid="weather-favorites"]');
          await expect
            .poll(
              () =>
                lab.bridgeRequests.filter(item => item.probe === probe).at(-1)
                  ?.aborted,
            )
            .toBe(true);
          expect(await page.$('[data-testid="outlook-resolved"]')).toBeNull();

          await page.click(
            'nav[aria-label="Weather pages"] a[href$="/overview"]',
          );
          await page.waitForSelector('[data-testid="weather-overview"]');
          await click('weather-save');
          await click('forecast-today');
          await page.waitForSelector('[data-testid="outlook-resolved"]');
          await page.click('.weather-app-service summary');
          const start = lab.bridgeRequests.length;
          await click('outlook-slow');
          await page.waitForSelector('[data-testid="outlook-pending"]');
          await expect.poll(() => lab.bridgeRequests.length).toBe(start + 1);
          await page.click('.weather-host-controls summary');
          await click('application-toggle');
          expect(
            await page.$('[data-testid="weather-application"]'),
          ).toBeNull();
          await expect
            .poll(() => lab.bridgeRequests[start]?.aborted)
            .toBe(true);
          await click('application-toggle');
          await page.waitForSelector('[data-testid="outlook-resolved"]');
          expect(lab.bridgeRequests[start]).toMatchObject({
            aborted: true,
            completed: false,
          });
          expect(lab.bridgeRequests[start + 1]).toMatchObject({
            aborted: false,
            completed: true,
          });
          expect(
            await page.$eval(
              '[data-testid="favorite-count"]',
              node => node.textContent,
            ),
          ).toBe('0');
        });

        it('delivers old deferred Bridge frames after remount without changing the new instance', async () => {
          const { lab, page, click } = getContext();
          const probe = `weather-late-${crypto.randomUUID()}`;
          const markerA = `${probe}-A`;
          const markerB = `${probe}-B`;
          const route = `/bridge-ssr/forecast/today?probe=${probe}&hold=1`;
          const gate = lab.gateDocument(route);
          const clearResults = lab.queueBridgeResults(probe, [
            markerA,
            markerB,
          ]);
          const navigation = page.goto(`${lab.url}${route}`, {
            waitUntil: 'domcontentloaded',
          });
          void navigation.catch(() => {});
          try {
            await page.waitForSelector('[data-testid="outlook-pending"]');
            await page.waitForSelector('.hours button:not(:disabled)');
            expect(
              lab.bridgeRequests.filter(item => item.probe === probe),
            ).toEqual([
              { probe, marker: markerA, completed: false, aborted: false },
            ]);
            const instanceA = await page.evaluate(() => {
              const runtime = (window as any).__MF_BRIDGE_SSR__;
              const node = document.querySelector(
                '[data-testid="weather-application"]',
              )!;
              (window as any).__weatherVisitA = node;
              (window as any).__weatherLateFrames = [];
              const original = runtime.accept;
              runtime.accept = function (
                id: string,
                frame: { type: string; value?: unknown },
              ) {
                const result = original.call(this, id, frame);
                (window as any).__weatherLateFrames.push({ id, frame });
                return result;
              };
              (window as any).__restoreWeatherReceiver = () => {
                runtime.accept = original;
              };
              return node.closest('[data-mf-bridge-ssr]')!.id;
            });
            expect(instanceA).not.toBe('');

            gate.hold();
            lab.releaseBridge(probe);
            await expect.poll(() => gate.ended).toBe(true);
            const tail = gate.buffered;
            const frames = [
              ...tail.matchAll(
                /window\.__MF_BRIDGE_SSR__\.accept\.apply\(window\.__MF_BRIDGE_SSR__,(\[[\s\S]*?\])\)<\/script>/g,
              ),
            ].map(
              match =>
                JSON.parse(match[1]) as [
                  string,
                  { type: string; value?: unknown },
                ],
            );
            const updateA = frames.find(
              ([id, frame]) =>
                id === instanceA &&
                frame.type === 'update' &&
                JSON.stringify(frame.value).includes(markerA),
            );
            expect(updateA).toBeDefined();
            expect(
              frames.some(
                ([id, frame]) => id === instanceA && frame.type === 'done',
              ),
            ).toBe(true);
            expect(
              lab.bridgeRequests.filter(item => item.probe === probe),
            ).toEqual([
              { probe, marker: markerA, completed: true, aborted: false },
            ]);
            expect(await page.$('[data-testid="outlook-resolved"]')).toBeNull();
            expect(
              await page.evaluate(() => (window as any).__weatherLateFrames),
            ).toEqual([]);

            await page.click('.weather-host-controls summary');
            await click('application-toggle');
            expect(
              await page.$('[data-testid="weather-application"]'),
            ).toBeNull();
            await click('application-toggle');
            await page.waitForFunction(
              marker =>
                document
                  .querySelector('[data-testid="outlook-resolved"]')
                  ?.textContent?.includes(marker),
              {},
              markerB,
            );
            await page.waitForSelector('.hours button:not(:disabled)');
            await click('save-day');
            await page.click('.hours button:nth-child(3)');
            await page.evaluate(() => {
              (window as any).__weatherVisitB = [
                '[data-testid="weather-application"]',
                '[data-testid="weather-detail"]',
                '[data-testid="outlook-resolved"]',
                '.hours button:nth-child(3)',
              ].map(selector => ({
                selector,
                node: document.querySelector(selector),
              }));
            });
            expect(
              await page.evaluate(
                () => (window as any).__weatherVisitA.isConnected,
              ),
            ).toBe(false);
            expect(
              lab.bridgeRequests.filter(item => item.probe === probe),
            ).toEqual([
              { probe, marker: markerA, completed: true, aborted: false },
              { probe, marker: markerB, completed: true, aborted: false },
            ]);
            expect(
              await page.evaluate(() => (window as any).__weatherLateFrames),
            ).toEqual([]);

            gate.release();
            const response = await navigation;
            expect(response?.status()).toBe(200);
            expect(response?.request().failure()).toBeNull();
            await page.waitForFunction(
              ({ id, marker }) => {
                const frames = (window as any).__weatherLateFrames;
                return (
                  frames.some(
                    (event: any) =>
                      event.id === id &&
                      event.frame.type === 'update' &&
                      JSON.stringify(event.frame.value).includes(marker),
                  ) &&
                  frames.some(
                    (event: any) =>
                      event.id === id && event.frame.type === 'done',
                  )
                );
              },
              {},
              { id: instanceA, marker: markerA },
            );
            const arrived = await page.evaluate(
              () => (window as any).__weatherLateFrames,
            );
            expect(arrived).toContainEqual({
              id: updateA![0],
              frame: updateA![1],
            });
            await page.evaluate(
              () =>
                new Promise<void>(resolve =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve()),
                  ),
                ),
            );
            expect(
              await page.$eval(
                '[data-testid="outlook-resolved"]',
                node => node.textContent,
              ),
            ).toContain(markerB);
            expect(
              await page.$eval(
                '[data-testid="weather-application"]',
                node => node.textContent,
              ),
            ).not.toContain(markerA);
            expect(
              await page.evaluate(() =>
                (window as any).__weatherVisitB.every(
                  ({ selector, node }: { selector: string; node: Element }) =>
                    node.isConnected &&
                    node === document.querySelector(selector),
                ),
              ),
            ).toBe(true);
            expect(
              await page.$eval(
                '[data-testid="favorite-count"]',
                node => node.textContent,
              ),
            ).toBe('1');
            expect(
              await page.$eval('[data-testid="save-day"]', node =>
                node.getAttribute('aria-pressed'),
              ),
            ).toBe('true');
            expect(
              await page.$eval('.hours button:nth-child(3)', node =>
                node.getAttribute('aria-pressed'),
              ),
            ).toBe('true');
            await page.click('.hours button:nth-child(4)');
            expect(
              await page.$eval('.hours button:nth-child(4)', node =>
                node.getAttribute('aria-pressed'),
              ),
            ).toBe('true');
            expect(new URL(page.url()).searchParams.has('csr')).toBe(false);
          } finally {
            lab.releaseBridge(probe);
            gate.release();
            clearResults();
            try {
              await navigation;
            } finally {
              gate.dispose();
              if (!page.isClosed())
                await page.evaluate(() =>
                  (window as any).__restoreWeatherReceiver?.(),
                );
            }
          }
        });
      }
    },
    { bridgeInputEvidence: true, nested: false },
  );
}
