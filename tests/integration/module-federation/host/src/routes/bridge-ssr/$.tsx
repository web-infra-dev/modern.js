import { ProducerUpdateControls } from '../../components/ProducerUpdateControls';
import { useState } from 'react';
import { createModernReactRemote } from '@modern-js/runtime/mf';
import { loadRemote } from '@module-federation/enhanced/runtime';
import { useSearchParams } from '@modern-js/runtime/router';

const WeatherApplication = createModernReactRemote<{ label: string }>({
  remote: () => loadRemote('provider/WeatherApplication'),
  loading: <p role="status">Connecting to the weather station…</p>,
  fallback: ({ retry }) => (
    <section role="alert">
      <p>The weather application is unavailable.</p>
      <button type="button" onClick={retry}>
        Reconnect weather application
      </button>
    </section>
  ),
});

export default function BridgeWeather() {
  const [params] = useSearchParams();
  const [label, setLabel] = useState('Hangzhou');
  const [mounted, setMounted] = useState(true);
  return (
    <main>
      {!params.has('labFrame') && <ProducerUpdateControls scenario="bridge" />}
      {!params.has('labFrame') && (
        <details className="weather-host-controls">
          <summary>Application controls</summary>
          <button
            type="button"
            data-testid="application-rename"
            onClick={() =>
              setLabel(value =>
                value === 'Hangzhou' ? 'Hangzhou · West Lake' : 'Hangzhou',
              )
            }
          >
            Change station label
          </button>
          <button
            type="button"
            data-testid="application-toggle"
            onClick={() => setMounted(value => !value)}
          >
            {mounted ? 'Disconnect' : 'Reconnect'} application
          </button>
        </details>
      )}
      {mounted && <WeatherApplication label={label} />}
    </main>
  );
}
