<p align="center">
  <a href="https://modernjs.dev" target="blank"><img src="https://lf3-static.bytednsdoc.com/obj/eden-cn/ylaelkeh7nuhfnuhf/modern-website/modern-logo.svg" width="300" alt="Modern.js Logo" /></a>
</p>

# @modern-js/plugin-parallel-build

Builds the `client` and `server` environments of a Modern.js SSR application in two processes.

By default both Rspack compilers run inside one Node.js process and share a single main thread and V8 heap, so JavaScript loaders, plugin hooks and garbage collection of one compiler stall the other. With this plugin the main process builds the client, a child process builds the server, and the server bundles are moved into `dist/bundles` once both finish.

## Usage

```ts
// modern.config.ts
import { appTools, defineConfig } from '@modern-js/app-tools';
import { parallelBuildPlugin } from '@modern-js/plugin-parallel-build';

export default defineConfig({
  plugins: [appTools(), parallelBuildPlugin({ mode: 'auto' })],
});
```

`MODERN_BUILD_PROCESS_MODE=single|multi|auto` overrides the `mode` option, for example in CI.

## When it falls back to a single process

The plugin keeps the current single-process build when any of these holds: the command is not `build` or `deploy`; `--watch`, `--analyze` or `--skip-build` is passed; `RSDOCTOR=true`; there is no server environment, or there are environments other than client and server; SSG or RSC is enabled; `mode` is `auto` and the available memory is below `minMemoryGiB`.

## Options

| Option                | Default           | Description                                                                          |
| --------------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `mode`                | `'auto'`          | `single` never splits, `multi` always splits, `auto` splits when memory allows       |
| `minMemoryGiB`        | `28`              | Minimum available memory for `auto` mode; the smaller of host total and cgroup limit |
| `childMaxOldSpaceMB`  | `16384`           | V8 heap limit of the server build process                                            |
| `clientThreadShare`   | `0.65`            | Share of the Rspack thread pool kept by the client build                             |
| `maxEffectiveCores`   | `24`              | Upper bound of cores considered when splitting the thread pool                       |
| `childExcludePlugins` | `[]`              | Constructor names of Rspack plugins to drop from the server build process            |
| `cliPath`             | `process.argv[1]` | CLI entry used to start the server build process                                     |

Plugins that must run once per build (bundle analyzers, reporters) can also check `isServerChildProcess()` exported by this package, or the `MODERN_BUILD_PROCESS_ROLE=server` environment variable.

## Documentation

- [English Documentation](https://modernjs.dev/en)
- [中文文档](https://modernjs.dev)

## Contributing

Please read the [Contributing Guide](https://github.com/web-infra-dev/modern.js/blob/main/CONTRIBUTING.md).

## License

Modern.js is [MIT licensed](https://github.com/web-infra-dev/modern.js/blob/main/LICENSE).
