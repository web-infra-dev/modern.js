import { useContext } from 'react';
import { ThemeContext } from '../theme';

export default function AccountPage() {
  const theme = useContext(ThemeContext);
  return (
    <>
      <h1>Account settings</h1>
      <label>
        Theme
        <select name="theme" defaultValue={theme ?? 'light'}>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      {process.env.NODE_ENV === 'development' && (
        <a
          id="account-help"
          href={`${process.env.ASSET_PREFIX}/static/account-help.txt`}
        >
          Account help
        </a>
      )}
    </>
  );
}
