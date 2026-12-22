import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';

import type { Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
  runModernCommand,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../');

const expectIndependentEntries = async (browser: Browser, appPort: number) => {
  const entries = [
    { path: '/two', marker: '.two-home', text: 'two home' },
    { path: '/three', marker: '.user-btn', text: '/user' },
    {
      path: '/one',
      marker: '.description',
      text: 'Get started by editing src/App.tsx',
    },
  ];
  // Visit both managed routes first so a missing App entry cannot mask a
  // broken application in the OFF run.
  for (const entry of entries) {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    try {
      const response = await page.goto(
        `http://localhost:${appPort}${entry.path}`,
        { waitUntil: 'networkidle0' },
      );
      expect(response?.status(), entry.path).toBe(200);
      expect(new URL(page.url()).pathname).toBe(entry.path);
      const content = await page.waitForSelector(entry.marker, {
        visible: true,
      });
      expect(await content?.evaluate(el => el.textContent?.trim())).toBe(
        entry.text,
      );
      for (const other of entries.filter(other => other !== entry)) {
        expect(await page.$(other.marker)).toBeNull();
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
};

const supportNestedRoutes = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const root = '[data-testid="route-root-layout"]';
  const user = 'section[aria-label="User"]';
  const profile = 'section[aria-label="Profile"]';
  const home = '[data-testid="user-home"]';
  const assertProfile = async () => {
    await page.waitForSelector(`${root} ${user} ${profile} .user-profile`, {
      visible: true,
    });
    expect(new URL(page.url()).pathname).toBe('/three/user/profile');
    for (const layout of [root, user, profile]) {
      expect(await page.$$eval(layout, matches => matches.length)).toBe(1);
    }
    expect(await page.$(home)).toBeNull();
  };

  const direct = await page.goto(`${origin}/three/user/profile`, {
    waitUntil: 'networkidle0',
  });
  expect(direct?.status()).toBe(200);
  await assertProfile();

  const index = await page.goto(`${origin}/three/user`, {
    waitUntil: 'networkidle0',
  });
  expect(index?.status()).toBe(200);
  const openProfile = `${root} ${user} ${home} a`;
  await page.waitForSelector(openProfile, { visible: true });
  expect(await page.$(profile)).toBeNull();
  const documentRequests: string[] = [];
  const onRequest = (request: import('puppeteer').HTTPRequest) => {
    if (request.isNavigationRequest()) documentRequests.push(request.url());
  };
  page.on('request', onRequest);
  try {
    await page.click(openProfile);
    await assertProfile();
    expect(documentRequests).toEqual([]);
  } finally {
    page.off('request', onRequest);
  }
  expect(errors).toEqual([]);
};

const supportDynamicPaths = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const user = '[data-testid="route-root-layout"] section[aria-label="User"]';
  const userProfileId = '[data-testid="user-profile-id"]';
  const profilePath = '/three/user/5678/profile';
  const assertProfile = async () => {
    await page.waitForSelector(`${user} ${userProfileId}`, { visible: true });
    expect(new URL(page.url()).pathname).toBe(profilePath);
    expect(await page.$eval(userProfileId, el => el.textContent)).toBe(
      `item page, param is 5678`,
    );
    expect(await page.$('section[aria-label="Profile"]')).toBeNull();
    expect(await page.$('.item-page')).toBeNull();
  };

  const direct = await page.goto(`${origin}${profilePath}`, {
    waitUntil: 'networkidle0',
  });
  expect(direct?.status()).toBe(200);
  await assertProfile();

  for (const id of ['1234', '5678']) {
    const pathname = `/three/user/${id}`;
    const response = await page.goto(`${origin}${pathname}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe(pathname);
    const content = await page.$(`${user} .item-page`);
    expect(await content?.evaluate(el => el.textContent)).toBe(
      `item page, param is ${id}`,
    );
    expect(await page.$(userProfileId)).toBeNull();
  }

  await expectSameDocument(page, async () => {
    await page.click(`a[aria-label="Open this user's profile"]`);
    await assertProfile();
  });
  expect(errors).toEqual([]);
};

const supportOptionalSegment = async (page: Page, appPort: number) => {
  const origin = `http://localhost:${appPort}`;
  for (const [pathname, title] of [
    ['/three/act/42', 'Activity 42'],
    ['/three/act', 'All activities'],
  ]) {
    const response = await page.goto(`${origin}${pathname}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status(), pathname).toBe(200);
    expect(new URL(page.url()).pathname).toBe(pathname);
    const heading = await page.$('h1.act');
    expect(await heading?.evaluate(el => el.innerText)).toBe(title);
  }

  const unmatched = await fetch(`${origin}/three/act/42/extra`);
  expect(unmatched.status).toBe(404);
  expect(await unmatched.text()).not.toContain('Activity 42');
};

const supportPathlessLayout = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const root = '[data-testid="route-root-layout"]';
  const account = 'section[aria-label="Account"]';
  const shop = 'section[aria-label="Shop"]';
  const visit = async (pathname: string) => {
    const response = await page.goto(`${origin}${pathname}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status(), pathname).toBe(200);
    expect(new URL(page.url()).pathname).toBe(pathname);
  };

  await visit('/three');
  await page.waitForSelector(`${root} .root-btn`, { visible: true });
  expect(await page.$(account)).toBeNull();
  expect(await page.$(shop)).toBeNull();

  await visit('/three/login');
  const login = await page.$(`${root} ${account} h1`);
  expect(await login?.evaluate(el => el.innerText)).toBe('Sign in');
  expect(await page.$(shop)).toBeNull();

  await visit('/three/item');
  const item = await page.$(`${root} ${account} ${shop} h1`);
  expect(await item?.evaluate(el => el.innerText)).toBe('Manage item');

  for (const pathname of ['/three/__auth/login', '/three/__auth/__shop/item']) {
    const response = await fetch(`${origin}${pathname}`, {
      redirect: 'manual',
    });
    expect(response.status, pathname).toBe(404);
    await response.body?.cancel();
  }
  expect(errors).toEqual([]);
};

const supportDottedPath = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const pathname = '/three/user/profile/name';
  const response = await page.goto(`http://localhost:${appPort}${pathname}`, {
    waitUntil: 'networkidle0',
  });
  expect(response?.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe(pathname);
  const layout =
    '[data-testid="route-root-layout"] section[aria-label="Profile settings"]';
  const heading = await page.waitForSelector(`${layout} h1`, { visible: true });
  expect(await heading?.evaluate(el => el.innerText)).toBe('Profile name');
  expect(await page.$('section[aria-label="User"]')).toBeNull();
  expect(await page.$('section[aria-label="Profile"]')).toBeNull();
  const labels = await page.$$eval(
    `${layout} nav[aria-label="Breadcrumb"] li`,
    items => items.map(item => item.innerText),
  );
  expect(labels).toEqual(['Home', 'Profile settings', 'Name']);
  expect(errors).toEqual([]);
};

const supportLayoutLoader = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const response = await fetch(`${origin}/three/user?section=saved`);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('<span class="user-layout">saved layout</span>');
  expect(html).not.toContain('<span class="user-layout">user layout</span>');

  await page.goto(`${origin}/three`, { waitUntil: 'networkidle0' });
  await expectSameDocument(page, async () => {
    await page.click('.recent-users-link');
    await page.waitForSelector(
      'section[aria-label="User"] [data-testid="user-home"]',
      { visible: true },
    );
    const url = new URL(page.url());
    expect(url.pathname).toBe('/three/user');
    expect(url.searchParams.get('section')).toBe('recent');
    expect(await page.$eval('.user-layout', el => el.textContent)).toBe(
      'recent layout',
    );
  });
  expect(errors).toEqual([]);
};

const supportLoaderResponses = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const visit = async (type: string, status: number, code?: number) => {
    const params = new URLSearchParams({ type });
    if (code !== undefined) params.set('code', String(code));
    const pathname = '/three/error/response';
    const url = `${origin}${pathname}?${params}`;
    const throws = type.startsWith('throw_');
    let retried = false;
    const onFinished = (request: import('puppeteer').HTTPRequest) => {
      const requestUrl = new URL(request.url());
      if (
        !request.isNavigationRequest() &&
        requestUrl.origin === origin &&
        requestUrl.pathname === pathname
      )
        retried = true;
    };
    page.on('requestfinished', onFinished);
    try {
      const response = await page.goto(url, { waitUntil: 'networkidle0' });
      expect(response?.status(), `${type} ${code ?? ''}`).toBe(status);
      expect(page.url()).toBe(url);
      if (throws) {
        expect(await response?.text()).not.toMatch(
          /<[^>]+class="(?:error-content|response-status)"/,
        );
        expect(retried, `browser retry for ${type} ${code ?? ''}`).toBe(true);
      }
    } finally {
      page.off('requestfinished', onFinished);
    }
  };

  const errorMessage = "can't found the user";
  await visit('throw_error', 200);
  expect(await page.$eval('.error-content', el => el.textContent)).toBe(
    errorMessage,
  );
  expect(await page.$('.response-page, .response-status')).toBeNull();

  for (const code of [200, 500]) {
    await visit('throw_response', 200, code);
    expect(await page.$eval('.response-content', el => el.textContent)).toBe(
      errorMessage,
    );
    expect(await page.$eval('.response-status', el => el.textContent)).toBe(
      String(code),
    );
    expect(await page.$('.response-page, .error-content')).toBeNull();

    await visit('return_response', code, code);
    const article = await page.waitForSelector('.response-page', {
      visible: true,
    });
    expect(await article?.evaluate(el => el.textContent)).toBe('Response Page');
    expect(
      await page.$('.response-content, .response-status, .error-content'),
    ).toBeNull();
  }
  expect(errors).toEqual([]);
};

const expectSameDocument = async (page: Page, run: () => Promise<void>) => {
  const documentRequests: string[] = [];
  const onRequest = (request: import('puppeteer').HTTPRequest) => {
    if (request.isNavigationRequest()) documentRequests.push(request.url());
  };
  page.on('request', onRequest);
  try {
    await run();
    expect(documentRequests).toEqual([]);
  } finally {
    page.off('request', onRequest);
  }
};

const supportLoaderRedirect = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const source = `${origin}/three/redirect`;
  const target = `${origin}/three/user/profile`;
  const response = await fetch(source, { redirect: 'manual' });
  expect(response.status).toBe(302);
  expect(new URL(response.headers.get('location') ?? '', source).href).toBe(
    target,
  );
  await response.body?.cancel();

  const assertProfile = async () => {
    await page.waitForSelector('section[aria-label="Profile"] .user-profile', {
      visible: true,
    });
    expect(page.url()).toBe(target);
    expect(
      await page.$('.redirect-source, [data-testid="user-home"]'),
    ).toBeNull();
  };
  const followed = await page.goto(source, { waitUntil: 'networkidle0' });
  expect(followed?.status()).toBe(200);
  await assertProfile();

  await page.goto(`${origin}/three/user`, { waitUntil: 'networkidle0' });
  await expectSameDocument(page, async () => {
    await page.click('.redirect-btn');
    await assertProfile();
  });
  expect(errors).toEqual([]);
};

const supportClientLoader = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  await page.goto(`http://localhost:${appPort}/three`, {
    waitUntil: 'networkidle0',
  });
  await page.click('.client-loader-btn');
  await page.waitForSelector('.client-loader-page', { visible: true });
  expect(new URL(page.url()).pathname).toBe('/three/client-loader');
  expect(await page.$eval('.client-loader-layout', el => el.textContent)).toBe(
    'layout from client loader',
  );
  expect(await page.$eval('.client-loader-page', el => el.textContent)).toBe(
    'page from server loader',
  );
  expect(await page.$('.error-loader-page, .error-content')).toBeNull();

  await page.click('.loader-error-btn');
  await page.waitForSelector('.error-loader-page', { visible: true });
  expect(new URL(page.url()).pathname).toBe('/three/error/loader');
  expect(await page.$eval('.error-loader-page', el => el.textContent)).toBe(
    'render by client loader',
  );
  expect(
    await page.$('.client-loader-layout, .client-loader-page, .error-content'),
  ).toBeNull();
  expect(errors).toEqual([]);
};

