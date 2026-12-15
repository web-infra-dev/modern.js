import { applyBaseConfig } from '../../utils/applyBaseConfig';

export default applyBaseConfig({
  server: {
    ssr: true,
    routes: {
      index: {
        route: '/',
        resHeaders:
          process.env.NODE_ENV === 'production'
            ? { 'Content-Security-Policy': "script-src 'nonce-test-nonce'" }
            : {},
      },
    },
  },
  security: {
    nonce: 'test-nonce',
  },
});
