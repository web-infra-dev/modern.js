import { loadRemote } from '@module-federation/enhanced/runtime';
import { createReactRemote } from '@modern-js/runtime/mf';
import { HostLocalStateBadge } from './HostLocalStateBadge';

const RemoteWeather = createReactRemote<{ local: boolean }>({
  remote: () => loadRemote('provider/Weather'),
  loading: <p role="status">Loading weather…</p>,
  fallback: ({ error }) => <p role="alert">{error.message}</p>,
});

export default function StaticWeatherPage() {
  return (
    <main className="weather-scene">
      <HostLocalStateBadge />
      <RemoteWeather local />
    </main>
  );
}
