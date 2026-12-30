import { render } from '@modern-js/runtime/browser';
import { createRoot } from '@modern-js/runtime/react';
import { useEffect } from 'react';
import { showStartupStatus } from '../client-startup';

export function startWithNotice(notice: string) {
  const App = createRoot();
  function Entry() {
    useEffect(() => {
      showStartupStatus(notice);
    }, []);
    return <App />;
  }
  render(<Entry />);
}
