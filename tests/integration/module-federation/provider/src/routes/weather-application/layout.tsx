import { useState } from 'react';
import {
  NavLink,
  Outlet,
  useLoaderData,
  useLocation,
  useOutletContext,
} from '@modern-js/runtime/router';
import type { WeatherData } from '../../weather-ui';
import { WeatherContext } from './state';
import { UpdateVersion } from '../../update-version';
import '../../weather-scene.css';

export default function WeatherLayout() {
  const { label = 'Hangzhou' } = useOutletContext<{ label?: string }>();
  const { weather } = useLoaderData() as { weather: WeatherData };
  const [saved, setSaved] = useState(false);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [filter, setFilter] = useState('all');
  const [selected, setSelected] = useState(0);
  const [angle, setAngle] = useState(340);
  const { pathname } = useLocation();
  const current = pathname.includes('/favorites')
    ? 'Favorites'
    : pathname.includes('/forecast/')
      ? 'Forecast detail'
      : pathname.includes('/forecast')
        ? '5-day forecast'
        : 'Overview';
  return (
    <WeatherContext.Provider
      value={{
        label,
        weather,
        saved,
        setSaved,
        favorites,
        toggleFavorite: day =>
          setFavorites(value =>
            value.includes(day)
              ? value.filter(item => item !== day)
              : [...value, day],
          ),
        filter,
        setFilter,
        selected,
        setSelected,
        angle,
        setAngle,
      }}
    >
      <section
        className="weather-scene weather-application"
        data-testid="weather-application"
      >
        <div className="weather-app-layout">
          <header className="weather-app-header">
            <p>MY WEATHER / HANGZHOU</p>
            <h1>{label}</h1>
            <UpdateVersion />
          </header>
          <nav className="weather-app-nav" aria-label="Weather pages">
            <NavLink
              to="overview"
              className={({ isActive }) =>
                isActive || current === 'Overview' ? 'active' : undefined
              }
            >
              Overview
            </NavLink>
            <NavLink to="forecast">5-day forecast</NavLink>
            <NavLink to="favorites">
              Favorites{' '}
              <span data-testid="favorite-count">
                {favorites.length + Number(saved)}
              </span>
            </NavLink>
          </nav>
          <div data-testid="weather-page-label">{current}</div>
          <main>
            <Outlet />
          </main>
        </div>
      </section>
    </WeatherContext.Provider>
  );
}
