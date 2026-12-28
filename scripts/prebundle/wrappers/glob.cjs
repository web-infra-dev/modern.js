// Both @modern-js/utils and @modern-js/utils/glob expose the callable glob 7 API.
const { EventEmitter } = require('node:events');
const { isAbsolute, relative } = require('node:path');
const { glob: upstream } = require('glob/raw');

const windows = process.platform === 'win32';
const normalize = value => (windows ? value.replaceAll('\\', '/') : value);

function walkOptions(pattern, options) {
  const normalized = normalize(pattern);
  return {
    ...options,
    nocase: options.nocase ?? false,
    windowsPathsNoEscape: windows,
    dotRelative: normalized.startsWith('./'),
    mark:
      options.mark || (!options.absolute && /\/(?:$|[,}])/.test(normalized)),
  };
}

module.exports = function createGlob(Minimatch) {
  function matcher(pattern, options) {
    return new Minimatch(normalize(pattern), {
      ...options,
      nonegate: true,
      nocomment: true,
      braceExpandMax: 10_000,
    });
  }

  class GlobBase extends EventEmitter {
    #minimatch;

    constructor(pattern, options) {
      super();
      if (typeof pattern !== 'string') throw new TypeError('invalid pattern');
      this.pattern = pattern;
      this.options = options;
      this.aborted = false;
      // glob 14 maintains its own traversal cache. Keep the caller's references.
      this.cache = options.cache ?? {};
      this.statCache = options.statCache ?? {};
      this.symlinks = options.symlinks ?? {};
      this.realpathCache = options.realpathCache ?? {};
    }

    // Avoid parsing the pattern twice unless a caller needs the legacy matcher.
    get minimatch() {
      return (this.#minimatch ??= matcher(this.pattern, this.options));
    }

    finish(matches) {
      const { options, pattern } = this;
      // glob 7 applies nonull and nounique to each brace alternative. Reuse
      // the results of the same walk instead of scanning the filesystem again.
      if (
        (options.nonull || options.nounique) &&
        (!matches.length || this.minimatch.globSet.length > 1)
      ) {
        const ignores = []
          .concat(options.ignore ?? [])
          .map(p => matcher(p, { dot: true }));
        const files =
          options.absolute && !isAbsolute(pattern)
            ? matches.map(file =>
                normalize(relative(options.cwd || process.cwd(), file)),
              )
            : matches;
        const found = [];
        for (const part of this.minimatch.globSet) {
          const test = matcher(part, { ...options, nobrace: true });
          const start = found.length;
          for (const [i, file] of files.entries()) {
            if (
              test.match(file) ||
              (part.endsWith('/') && test.match(file + '/'))
            ) {
              found.push(matches[i]);
            }
          }
          if (
            options.nonull &&
            found.length === start &&
            !ignores.some(m => m.match(part))
          ) {
            found.push(part);
          }
        }
        matches = options.nounique ? found : [...new Set(found)];
      }
      return options.nosort
        ? matches
        : matches.sort((a, b) => a.localeCompare(b, 'en'));
    }
  }

  class GlobSync extends GlobBase {
    constructor(pattern, options = {}) {
      if (!pattern) throw new Error('must provide pattern');
      super(pattern, options);
      const matches = upstream.sync(pattern, walkOptions(pattern, options));
      this.found = this.finish(matches.map(normalize));
    }
  }

  class Glob extends GlobBase {
    constructor(pattern, options = {}, callback) {
      if (typeof options === 'function') {
        callback = options;
        options = {};
      }
      super(pattern, options);
      this.found = [];
      if (callback) {
        this.once('error', callback);
        this.once('end', matches => callback(null, matches));
      }

      // The legacy API returns an event emitter even when a callback is provided.
      this.controller = new AbortController();
      this.stream = upstream.stream(pattern, {
        ...walkOptions(pattern, options),
        signal: this.controller.signal,
      });
      this.stream.once('error', error => {
        if (this.aborted) return;
        this.aborted = true;
        this.emit('error', error);
      });
      this.stream.on('data', path => {
        if (this.aborted) return;
        const match = normalize(path);
        this.found.push(match);
        this.emit('match', match);
      });
      this.stream.on('end', () => {
        if (this.aborted) return;
        this.found = this.finish(this.found);
        this.emit('end', this.found);
      });
    }

    pause() {
      this.stream.pause();
    }

    resume() {
      this.stream.resume();
    }

    abort() {
      if (this.aborted) return;
      this.aborted = true;
      this.controller.abort();
      this.emit('abort');
    }
  }

  function glob(pattern, options, callback) {
    if (options?.sync) {
      if (callback) throw new TypeError('callback provided to sync glob');
      return glob.sync(pattern, options);
    }
    return new Glob(pattern, options ?? {}, callback);
  }

  glob.glob = glob;
  glob.Glob = Glob;
  glob.GlobSync = GlobSync;
  glob.sync = (pattern, options) => {
    if (typeof options === 'function')
      throw new TypeError('callback provided to sync glob');
    return new GlobSync(pattern, options ?? {}).found;
  };
  glob.hasMagic = (pattern, options) =>
    matcher(pattern, { ...options, magicalBraces: true }).hasMagic();

  return glob;
};
