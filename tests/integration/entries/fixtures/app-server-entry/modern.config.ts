import { appTools, defineConfig } from '@modern-js/app-tools';

const profile = process.env.ENTRIES_PROFILE ?? 'server';
const explicitCustomEntry = true;
const sources = {
  server: { mainEntryName: 'custom-ssr' },
  app: { entriesDir: './src/app-root', mainEntryName: 'runtime-data' },
  routes: { entriesDir: './src/routes-root' },
  'custom-routes': { entriesDir: './src/custom-routes-root' },
  named: { entriesDir: './src/named' },
  manual: { entriesDir: './src/manual' },
  explicit: {
    entriesDir: './src/explicit-scan',
    disableDefaultEntries: true,
    entries: {
      index: './src/explicit/home/App.tsx',
      'entry-1': {
        entry: './src/explicit/billing/App.tsx',
        customEntry: explicitCustomEntry,
      },
      'entry-2': {
        entry: './src/explicit/reports/routes',
        customEntry: explicitCustomEntry,
      },
    },
  },
};

export default defineConfig({
  source: sources[profile as keyof typeof sources],
  server: {
    ssr: profile === 'server' ? { mode: 'string' } : false,
    ssrByEntries:
      profile === 'explicit'
        ? { 'entry-1': { mode: 'string' }, 'entry-2': { mode: 'string' } }
        : undefined,
  },
  plugins: [appTools()],
});