const supportEntryAndLazyAssets = async (
  browser: Browser,
  appPort: number,
  production: boolean,
) => {
  const origin = `http://localhost:${appPort}`;
  const entries = [
    ['one', '.description'],
    ['two', '.two-home'],
    ['three', '.recent-users-link'],
  ];
  const filename = (url: string) => path.posix.basename(new URL(url).pathname);
  const versioned = (url: string) => /\.[a-f0-9]{8,}\.js$/.test(filename(url));

  for (const [entry, marker] of entries) {
    const page = await browser.newPage();
    const requested = new Set<string>();
    const delivered = new Set<string>();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('request', request => {
      if (
        request.resourceType() === 'script' &&
        new URL(request.url()).origin === origin
      )
        requested.add(request.url());
    });
    page.on('response', response => {
      if (requested.has(response.url()) && response.ok())
        delivered.add(response.url());
    });
    try {
      await page.setCacheEnabled(false);
      const response = await page.goto(`${origin}/${entry}`, {
        waitUntil: 'networkidle0',
      });
      expect(response?.status()).toBe(200);
      await page.waitForSelector(marker, { visible: true });
      expect(delivered).toEqual(requested);
      const bootstrap = [...delivered].filter(
        url => filename(url).split('.')[0] === entry,
      );
      expect(bootstrap.length, `${entry} startup scripts`).toBeGreaterThan(0);
      for (const [other] of entries) {
        if (other !== entry)
          expect(
            [...requested].some(url => filename(url).split('.')[0] === other),
          ).toBe(false);
      }
      if (production) expect(bootstrap.every(versioned)).toBe(true);

      if (entry === 'three') {
        await expectSameDocument(page, async () => {
          for (const [link, marker, target] of [
            [
              '.recent-users-link',
              '[data-testid="user-home"] a',
              '/three/user',
            ],
            [
              '[data-testid="user-home"] a',
              '.user-profile',
              '/three/user/profile',
            ],
          ]) {
            const before = new Set(delivered);
            await page.click(link);
            await page.waitForSelector(marker, { visible: true });
            expect(new URL(page.url()).pathname).toBe(target);
            await page.waitForNetworkIdle();
            expect(delivered).toEqual(requested);
            const lazy = [...delivered].filter(url => !before.has(url));
            expect(lazy.length, `scripts loaded for ${target}`).toBeGreaterThan(
              0,
            );
            if (production)
              expect(lazy.filter(url => !versioned(url))).toEqual([]);
          }
        });
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
};

const supportActionInSSR = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const url = `http://localhost:${appPort}/three/user/${randomUUID()}/profile`;
  const output = 'output[aria-label="Saved display name"]';
  const response = await page.goto(url, { waitUntil: 'networkidle0' });
  expect(response?.status()).toBe(200);
  expect(await page.$eval(output, el => el.textContent)).toBe('Not saved yet');

  await expectSameDocument(page, async () => {
    let previous = 'Not saved yet';
    for (const [name, saved] of [
      ['sandy', 'SANDY'],
      ['harper', 'HARPER'],
    ]) {
      await page.locator('input[name="name"]').fill(name);
      expect(await page.$eval(output, el => el.textContent)).toBe(previous);
      await page.locator('button[type="submit"]').click();
      await page.waitForFunction(
        (selector, value) =>
          document.querySelector(selector)?.textContent === value,
        {},
        output,
        saved,
      );
      expect(page.url()).toBe(url);
      previous = saved;
    }
  });
  expect(errors).toEqual([]);
};

const checkActionRedirect = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  for (const [mode, id] of [
    ['return', '1234'],
    ['throw', '5678'],
  ]) {
    await page.goto(`${origin}/three/user/profile`, {
      waitUntil: 'networkidle0',
    });
    await expectSameDocument(page, async () => {
      await page.click(`.user-profile button[name="mode"][value="${mode}"]`);
      await page.waitForSelector('section[aria-label="User"] .item-page', {
        visible: true,
      });
      expect(page.url()).toBe(`${origin}/three/user/${id}`);
      expect(await page.$eval('.item-page', el => el.textContent)).toBe(
        `item page, param is ${id}`,
      );
      expect(
        await page.$('.user-profile, .error-content, .response-status'),
      ).toBeNull();
    });
  }
  expect(errors).toEqual([]);
};

const supportShouldRevalidateInSSR = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  await page.goto(`${origin}/three`, { waitUntil: 'networkidle0' });
  await expectSameDocument(page, async () => {
    for (const [link, selectedId, query, displayedId] of [
      ['.should-revalidate', '111', '', '111'],
      ['.skip-revalidation-on-click', '222', '?revalidate=false', '111'],
      ['.force-revalidate', '333', '?revalidate=true', '333'],
    ]) {
      const url = `${origin}/three/user/${selectedId}${query}`;
      await page.click(link);
      await page.waitForFunction(
        (expected, heading) =>
          location.href === expected &&
          document.querySelector('[data-testid="selected-user"]')
            ?.textContent === heading,
        {},
        url,
        `User ${selectedId}`,
      );
      const content = await page.waitForSelector('.item-page', {
        visible: true,
      });
      expect(await content?.evaluate(el => el.textContent)).toBe(
        `item page, param is ${displayedId}`,
      );
    }
  });
  expect(errors).toEqual([]);
};

