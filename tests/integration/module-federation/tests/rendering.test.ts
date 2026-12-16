import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describeLab } from './fixture';

const weather = 'weather?render=ssr&data=local';
const bridgeRoute = 'weather?scenario=bridge';

describeLab(
  'Weather rendering, replacement and Bridge components',
  getContext => {
    it('renders a Modern weather remote in HTML, hydrates it and loads remote CSS and images', async () => {
      const { lab, page, visit, click, text } = getContext();
      const html = await (await fetch(`${lab.url}/${weather}`)).text();
      expect(html).toContain('Hangzhou');
      expect(html).toContain('Partly cloudy');
      await visit(weather, 'weather-current');
      await click('weather-save');
      expect(await text('weather-save')).toContain('Station saved');
      await page.waitForFunction(
        () =>
          (
            document.querySelector(
              '[data-testid="weather-station-icon"]',
            ) as HTMLImageElement
          )?.naturalWidth > 0,
      );
      const image = await page.$eval(
        '[data-testid="weather-station-icon"]',
        el => ({
          port: new URL((el as HTMLImageElement).src).port,
          width: getComputedStyle(el).width,
        }),
      );
      expect(image.port).toBe(String(lab.ports.provider));
      expect(image.width).toBe('14px');
    });

    it('renders dynamically registered Rslib hourly weather in HTML and hydrates it', async () => {
      const { lab, page, visit } = getContext();
      expect(await (await fetch(`${lab.url}/${weather}`)).text()).toContain(
        'Hourly forecast',
      );
      await visit(weather, 'weather-hourly');
      await page.waitForSelector(
        '[data-testid="weather-hourly"] button:not(:disabled)',
      );
      await page.click('[data-testid="weather-hourly"] button:nth-child(3)');
      expect(
        await page.$eval(
          '[data-testid="weather-hourly"] button:nth-child(3)',
          el => el.getAttribute('aria-pressed'),
        ),
      ).toBe('true');
      expect(
        await page.$eval('.hourly-weather .card-caption', el => el.textContent),
      ).toContain('16:00 · 28°');
    });

    it('renders daily weather through an independent nested Modern build', async () => {
      const { lab, page, visit } = getContext();
      expect(await (await fetch(`${lab.url}/${weather}`)).text()).toContain(
        '5-day forecast',
      );
      await visit(weather, 'weather-days');
      expect(
        await page.$$('[data-testid="weather-days"] .day-row'),
      ).toHaveLength(5);
      expect(
        await page.$(
          '[data-lab-remote="nested/WeatherDays"] [data-lab-remote="provider/WeatherDays"]',
        ),
      ).not.toBeNull();
    });

    it('hydrates a dynamically nested Rslib wind remote and preserves local state', async () => {
      const { lab, page, visit, text } = getContext();
      expect(await (await fetch(`${lab.url}/${weather}`)).text()).toContain(
        'Wind flow simulation',
      );
      await visit(weather, 'weather-wind');
      await page.waitForSelector(
        '[aria-label="Adjust wind direction"]:not(:disabled)',
      );
      await page.$eval('[aria-label="Adjust wind direction"]', el => {
        const input = el as HTMLInputElement;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, '180');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="wind-angle"]')?.textContent ===
          '180°',
      );
      expect(await text('wind-angle')).toBe('180°');
      expect(
        await page.$(
          '[data-lab-remote="nested/WeatherWind"] [data-lab-remote="dynamic/WeatherWind"]',
        ),
      ).not.toBeNull();
    });

    it('removes the legacy demo routes instead of exposing a second application shell', async () => {
      const { lab } = getContext();
      for (const route of [
        'static',
        'dynamic',
        'nested',
        'dynamic-nested',
        'csr',
        'recovery',
        'lifecycle',
        'replace',
        'unified',
        'compare',
        'compare-data',
      ]) {
        expect((await fetch(`${lab.url}/${route}`)).status, route).toBe(404);
      }
    });

    it('serves custom manifest paths and all referenced server entry files', async () => {
      const { lab } = getContext();
      const manifest = await (
        await fetch(
          `http://localhost:${lab.ports.provider}/static/mf-manifest.json`,
        )
      ).json();
      expect(manifest.metaData.name).toBe('lab_provider');
      const server = manifest.metaData.ssrRemoteEntry;
      expect(server).toBeTruthy();
      const response = await fetch(
        new URL(
          `${server.path || ''}${server.name}`,
          manifest.metaData.ssrPublicPath,
        ),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('lab_provider');
    });

    it('replaces static and dynamic remotes with independently built version two', async () => {
      const { page, visit, text, click, selector } = getContext();
      await visit('weather?scenario=replace', 'provider-forecast');
      await page.waitForSelector(selector('dynamic-forecast'));
      async function forecast(
        name: string,
        version: string,
        temperature: string,
        condition: string,
      ) {
        const id = `${name}-forecast`;
        await page.waitForFunction(
          (sel, expected) =>
            document.querySelector(sel)?.getAttribute('data-version') ===
            expected,
          {},
          selector(id),
          version,
        );
        expect(await text(`${id}-temperature`)).toBe(temperature);
        expect(await text(`${id}-condition`)).toBe(condition);
        await click(`${id}-counter`);
        expect(await text(`${id}-counter`)).toBe('Readings saved: 1');
      }
      await forecast('provider', 'v1', '24', 'Clear skies ahead.');
      await forecast('dynamic', 'v1', '24', 'Clear skies ahead.');
      await click('replace-provider');
      await forecast('provider', 'v2', '16', 'Rain is rolling in.');
      expect(await text('dynamic-forecast-temperature')).toBe('24');
      await click('replace-dynamic');
      await forecast('dynamic', 'v2', '16', 'Rain is rolling in.');
    });

    it('isolates advanced replacement state when switching weather experiments', async () => {
      const { lab, page } = getContext();
      await page.goto(`${lab.url}/advanced`, { waitUntil: 'networkidle0' });
      await page.waitForFunction(() =>
        document
          .querySelector('iframe')
          ?.contentDocument?.querySelector(
            '[data-testid="provider-forecast"][data-version="v1"]',
          ),
      );
      let frame = page
        .frames()
        .find(frame => frame.url().includes('scenario=replace'))!;
      await frame.waitForSelector(
        '[data-testid="provider-forecast"][data-version="v1"]',
      );
      await frame.waitForSelector(
        '[data-testid="replace-provider"]:not(:disabled)',
      );
      await frame.click('[data-testid="replace-provider"]');
      await frame.waitForSelector(
        '[data-testid="provider-forecast"][data-version="v2"]',
      );
      await page.select('[aria-label="Advanced scenarios"]', 'lifecycle');
      await page.waitForFunction(() =>
        document
          .querySelector('iframe')
          ?.contentDocument?.querySelector('[data-testid="request-count"]'),
      );
      frame = page
        .frames()
        .find(frame => frame.url().includes('scenario=lifecycle'))!;
      await frame.waitForSelector('[data-testid="request-count"]');
      expect(
        await frame.$eval(
          '.lifecycle-temperature',
          element => element.textContent,
        ),
      ).toBe('30°');
      await page.select('[aria-label="Advanced scenarios"]', 'replace');
      await page.waitForFunction(() =>
        document
          .querySelector('iframe')
          ?.contentDocument?.querySelector(
            '[data-testid="provider-forecast"][data-version="v1"]',
          ),
      );
    });

    it('marks the weather Bridge provider and preserves ordinary weather expose metadata', async () => {
      const { lab } = getContext();
      const manifest = await (
        await fetch(
          `http://localhost:${lab.ports.provider}/static/mf-manifest.json`,
        )
      ).json();
      expect(
        manifest.exposes.find(
          (item: { name: string }) => item.name === 'BridgeCard',
        ),
      ).toMatchObject({ render: 'bridge' });
      expect(
        manifest.exposes.find(
          (item: { name: string }) => item.name === 'Weather',
        ).render,
      ).toBeUndefined();
    });

    it('selects client Bridge rendering automatically and mounts independent weather station roots', async () => {
      const { lab, page, visit } = getContext();
      const html = await (await fetch(`${lab.url}/${bridgeRoute}`)).text();
      expect(html).toContain('Connecting to independent weather station');
      expect(html).toContain('data-mf-bridge');
      expect(html).not.toContain('Observations saved:');
      await visit(bridgeRoute, 'bridge-station');
      await page.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="bridge-station"]').length ===
          2,
      );
      const stations = await page.$$('[data-testid="bridge-station"]');
      await stations[0]
        .$('[data-testid="station-observation"]')
        .then(button => button!.click());
      await page.waitForFunction(() =>
        document
          .querySelectorAll('[data-testid="bridge-station"]')[0]
          ?.textContent?.includes('Observations saved: 1'),
      );
      expect(await stations[1].evaluate(el => el.textContent)).toContain(
        'Observations saved: 0',
      );
      await page.waitForSelector(
        '[data-testid="bridge-station"] [data-testid="weather-save"]:not(:disabled)',
      );
      await page.click(
        '[data-testid="bridge-station"] [data-testid="weather-save"]',
      );
      expect(await stations[0].evaluate(el => el.textContent)).toContain(
        'Station saved',
      );
      expect(await stations[1].evaluate(el => el.textContent)).toContain(
        'Save station',
      );
    });

    it('updates station props without replacing its root and reconnects a fresh instance through Advanced', async () => {
      const { lab, page } = getContext();
      await page.goto(`${lab.url}/advanced`, { waitUntil: 'networkidle0' });
      await page.select('[aria-label="Advanced scenarios"]', 'bridge');
      await page.waitForFunction(
        () =>
          document
            .querySelector('iframe')
            ?.contentDocument?.querySelectorAll(
              '[data-testid="bridge-station"]',
            ).length === 2,
      );
      const frame = page
        .frames()
        .find(frame => frame.url().includes('scenario=bridge'))!;
      await frame.click('[data-testid="station-observation"]');
      await frame.click('[data-testid="station-update"]');
      await frame.waitForFunction(() => {
        const text = document.querySelector(
          '[data-testid="bridge-station"]',
        )?.textContent;
        return (
          text?.includes('Lakeside station') &&
          text.includes('Observations saved: 1')
        );
      });
      await frame.click('[data-testid="station-toggle"]');
      await frame.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="bridge-station"]').length ===
          1,
      );
      await frame.click('[data-testid="station-toggle"]');
      await frame.waitForFunction(
        () =>
          document.querySelectorAll('[data-testid="bridge-station"]').length ===
          2,
      );
      expect(
        await frame.$eval(
          '[data-testid="bridge-station"]',
          el => el.textContent,
        ),
      ).toContain('Observations saved: 0');
    });

    if (getContext().mode === 'dev')
      it('revalidates updated weather in development without stale server HTML', async () => {
        const { lab, workspace } = getContext();
        const source = path.join(workspace, 'provider/src/weather-ui.tsx');
        const original = await readFile(source, 'utf8');
        const marker = 'Hangzhou updated';
        expect(original).toContain('Hangzhou');
        expect(await (await fetch(`${lab.url}/${weather}`)).text()).toContain(
          'Hangzhou',
        );
        try {
          await writeFile(source, original.replace('Hangzhou', marker));
          await expect
            .poll(
              async () =>
                (
                  await (
                    await fetch(`${lab.url}/${weather}`, {
                      signal: AbortSignal.timeout(10000),
                    })
                  ).text()
                ).includes(marker),
              { timeout: 30000 },
            )
            .toBe(true);
        } finally {
          await writeFile(source, original);
          await expect
            .poll(
              async () =>
                !(
                  await (
                    await fetch(`${lab.url}/${weather}`, {
                      signal: AbortSignal.timeout(10000),
                    })
                  ).text()
                ).includes(marker),
              { timeout: 30000 },
            )
            .toBe(true);
        }
      });
  },
  { v2: true },
);
