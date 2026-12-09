// Installed only in an isolated tests/node_modules/puppeteer directory.
const { appendFileSync } = require('node:fs');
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
  return browser;
}

const wrapped = {
  ...puppeteer,
  launch: (...args) => instrument('launch', args),
  connect: (...args) => instrument('connect', args),
};
module.exports = wrapped;
module.exports.default = wrapped;