const supportPrefetchInIntentMode = async (
  browser: Browser,
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const root = `${origin}/three`;
  const profilePath = '/three/user/profile';
  const scriptsIn = (page: Page) => {
    const delivered = new Set<string>();
    page.on('requestfinished', request => {
      if (
        request.resourceType() === 'script' &&
        new URL(request.url()).origin === origin &&
        request.response()?.ok()
      ) {
        delivered.add(request.url());
      }
    });
    return delivered;
  };

  const cold = await browser.newPage();
  const coldScripts = scriptsIn(cold);
  let required: string[];
  try {
    await cold.setCacheEnabled(false);
    await cold.goto(`${root}?cold-profile`, { waitUntil: 'networkidle0' });
    const startup = new Set(coldScripts);
    await expectSameDocument(cold, async () => {
      await cold.click('.user-profile-btn');
      await cold.waitForSelector('.user-profile', { visible: true });
      expect(new URL(cold.url()).pathname).toBe(profilePath);
      await cold.waitForNetworkIdle();
    });
    required = [...coldScripts].filter(url => !startup.has(url)).sort();
    expect(required.length).toBeGreaterThan(0);
  } finally {
    await cold.close();
  }

  const page = await browser.newPage();
  const scripts = scriptsIn(page);
  const dataPaths = new Set<string>();
  const requested = new Set<string>();
  const received = new Map<string, string | undefined>();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    const url = new URL(request.url());
    if (
      url.origin === origin &&
      !request.isNavigationRequest() &&
      url.pathname.startsWith('/three/')
    ) {
      dataPaths.add(url.pathname);
      if (url.pathname === profilePath) requested.add(url.href);
    }
  });
  page.on('requestfinished', request => {
    const response = request.response();
    if (requested.has(request.url()) && response?.ok()) {
      received.set(request.url(), response.headers()['x-fixture-loader']);
    }
  });
  try {
    await page.setCacheEnabled(false);
    await page.goto(root, { waitUntil: 'networkidle0' });
    expect(requested.size).toBe(0);
    expect(required.filter(url => scripts.has(url))).toEqual([]);
    const startup = new Set(scripts);
    await page.hover('.user-profile-btn');
    await expect
      .poll(() => [...received.values()], { timeout: 15_000 })
      .toEqual(expect.arrayContaining(['profile-layout', 'profile-page']));
    await page.waitForNetworkIdle();

    expect([...scripts].filter(url => !startup.has(url)).sort()).toEqual(
      required,
    );
    expect([...dataPaths]).toEqual([profilePath]);
    expect(new Set(received.keys())).toEqual(requested);
    expect(
      [...received.values()].filter(
        label =>
          ![
            'root-layout',
            'user-layout',
            'profile-layout',
            'profile-page',
          ].includes(label ?? ''),
      ),
    ).toEqual([]);
    expect(page.url()).toBe(root);
    expect(await page.$('.user-profile')).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
};

