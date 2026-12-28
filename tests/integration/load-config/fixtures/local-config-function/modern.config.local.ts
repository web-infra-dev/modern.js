import { defineConfig } from '@modern-js/app-tools';

export default defineConfig(({ env }) => ({
  html: { title: `Handbook (${env})` },
}));
