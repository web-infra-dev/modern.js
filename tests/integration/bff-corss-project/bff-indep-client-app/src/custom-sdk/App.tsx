import hello from 'bff-api-app/api/index';
import { configure } from 'bff-api-app/runtime';
import { useLoader } from '../useLoader';

const enableInterceptor = true;

configure({
  setDomain: () => process.env.MODERN_BFF_API_ORIGIN!,
  interceptor: enableInterceptor
    ? request =>
        async (...args) => {
          const response = await request(...args);
          const data = await response.json();
          data.message = `Custom SDK: ${data.message}`;
          return data;
        }
    : undefined,
});

const App = () => {
  const { data, loading } = useLoader(hello);
  return <div className="hello">{loading ? 'Loading…' : data?.message}</div>;
};

export default App;
