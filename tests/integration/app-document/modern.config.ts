import type { AppTools, CliPlugin } from '@modern-js/app-tools';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

const partialScript = (position: string, step: string) =>
  `<script data-document-partial="${position}">
    var data = document.documentElement.dataset;
    data.partialOrder = (data.partialOrder || '') + '${step}';
  </script>`;

const documentPartials = (): CliPlugin<AppTools> => ({
  name: 'document-partials',
  setup: api => {
    api.modifyHtmlPartials(({ entrypoint, partials }) => {
      if (entrypoint.entryName === 'sub') {
        partials.top.append(partialScript('top', 'T'));
        partials.head.append(partialScript('head', 'H'));
        partials.body.append(partialScript('body', 'B'));
      }
    });
  },
});

export default applyBaseConfig({
  tools: { htmlPlugin: true },
  source: {
    alias: {
      '../test/App$': './src/utils/aliasModule',
    },
  },
  server: {
    ssrByEntries: {
      test: {
        mode: 'string',
      },
    },
  },
  html: {
    mountId: 'document-app',
    favicon: './static/a.icon',
    title: 'test-title',
  },
  plugins: [documentPartials()],
});
