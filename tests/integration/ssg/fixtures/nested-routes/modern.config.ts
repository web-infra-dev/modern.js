import { appTools, defineConfig } from '@modern-js/app-tools';
import { ssgPlugin } from '@modern-js/plugin-ssg';

const routes = [
  '/user',
  { url: '/', headers: { cookies: 'name=modernjs' } },
  '/user/missing',
  '/user/1',
];

export default defineConfig({
  output: {
    ssgByEntries: { index: { routes } },
    ssg: false,
    polyfill: 'off',
    disableTsChecker: true,
  },
  splitChunks: false,
  plugins: [appTools(), ssgPlugin()],
});
