import hello from 'bff-api-app/api/index';
import { configure } from 'bff-api-app/runtime';
import { useLoader } from '../useLoader';

configure({ setDomain: () => process.env.MODERN_BFF_API_ORIGIN! });

const App = () => {
  const { data, loading } = useLoader(() =>
    hello({ query: { personalized: '1' } }),
  );
  return <div className="hello">{loading ? 'Loading…' : data?.message}</div>;
};

export default App;
