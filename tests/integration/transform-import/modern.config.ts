import {
  type AppUserConfig,
  appTools,
  defineConfig,
} from '@modern-js/app-tools';

const widgetImports = [
  {
    libraryName: 'fixture-widgets',
    customName: 'fixture-widgets/components/{{ kebabCase member }}',
    customStyleName: 'fixture-widgets/themes/{{ kebabCase member }}.css',
  },
] satisfies NonNullable<AppUserConfig['source']>['transformImport'];

export default defineConfig({
  plugins: [appTools()],
  source: {
    transformImport: widgetImports,
  },
  performance: {
    buildCache: false,
  },
});
