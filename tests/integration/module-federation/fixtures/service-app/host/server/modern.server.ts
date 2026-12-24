import type {} from '@modern-js/app-tools';
import { defineServerConfig } from '@modern-js/server-runtime';

export default defineServerConfig({
  mfService: {
    consumer: {
      services: {
        'provider/ServiceWeatherApplication': {
          timeoutMs: 15000,
          forwardHeaders: ['accept-language'],
          serviceHeaders: { 'x-weather-service-key': 'local-service-test-key' },
        },
      },
    },
  },
});
