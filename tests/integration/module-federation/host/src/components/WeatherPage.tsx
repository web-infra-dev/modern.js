import { labComponent } from '../failure/components';
import { useSearchParams } from '@modern-js/runtime/router';
import { getInstance } from '@module-federation/enhanced/runtime';
import './remotes';
import { WeatherExperiments } from './WeatherExperiments';
import { HostLocalStateBadge } from './HostLocalStateBadge';
import {
  AirWeather,
  UVWeather,
  SunsetWeather,
} from '../../../provider/src/weather-cards';

const runtime = getInstance()!;
if (typeof window !== 'undefined') {
  const query = new URLSearchParams(window.location.search);
  if (
    query.get('data') === 'mf' &&
    query.get('render') === 'csr' &&
    query.get('prefetch') === '1'
  ) {
    performance.mark('weather-prefetch-start');
    void runtime
      .prefetch({
        id: 'provider/WeatherData',
        dataFetchParams: {
          isDowngrade: false,
          labFailure: query.get('failure') || '',
        },
      })
      .catch(() => {});
  }
}

const loading = <div>Connecting to weather station…</div>;
const Current = labComponent<{ local?: boolean }>(
  { loading },
  'provider/Weather',
);
const Data = labComponent({ loading }, 'provider/WeatherData');
const ClientData = labComponent(
  { loading, noSSR: true },
  'provider/WeatherData',
);
const Hourly = labComponent({ loading }, 'dynamic/WeatherHourly');
const Days = labComponent({ loading }, 'nested/WeatherDays');
const Wind = labComponent({ loading }, 'nested/WeatherWind');

export default function WeatherPage() {
  const [params] = useSearchParams();
  const scenario = params.get('scenario');
  if (
    scenario === 'replace' ||
    scenario === 'recovery' ||
    scenario === 'lifecycle' ||
    scenario === 'bridge' ||
    scenario === 'data'
  ) {
    return (
      <main>
        <WeatherExperiments name={scenario} />
      </main>
    );
  }
  const compact = params.get('compact') === '1';
  const local = params.get('data') === 'local';
  return (
    <main className="weather-scene">
      <HostLocalStateBadge />
      {params.get('focus') === 'nested' ? (
        <>
          <Current local />
          <div>
            <Days />
            <Wind />
          </div>
        </>
      ) : (
        <>
          {params.get('data') === 'mf' ? (
            params.get('render') === 'csr' ? (
              <ClientData />
            ) : (
              <Data />
            )
          ) : (
            <Current local={local} />
          )}
          {params.get('focus') !== 'current' && (
            <div>
              <Hourly />
              {!compact && (
                <>
                  <Days />
                  <Wind />
                  <AirWeather />
                  <UVWeather />
                  <SunsetWeather />
                </>
              )}
            </div>
          )}
        </>
      )}
    </main>
  );
}
