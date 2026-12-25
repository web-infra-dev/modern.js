import { useEffect, useState } from 'react';
import { useSearchParams } from '@modern-js/runtime/router';
import { createReactRemote } from '@modern-js/runtime/mf';
import { ReactRemote } from '@module-federation/bridge-react';
import { loadRemote } from '@module-federation/enhanced/runtime';
import AirQuality from 'provider/AirQualityApp';

const memoryRoute = { entryPath: '/' };
const sources = [
  {
    name: 'current',
    id: 'CurrentWeatherApp',
    remote: () => loadRemote('provider/CurrentWeatherApp'),
  },
  {
    name: 'loader',
    id: 'WeatherForecastApp',
    remote: () =>
      loadRemote<typeof import('provider/WeatherForecastApp')>(
        'provider/WeatherForecastApp',
      ),
  },
  { name: 'preloaded', id: 'AirQualityApp', remote: () => AirQuality },
] as const;
const forms = sources.map(source => ({
  ...source,
  Factory: createReactRemote<{ label: string }>({
    remote: source.remote,
    memoryRoute,
  }),
}));
const ClientOnly = createReactRemote({
  remote: () => {
    if (typeof window === 'undefined')
      throw new Error('BRIDGE_NO_SSR_LOADER_CALLED');
    return AirQuality;
  },
  noSSR: true,
  memoryRoute,
  loading: (
    <p data-testid="bridge-client-placeholder">
      Waiting for client-only air report
    </p>
  ),
});

export default function BridgeSSR() {
  const [params] = useSearchParams();
  const api = params.get('api') === 'declarative' ? 'declarative' : 'factory';
  const [label, setLabel] = useState('Hangzhou');
  const [mounted, setMounted] = useState(true);
  useEffect(() => {
    document.documentElement.dataset.bridgeHostReady = 'true';
    return () => {
      delete document.documentElement.dataset.bridgeHostReady;
    };
  }, []);
  return (
    <main>
      <h1>Bridge input contracts</h1>
      <button
        type="button"
        data-testid="bridge-rename"
        onClick={() =>
          setLabel(value =>
            value === 'Hangzhou' ? 'Hangzhou · West Lake' : 'Hangzhou',
          )
        }
      >
        Rename location
      </button>
      <div>
        {forms.map(({ name, remote, Factory }) => (
          <div key={name} data-testid={`bridge-input-${name}`}>
            {mounted &&
              (api === 'factory' ? (
                <Factory label={label} />
              ) : (
                <ReactRemote
                  remote={remote}
                  memoryRoute={memoryRoute}
                  props={{ label }}
                />
              ))}
          </div>
        ))}
      </div>
      <details className="weather-board-info">
        <summary>Client-only &amp; mount controls</summary>
        <button
          type="button"
          data-testid="bridge-toggle"
          onClick={() => setMounted(value => !value)}
        >
          {mounted ? 'Disconnect' : 'Reconnect'} weather panels
        </button>
        <section data-testid="bridge-client-only">
          <ClientOnly label="Travel air quality" />
        </section>
      </details>
    </main>
  );
}