const supportPrefetchWithShouldRevalidate = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  await page.goto(`${origin}/three/user/222`, { waitUntil: 'networkidle0' });
  expect(await page.$eval('.item-page', el => el.textContent)).toBe(
    'item page, param is 222',
  );
  await expectSameDocument(page, async () => {
    await page.click('.root-btn');
    await page.waitForFunction(() => /^\/three\/?$/.test(location.pathname));
    await page.waitForSelector('.item-page', { hidden: true });
  });
  const home = page.url();

  const matchesTarget = (value: string) => {
    const url = new URL(value);
    return url.origin === origin && url.pathname === '/three/user/222';
  };
  const requested = new Set<string>();
  const received = new Map<string, string | undefined>();
  const onRequest = (request: import('puppeteer').HTTPRequest) => {
    if (matchesTarget(request.url()) && !request.isNavigationRequest())
      requested.add(request.url());
  };
  const onFinished = (request: import('puppeteer').HTTPRequest) => {
    const response = request.response();
    if (requested.has(request.url()) && response?.ok()) {
      received.set(request.url(), response.headers()['x-fixture-loader']);
    }
  };
  page.on('request', onRequest);
  page.on('requestfinished', onFinished);
  try {
    await page.hover('.should-not-revalidate');
    await expect
      .poll(() => [...received.values()], { timeout: 15_000 })
      .toContain('user-layout');
    await page.waitForNetworkIdle();
    expect(new Set(received.keys())).toEqual(requested);
    expect(
      [...received.values()].filter(
        label => label !== 'root-layout' && label !== 'user-layout',
      ),
    ).toEqual([]);
    expect(page.url()).toBe(home);
    expect(await page.$('.item-page')).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    page.off('request', onRequest);
    page.off('requestfinished', onFinished);
  }
};

