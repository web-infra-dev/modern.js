import { readFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, {
  type Browser,
  type HTTPRequest,
  type Page,
} from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '..');
const selector = '#root img';
const width = 500;
const height = (width * 1281) / 1920;

function imageBox(page: Page) {
  return page.$eval(selector, img => {
    const { width, height } = img.getBoundingClientRect();
    return { width, height };
  });
}

async function withImageBrowser(
  mode: 'development' | 'production',
  run: (browser: Browser, origin: string) => Promise<void>,
) {
  const { appDir, cleanup } = await createIsolatedTestApp(fixture);
  try {
    if (mode === 'production') {
      const { code, stdout, stderr } = await modernBuild(appDir);
      expect(code, `${stdout}\n${stderr}`).toBe(0);
    }
    const port = await getPort();
    const app = await (mode === 'production' ? modernServe : launchApp)(
      appDir,
      port,
    );
    try {
      const browser = await puppeteer.launch(launchOptions as any);
      try {
        await run(browser, `http://localhost:${port}`);
      } finally {
        await browser.close();
      }
    } finally {
      await killApp(app);
    }
  } finally {
    await cleanup();
  }
}

function isImageRequest(request: HTTPRequest, origin: string) {
  return (
    request.resourceType() === 'image' &&
    new URL(request.url()).origin === origin
  );
}

test('displays a local image with a blur placeholder without changing its layout', async () => {
  await withImageBrowser('production', async (browser, origin) => {
    const page = await browser.newPage();
    const isMainImage = (request: HTTPRequest) =>
      isImageRequest(request, origin);
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (!isMainImage(request)) return request.continue();
    });

    // Hold the real image request until the intermediate UI can be observed.
    const [request, navigation] = await Promise.all([
      page.waitForRequest(isMainImage),
      page.goto(origin, { waitUntil: 'domcontentloaded' }),
    ]);
    expect(navigation?.status()).toBe(200);
    const before = await imageBox(page);
    const loading = await page.$eval(selector, async img => {
      const url = getComputedStyle(img).backgroundImage.match(
        /^url\("(data:image\/.*)"\)$/,
      )?.[1];
      if (url) {
        const preview = new Image();
        preview.src = url;
        await preview.decode();
      }
      return {
        inlinePreview: Boolean(url),
        complete: img.complete,
        loading: img.loading,
      };
    });
    const element = (await page.$(selector))!;
    const capture = () => element.screenshot({ encoding: 'base64' });
    const preview = await capture();
    // Compare the composited image area with only its background suppressed.
    const suppressPreview = await page.addStyleTag({
      content: `${selector} { background-image: none !important }`,
    });
    const blank = await capture();
    await suppressPreview.evaluate(style => style.remove());

    const [response] = await Promise.all([
      page.waitForResponse(response => response.request() === request),
      request.continue(),
    ]);
    expect(response.status()).toBe(200);
    const original = await readFile(path.join(fixture, 'src/routes/crab.png'));
    expect((await response.buffer()).equals(original)).toBe(true);
    await page.$eval(selector, img => img.decode());
    await page.waitForFunction(
      selector =>
        getComputedStyle(document.querySelector(selector)!).backgroundImage ===
        'none',
      {},
      selector,
    );
    expect(before.width).toBe(width);
    expect(Math.abs(before.height - height)).toBeLessThan(1);
    const { painted, previewDetail, imageDetail } = await page.evaluate(
      async (preview, blank, loaded) => {
        const canvas = document.createElement('canvas');
        canvas.width = 120;
        canvas.height = 80;
        const ctx = canvas.getContext('2d')!;
        async function pixels(screenshot: string) {
          const bytes = Uint8Array.from(atob(screenshot), char =>
            char.charCodeAt(0),
          );
          const bitmap = await createImageBitmap(new Blob([bytes]));
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          bitmap.close();
          return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        }
        // Use the same sample size for both frames. Compare neighboring color
        // changes, not exact screenshot pixels or the filter implementation.
        function detail(data: Uint8ClampedArray) {
          let total = 0;
          for (let i = 0; i < data.length; i += 4) {
            if ((i / 4) % canvas.width === 0) continue;
            for (let channel = 0; channel < 3; channel++) {
              total += Math.abs(data[i + channel] - data[i + channel - 4]);
            }
          }
          return total;
        }
        const previewPixels = await pixels(preview);
        const blankPixels = await pixels(blank);
        const imagePixels = await pixels(loaded);
        return {
          painted: previewPixels.some((value, i) => value !== blankPixels[i]),
          previewDetail: detail(previewPixels),
          imageDetail: detail(imagePixels),
        };
      },
      preview,
      blank,
      await capture(),
    );
    expect(loading).toEqual({
      inlinePreview: true,
      complete: false,
      loading: 'lazy',
    });
    expect(painted).toBe(true);
    expect(previewDetail).toBeLessThan(imageDetail);
    expect(await imageBox(page)).toEqual(before);
  });
});

