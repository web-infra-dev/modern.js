import { createReactRemote } from '@module-federation/react';
import { loadRemote } from '@module-federation/enhanced/runtime';

const ErrorBoundary = (info: { error: Error; retry: () => void }) => {
  return (
    <div>
      <h2>This is ErrorBoundary Component, Something went wrong:</h2>
      <pre style={{ color: 'red' }}>{info.error.message}</pre>
    </div>
  );
};
const Loading = <div>loading...</div>;

const RemoteApp = createReactRemote({
  remote: () => loadRemote('remote/app'),
  fallback: ErrorBoundary,
  loading: Loading,
});

export default RemoteApp;