// config-only routes (entry "two")
const supportConfigOnlyRoutes = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const cases = [
    ['/two', '.two-home', 'two home'],
    ['/two/user/567', '.two-user', 'user id: 567'],
    ['/two/user/901', '.two-user', 'user id: 901'],
    ['/two/unknown/path', '.two-catch-all', 'catch all route'],
  ];
  for (const [pathname, marker, text] of cases) {
    const response = await page.goto(`http://localhost:${appPort}${pathname}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status(), pathname).toBe(200);
    expect(new URL(page.url()).pathname).toBe(pathname);
    const content = await page.$(`main[aria-label="User directory"] ${marker}`);
    expect(await content?.evaluate(el => el.textContent)).toBe(text);
    for (const other of ['.two-home', '.two-user', '.two-catch-all']) {
      if (other !== marker) expect(await page.$(other)).toBeNull();
    }
  }
  expect(errors).toEqual([]);
};

const supportConfigOnlyErrorBoundary = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const boundary = 'section[aria-label="Directory error"]';
  const response = await page.goto(`http://localhost:${appPort}/two/boom`, {
    waitUntil: 'networkidle0',
  });
  expect(response?.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe('/two/boom');
  const alert = await page.$(`${boundary} [role="alert"]`);
  expect(await alert?.evaluate(el => el.textContent)).toBe('boom test');
  expect(await page.$('.two-catch-all, .two-home')).toBeNull();

  await page.click(`${boundary} a`);
  await page.waitForSelector('main[aria-label="User directory"] .two-home', {
    visible: true,
  });
  expect(new URL(page.url()).pathname).toMatch(/^\/two\/?$/);
  expect(await page.$(boundary)).toBeNull();
  expect(errors).toEqual([]);
};

// Hybrid routes test functions
const supportHybridRoutes = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const root = '[data-testid="route-root-layout"]';
  const user = `${root} section[aria-label="User"]`;
  const cases = [
    [
      '/three/shop',
      `${root} .config-shop`,
      'config shop page',
      '.conventional-shop',
    ],
    [
      '/three/settings',
      `${root} .settings-page`,
      'settings page from config route',
      '.config-shop',
    ],
    [
      '/three/user/42',
      `${user} .item-page`,
      'item page, param is 42',
      '.custom-tab',
    ],
    [
      '/three/user/custom-tab',
      `${user} .custom-tab`,
      'custom tab from config route',
      '.item-page',
    ],
  ];
  for (const [pathname, selector, text, unexpected] of cases) {
    const response = await page.goto(`http://localhost:${appPort}${pathname}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status(), pathname).toBe(200);
    expect(new URL(page.url()).pathname).toBe(pathname);
    const content = await page.$(selector);
    expect(await content?.evaluate(el => el.textContent)).toBe(text);
    expect(await page.$(unexpected)).toBeNull();
  }
  expect(errors).toEqual([]);
};

const supportConfigWithCompanionFiles = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  for (const id of ['123', '456']) {
    const response = await page.goto(`${origin}/three/product/${id}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe(`/three/product/${id}`);
    expect(
      await page.$eval('.product-page .product-id', el => el.textContent),
    ).toBe(`product id: ${id}`);
    expect(
      await page.$eval('.product-page .product-data-id', el => el.textContent),
    ).toBe(`data id: ${id}`);
    expect(
      await page.$eval('.product-page .product-name', el => el.textContent),
    ).toBe(`product name: Product ${id}`);
    expect(await page.$('.product-error')).toBeNull();
  }

  await page.goto(`${origin}/three/product/error`, {
    waitUntil: 'networkidle0',
  });
  expect(new URL(page.url()).pathname).toBe('/three/product/error');
  const message = await page.$('.product-error .error-message');
  expect(await message?.evaluate(el => el.textContent)).toBe(
    'Product load error',
  );
  expect(await page.$('.product-page, .error-content')).toBeNull();
  expect(errors).toEqual([]);
};

