import { applyBaseConfig } from '../../utils/applyBaseConfig';

const copiedIcons = [
  { from: './src/assets', to: '' },
  { from: './src/assets', to: 'static' },
];

// Preserve a literal slash in the captured value for the HTML boundary probe.
const customRoutes = ['/a', '/b', '/main/:id', '/captured/:id{.+}/document'];

export default applyBaseConfig({
  output: {
    copy: copiedIcons,
  },
  server: {
    // Inside a build asset directory, but its files are user files, not
    // build assets, even with a hash-like name.
    publicDir: './static/locales',
    staticCacheControl: undefined,
    routes: { custom: { route: customRoutes } },
    ssrByEntries: {
      index: { forceCSR: true, mode: 'string' },
      custom: { mode: 'string' },
      monitors: true,
    },
    useJsonScript: true,
  },
});