async function loadDensityCandidates(
  page: Page,
  origin: string,
  density: number,
) {
  await page.setCacheEnabled(false);
  await page.setViewport({
    width: 800,
    height: 600,
    deviceScaleFactor: density,
  });
  const [response, navigation] = await Promise.all([
    page.waitForResponse(response =>
      isImageRequest(response.request(), origin),
    ),
    page.goto(origin, { waitUntil: 'domcontentloaded' }),
  ]);
  expect(navigation?.status()).toBe(200);
  expect(response.status()).toBe(200);
  const image = await page.$eval(selector, async img => {
    await img.decode();
    // IPX URLs themselves contain commas. Each URL ends at the descriptor space.
    const candidates = Array.from(
      img.srcset.matchAll(/(?:^|,)\s*(\S+)\s+([^\s,]+)\s*(?=,|$)/g),
      ([, url, descriptor]) => ({
        url: new URL(url, img.baseURI).href,
        descriptor,
      }),
    );
    return {
      candidates,
      fallback: img.src,
      selected: img.currentSrc,
      loading: img.loading,
    };
  });
  expect(
    image.candidates.map(candidate => candidate.descriptor).sort(),
  ).toEqual(['1x', '2x']);
  const one = image.candidates.find(
    candidate => candidate.descriptor === '1x',
  )!.url;
  const two = image.candidates.find(
    candidate => candidate.descriptor === '2x',
  )!.url;
  expect(image.fallback).toBe(two);
  expect(image.selected).toBe(density === 1 ? one : two);
  expect(response.url()).toBe(image.selected);
  return {
    urls: [new URL(one), new URL(two)],
    loading: image.loading,
    response,
  };
}

async function forEachDensity(
  browser: Browser,
  run: (page: Page, density: number) => Promise<void>,
) {
  for (const density of [1, 2]) {
    const page = await browser.newPage();
    try {
      await run(page, density);
    } finally {
      await page.close();
    }
  }
}

test('loads production density candidates from the configured loader', async () => {
  await withImageBrowser('production', async (browser, origin) => {
    await forEachDensity(browser, async (page, density) => {
      const { urls } = await loadDensityCandidates(page, origin, density);
      expect(urls[0].pathname).toBe(urls[1].pathname);
      for (const [index, url] of urls.entries()) {
        expect(url.origin).toBe(origin);
        expect(url.pathname).not.toMatch(/^\/_modern\/ipx\//);
        expect(url.searchParams.get('w')).toBe(String(width * (index + 1)));
        expect(url.searchParams.get('q')).toBe('75');
      }
    });
  });
});

test('loads and displays the resized IPX candidates in development', async ({
  skip,
}) => {
  // Re-enable once Windows CI serves both IPX variants instead of HTTP 400:
  // https://github.com/web-infra-dev/modern.js/actions/runs/51011274712
  if (
    process.env.GITHUB_ACTIONS === 'true' &&
    process.env.RUNNER_OS === 'Windows'
  ) {
    skip();
  }
  await withImageBrowser('development', async (browser, origin) => {
    const original = await readFile(path.join(fixture, 'src/routes/crab.png'));
    await forEachDensity(browser, async (page, density) => {
      const { urls, loading, response } = await loadDensityCandidates(
        page,
        origin,
        density,
      );
      for (const [index, url] of urls.entries()) {
        expect(url.origin).toBe(origin);
        const parts = url.pathname.split('/');
        expect(parts.slice(1, 3)).toEqual(['_modern', 'ipx']);
        expect(parts[3].split(',')).toEqual(
          expect.arrayContaining([`w_${width * (index + 1)}`, 'q_75']),
        );
      }
      // naturalWidth is density-corrected. Decode the actual response body to
      // check that the server sent the requested number of source pixels.
      const pixels = await page.evaluate(
        async (body, source) => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 16;
          const ctx = canvas.getContext('2d')!;
          async function sample(base64: string) {
            const bytes = Uint8Array.from(atob(base64), byte =>
              byte.charCodeAt(0),
            );
            const bitmap = await createImageBitmap(new Blob([bytes]));
            const { width, height } = bitmap;
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            bitmap.close();
            return {
              width,
              height,
              data: ctx.getImageData(0, 0, canvas.width, canvas.height).data,
            };
          }
          const variant = await sample(body);
          const original = await sample(source);
          const difference =
            variant.data.reduce(
              (sum, value, index) =>
                sum + Math.abs(value - original.data[index]),
              0,
            ) / variant.data.length;
          return { width: variant.width, height: variant.height, difference };
        },
        (await response.buffer()).toString('base64'),
        original.toString('base64'),
      );
      expect(pixels.width).toBe(width * density);
      expect(Math.abs(pixels.height - height * density)).toBeLessThan(1);
      // Compare a small color sample rather than exact bytes from a lossy codec.
      expect(pixels.difference).toBeLessThan(20);
      expect(loading).toBe('lazy');
      const box = await imageBox(page);
      expect(box.width).toBe(width);
      expect(Math.abs(box.height - height)).toBeLessThan(1);
      await page.waitForFunction(
        selector =>
          getComputedStyle(document.querySelector(selector)!)
            .backgroundImage === 'none',
        {},
        selector,
      );
    });
  });
});
