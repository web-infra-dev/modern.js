import stationIcon from './station.svg';
import './weather-scene.css';
import { checkDataFailure } from './data-failure';
import { useEffect, useState, type ReactNode } from 'react';
import { forecastDays, type ForecastDay } from './weather-days';
import { UpdateVersion } from './update-version';
import { fixture, type WeatherData } from './weather-fixture';
export { fixture, type WeatherData } from './weather-fixture';

function useClientReady() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready;
}

export function WeatherIcon({ rainy = false }: { rainy?: boolean }) {
  return (
    <span
      className="weather-icon"
      aria-label={rainy ? 'Showers' : 'Partly cloudy'}
    >
      {rainy ? '☂' : '⛅'}
    </span>
  );
}

export function CurrentWeather({
  mfData,
  local = false,
  labFailure,
  saved: controlledSaved,
  onSavedChange,
  location = 'Hangzhou',
}: {
  mfData?: WeatherData;
  local?: boolean;
  labFailure?: string;
  saved?: boolean;
  onSavedChange?: (saved: boolean) => void;
  location?: string;
}) {
  const [fetchedData, setData] = useState<WeatherData>();
  const data = local ? fixture : (mfData ?? fetchedData);
  const [error, setError] = useState<Error>();
  const ready = useClientReady();
  const [localSaved, setSaved] = useState(false);
  const saved = controlledSaved ?? localSaved;
  useEffect(() => {
    if (!local && !mfData) {
      checkDataFailure({ labFailure })
        .then(() => fetch(`${process.env.MF_LAB_API}/weather`))
        .then(response => {
          if (!response.ok) throw new Error('Weather API request failed');
          return response.json();
        })
        .then(setData)
        .catch(setError);
    }
  }, []);
  if (error) throw error;
  return (
    <section
      className="current-weather"
      data-testid="weather-current"
      data-source={data?.source || 'pending'}
    >
      <span className="location-label">
        <img
          className="location-icon"
          src={stationIcon}
          alt=""
          data-testid="weather-station-icon"
        />{' '}
        My location
      </span>
      <h1>{location}</h1>
      <UpdateVersion />
      <div
        className="current-temperature"
        key={data ? 'temperature-data' : 'temperature-pending'}
        {...(data ? { elementtiming: 'weather-temperature' } : {})}
      >
        {data ? (
          <span key="data">{data.temperature}</span>
        ) : (
          <span key="pending">—</span>
        )}
        <sup>°</sup>
      </div>
      {data ? (
        <p key="condition-data" {...{ elementtiming: 'weather-condition' }}>
          {data.condition}
        </p>
      ) : (
        <p key="condition-pending">Waiting for weather</p>
      )}
      <p>H:30° · L:21°</p>
      <button
        type="button"
        className="weather-save"
        disabled={!ready}
        aria-pressed={saved}
        onClick={() => {
          setSaved(!saved);
          onSavedChange?.(!saved);
        }}
        data-testid="weather-save"
      >
        {saved ? 'Station saved' : 'Save station'}
      </button>
      <small className="weather-source">
        {data?.source || 'No data yet'}
        {data?.requestId ? ` · Request #${data.requestId}` : ''}
      </small>
    </section>
  );
}

export function HourlyWeather({
  selected: controlledSelected,
  onSelectedChange,
  attribution = 'Dynamic remote · Rslib',
}: {
  selected?: number;
  onSelectedChange?: (selected: number) => void;
  attribution?: string;
} = {}) {
  const [localSelected, setSelected] = useState(0);
  const selected = controlledSelected ?? localSelected;
  const ready = useClientReady();
  return (
    <section
      className="weather-card hourly-weather"
      data-testid="weather-hourly"
    >
      <h2>
        Hourly forecast <small>{attribution}</small>
      </h2>
      <div className="hours">
        {[30, 29, 28, 27, 26, 25, 24, 23].map((temperature, index) => (
          <button
            type="button"
            key={temperature}
            disabled={!ready}
            aria-pressed={selected === index}
            onClick={() => {
              setSelected(index);
              onSelectedChange?.(index);
            }}
          >
            <span>{index === 0 ? 'Now' : `${index + 14}:00`}</span>
            <WeatherIcon rainy={index > 4} />
            <b>{temperature}°</b>
          </button>
        ))}
      </div>
      <p className="card-caption">
        {selected === 0 ? 'Now' : `${selected + 14}:00`} · {30 - selected}° ·
        Brief showers this evening.
      </p>
    </section>
  );
}

export function DaysWeather({
  days = forecastDays,
  renderDay,
  attribution = 'Static nested · Modern',
}: {
  days?: ForecastDay[];
  renderDay?: (day: ForecastDay) => ReactNode;
  attribution?: string;
} = {}) {
  return (
    <section className="weather-card days-weather" data-testid="weather-days">
      <h2>
        5-day forecast <small>{attribution}</small>
      </h2>
      {days.map(day => (
        <div className="day-row" key={day.id}>
          <b>{renderDay ? renderDay(day) : day.day}</b>
          <WeatherIcon rainy={day.rainy} />
          <span>{day.low}°</span>
          <strong>{day.high}°</strong>
        </div>
      ))}
    </section>
  );
}

export function WindWeather({
  angle: controlledAngle,
  onAngleChange,
  attribution = 'Dynamic nested · Rslib',
}: {
  angle?: number;
  onAngleChange?: (angle: number) => void;
  attribution?: string;
} = {}) {
  const [localAngle, setAngle] = useState(340);
  const angle = controlledAngle ?? localAngle;
  const ready = useClientReady();
  return (
    <section className="weather-card wind-weather" data-testid="weather-wind">
      <h2>
        Wind <small>{attribution}</small>
      </h2>
      <div className="wind-body">
        <p>
          Speed <b>4 km/h</b>
        </p>
        <p>
          From <b data-testid="wind-angle">{angle}°</b>
        </p>
        <span className="wind-map-label">Wind flow simulation</span>
      </div>
      <label className="wind-control">
        Wind direction
        <input
          aria-label="Adjust wind direction"
          type="range"
          min="0"
          max="360"
          value={angle}
          disabled={!ready}
          onChange={event => {
            setAngle(Number(event.target.value));
            onAngleChange?.(Number(event.target.value));
          }}
        />
      </label>
    </section>
  );
}
