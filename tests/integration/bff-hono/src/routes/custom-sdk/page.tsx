import hello from '@api/lambda/index';
import { configure } from '@modern-js/plugin-bff/client';
import { useEffect, useState } from 'react';

configure({
  interceptor(request) {
    return async (url, params) => {
      const res = await request(url, params);
      const data = await res.json();
      return { ...data, message: `Custom SDK: ${data.message}` };
    };
  },
});

const Page = () => {
  const [data, setData] = useState<{ message: string }>();
  useEffect(() => {
    hello().then(res => {
      setData(res);
    });
  }, []);
  const { message = 'bff-hono' } = data || {};
  return <div className="hello">{message}</div>;
};

export default Page;