const supportMemoryHistory = async (
  page: Page,
  errors: string[],
  appPort: number,
) => {
  const origin = `http://localhost:${appPort}`;
  const marker = (name: string) => `[data-testid="memory-${name}"]`;
  const text = (name: string) => page.$eval(marker(name), el => el.textContent);

  for (const [mode, state] of [
    ['csr', 'initial'],
    ['ssr', 'ssr-card'],
  ]) {
    const host = `${origin}/memory-${mode}?host=outer#outside`;
    const initialPath = `/user/42?tab=${mode}`;
    const initialData = `user:42:${mode}`;
    if (mode === 'ssr') {
      const response = await fetch(host);
      expect(response.status).toBe(200);
      const html = (await response.text()).replace(/<!--\s*-->/g, '');
      expect(html).toContain(
        `<p data-testid="memory-location">${initialPath}</p>`,
      );
      expect(html).toContain(
        `<p data-testid="memory-user-data">${initialData}</p>`,
      );
      expect(html).toContain(`<p data-testid="memory-user-state">${state}</p>`);
    }

    const duplicated: string[] = [];
    const onRequest = (request: import('puppeteer').HTTPRequest) => {
      const url = new URL(request.url());
      if (
        mode === 'ssr' &&
        url.origin === origin &&
        url.pathname === '/memory-ssr/user/42'
      ) {
        duplicated.push(url.href);
      }
    };
    page.on('request', onRequest);
    try {
      const response = await page.goto(host, { waitUntil: 'networkidle0' });
      expect(response?.status()).toBe(200);
      await page.waitForSelector(`${marker('layout')} ${marker('user-data')}`, {
        visible: true,
      });
      expect(await text('enabled')).toBe('memory-enabled:true');
      expect(await text('location')).toBe(initialPath);
      expect(await text('user-data')).toBe(initialData);
      expect(await text('user-state')).toBe(state);
      expect(await page.$(marker('home'))).toBeNull();
      expect(page.url()).toBe(host);

      await expectSameDocument(page, async () => {
        await page.click(marker('back'));
        await page.waitForSelector(marker('home'), { visible: true });
        expect(await text('location')).toBe('/');
        expect(await page.$(marker('user'))).toBeNull();
        expect(page.url()).toBe(host);

        await page.click(marker('to-user-99'));
        await page.waitForSelector(marker('user-data'), { visible: true });
        expect(await text('location')).toBe('/user/99?tab=next');
        expect(await text('user-data')).toBe('user:99:next');
        expect(await text('user-state')).toBe('');
        expect(await page.$(marker('home'))).toBeNull();
        expect(page.url()).toBe(host);
      });
      expect(duplicated).toEqual([]);
    } finally {
      page.off('request', onRequest);
    }
  }
  expect(errors).toEqual([]);
};

describe('dev with rspack', () => {
  let app: unknown;
  let appPort: number;
  let page: Page;
  let browser: Browser;
  const errors: string[] = [];
  beforeAll(async () => {
    appPort = await getPort();
    app = await launchApp(
      appDir,
      appPort,
      {},
      {
        BUNDLER: 'rspack',
      },
    );
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
  });

  beforeEach(async () => {
    errors.length = 0;
    page = await browser.newPage();
    page.on('pageerror', error => errors.push(String(error)));
  });

  afterEach(async () => {
    await page?.close();
  });

  test('serves App and managed routes at their own entry URLs', async () => {
    await expectIndependentEntries(browser, appPort);
  });

  describe('nested routes', () => {
    test('shows only the active child inside its nested layouts', async () =>
      supportNestedRoutes(page, errors, appPort));

    test('passes URL parameters through a directory without a layout', async () =>
      supportDynamicPaths(page, errors, appPort));

    test('accepts one optional URL segment without swallowing extra segments', async () =>
      supportOptionalSegment(page, appPort));

    test('scopes pathless layouts to their descendants without exposing directory names', async () =>
      supportPathlessLayout(page, errors, appPort));

    test('shows breadcrumbs only for the layouts matched by a dotted path', async () =>
      supportDottedPath(page, errors, appPort));
  });

  describe('loader', () => {
    test('renders request-specific layout data in HTML and after navigation', async () =>
      supportLayoutLoader(page, errors, appPort));

    test('redirects within the entry for direct requests and client navigation', async () =>
      supportLoaderRedirect(page, errors, appPort));
    test('distinguishes thrown errors from returned loader responses', async () =>
      supportLoaderResponses(page, errors, appPort));
  });

  test('serves the current entry and lazy route scripts needed for navigation', async () =>
    supportEntryAndLazyAssets(browser, appPort, false));

  describe('client data', () => {
    test('uses client and server loader results for the routes that declare them', async () => {
      await supportClientLoader(page, errors, appPort);
    });
  });

  describe('support action', () => {
    test('follows both action redirects to their distinct URLs under the entry basename', async () =>
      checkActionRedirect(page, errors, appPort));
    test('refreshes saved loader data after an action without reloading', async () => {
      await supportActionInSSR(page, errors, appPort);
    });
  });

  describe('prefetch', () => {
    test('loads only the hovered route resources before the user navigates', async () =>
      supportPrefetchInIntentMode(browser, appPort));
    test('prefetches layout data while skipping page data disallowed by shouldRevalidate', async () => {
      await supportPrefetchWithShouldRevalidate(page, errors, appPort);
    });
  });

  describe('support shouldRevalidate', () => {
    test('updates the URL but only changes loader data when revalidation is allowed', async () => {
      await supportShouldRevalidateInSSR(page, errors, appPort);
    });
  });

  describe('config-only routes (two)', () => {
    test('matches only the configured index, dynamic, or catch-all page', async () =>
      supportConfigOnlyRoutes(page, errors, appPort));
    test('shows the configured layout error and can return to the index', async () =>
      supportConfigOnlyErrorBoundary(page, errors, appPort));
  });

  describe('memory route', () => {
    test('uses independent in-memory history and reuses streaming SSR data', async () =>
      supportMemoryHistory(page, errors, appPort));
  });

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      if (app) await killApp(app);
    }
  });
});

describe('build with rspack', () => {
  let appPort: number;
  let app: unknown;
  let page: Page;
  let browser: Browser;
  const errors: string[] = [];
  beforeAll(async () => {
    appPort = await getPort();
    const buildResult = await modernBuild(appDir, [], {
      env: {
        BUNDLER: 'rspack',
      },
    });

    expect(
      buildResult.code,
      `${buildResult.stderr}\n${buildResult.stdout}`,
    ).toBe(0);
    app = await modernServe(appDir, appPort, {
      cwd: appDir,
    });
    browser = await puppeteer.launch({ ...launchOptions, headless: true });
  });

  beforeEach(async () => {
    errors.length = 0;
    page = await browser.newPage();
    page.on('pageerror', error => errors.push(String(error)));
  });

  afterEach(async () => {
    await page?.close();
  });

  test('serves App and managed routes at their own entry URLs', async () => {
    await expectIndependentEntries(browser, appPort);
  });

  describe('nested routes', () => {
    test('shows only the active child inside its nested layouts', async () =>
      supportNestedRoutes(page, errors, appPort));

    test('passes URL parameters through a directory without a layout', async () =>
      supportDynamicPaths(page, errors, appPort));

    test('accepts one optional URL segment without swallowing extra segments', async () =>
      supportOptionalSegment(page, appPort));

    test('scopes pathless layouts to their descendants without exposing directory names', async () =>
      supportPathlessLayout(page, errors, appPort));

    test('shows breadcrumbs only for the layouts matched by a dotted path', async () =>
      supportDottedPath(page, errors, appPort));
  });

  describe('loader', () => {
    test('renders request-specific layout data in HTML and after navigation', async () =>
      supportLayoutLoader(page, errors, appPort));

    test('redirects within the entry for direct requests and client navigation', async () =>
      supportLoaderRedirect(page, errors, appPort));
    test('distinguishes thrown errors from returned loader responses', async () =>
      supportLoaderResponses(page, errors, appPort));
  });

  test('serves the current entry and lazy route scripts needed for navigation', async () =>
    supportEntryAndLazyAssets(browser, appPort, true));

  describe('client data', () => {
    test('uses client and server loader results for the routes that declare them', async () => {
      await supportClientLoader(page, errors, appPort);
    });
  });

  describe('support action', () => {
    test('follows both action redirects to their distinct URLs under the entry basename', async () =>
      checkActionRedirect(page, errors, appPort));
    test('refreshes saved loader data after an action without reloading', async () => {
      await supportActionInSSR(page, errors, appPort);
    });
  });

  describe('prefetch', () => {
    test('loads only the hovered route resources before the user navigates', async () =>
      supportPrefetchInIntentMode(browser, appPort));
    test('prefetches layout data while skipping page data disallowed by shouldRevalidate', async () => {
      await supportPrefetchWithShouldRevalidate(page, errors, appPort);
    });
  });

  describe('support shouldRevalidate', () => {
    test('updates the URL but only changes loader data when revalidation is allowed', async () => {
      await supportShouldRevalidateInSSR(page, errors, appPort);
    });
  });

  describe('config-only routes (two)', () => {
    test('matches only the configured index, dynamic, or catch-all page', async () =>
      supportConfigOnlyRoutes(page, errors, appPort));
    test('shows the configured layout error and can return to the index', async () =>
      supportConfigOnlyErrorBoundary(page, errors, appPort));
  });

  describe('hybrid routes (three)', () => {
    test('replaces and adds configured pages without losing filesystem siblings', async () =>
      supportHybridRoutes(page, errors, appPort));
    test('loads product data and handles its failure with the configured page companions', async () =>
      supportConfigWithCompanionFiles(page, errors, appPort));
  });

  describe('memory route', () => {
    test('uses independent in-memory history and reuses streaming SSR data', async () =>
      supportMemoryHistory(page, errors, appPort));
  });

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      if (app) await killApp(app);
    }
  });
});

type ReportRoute = {
  path?: string;
  component: string;
  children?: ReportRoute[];
};

const sourceFile = (name: string) =>
  expect.stringMatching(
    new RegExp(
      `(?:^|/)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.[cm]?[jt]sx?)?$`,
    ),
  );

const childAt = (route: ReportRoute | undefined, pathname: string) => {
  const child = route?.children?.find(child => child.path === pathname);
  expect(child, `reported child ${pathname}`).toBeDefined();
  return child;
};

test('reports the merged route tree and its source files by entry', async () => {
  const reportPath = path.join(appDir, 'dist/routes-inspect.json');
  await rm(reportPath, { force: true });
  const result = await runModernCommand(['routes'], {
    cwd: appDir,
    stderr: true,
  });
  expect(result.code, result.stderr).toBe(0);
  const report = JSON.parse(await readFile(reportPath, 'utf8')) as Record<
    string,
    { routes: ReportRoute[] }
  >;

  expect(Object.keys(report).sort()).toEqual([
    'memory-csr',
    'memory-ssr',
    'three',
    'two',
  ]);
  for (const entry of ['memory-csr', 'memory-ssr', 'three', 'two']) {
    expect(report[entry].routes, `${entry} route roots`).toHaveLength(1);
  }
  for (const entry of ['memory-csr', 'memory-ssr']) {
    expect(report[entry].routes[0]).toMatchObject({
      path: '/',
      component: sourceFile(`${entry}/routes/layout`),
    });
  }
  const [two] = report.two.routes;
  expect(two).toMatchObject({
    component: sourceFile('two/routes/MainLayout'),
    error: sourceFile('two/routes/MainLayout.error'),
  });
  expect(childAt(two, '*')).toMatchObject({
    component: sourceFile('two/routes/CatchAll'),
  });
  const user = childAt(two, 'user');
  expect(user?.component).toBe('');
  expect(childAt(user, ':id')).toMatchObject({
    component: sourceFile('two/routes/User'),
    data: sourceFile('two/routes/User.data'),
    params: ['id'],
  });

  const [three] = report.three.routes;
  expect(three).toMatchObject({
    path: '/',
    component: sourceFile('three/routes/layout'),
    error: sourceFile('three/routes/error'),
    loading: sourceFile('three/routes/loading'),
    config: sourceFile('three/routes/layout.config'),
  });
  expect(childAt(childAt(three, 'user'), ':id')).toMatchObject({
    component: sourceFile('three/routes/user/[id]/page'),
    data: sourceFile('three/routes/user/[id]/page.data'),
    params: ['id'],
  });
  expect(childAt(three, 'act/:bid?')).toMatchObject({
    component: sourceFile('three/routes/act/[bid$]/page'),
    params: ['bid?'],
  });
  const auth = three.children?.find(route =>
    route.children?.some(child => child.path === 'login'),
  );
  expect(auth?.path ?? '').toBe('');
  expect(auth?.component).toEqual(sourceFile('three/routes/__auth/layout'));
  const shopGroup = auth?.children?.find(route =>
    route.children?.some(child => child.path === 'item'),
  );
  expect(shopGroup?.path ?? '').toBe('');
  expect(childAt(shopGroup, 'item')).toMatchObject({
    component: sourceFile('three/routes/__auth/__shop/item/page'),
  });
  expect(childAt(three, 'client-loader')).toMatchObject({
    data: sourceFile('three/routes/client-loader/layout.data'),
    clientData: sourceFile('three/routes/client-loader/layout.data.client'),
  });
  expect(childAt(three, 'error')).toMatchObject({
    component: '',
    error: sourceFile('three/routes/error/error'),
  });
  expect(childAt(three, 'user/profile/name')).toMatchObject({
    component: sourceFile('three/routes/user.profile.name/layout'),
    config: sourceFile('three/routes/user.profile.name/layout.config'),
  });
  expect(three.children?.filter(route => route.path === 'shop')).toEqual([
    expect.objectContaining({
      component: sourceFile('three/routes/CustomShop'),
    }),
  ]);
  expect(two.children?.some(route => route.path === 'shop')).toBe(false);
});
