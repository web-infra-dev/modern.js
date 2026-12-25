import { defer } from '@modern-js/runtime/router';
import { useHonoContext } from '@modern-js/server-runtime';

export const loader = () => {
  const ctx = useHonoContext();

  const url = ctx.req.url;
  const parsedUrl = new URL(url);
  const name = parsedUrl.searchParams.get('name');

  const dataUrl = process.env.TEST_PURE_ESM_DATA_URL;
  if (dataUrl && parsedUrl.searchParams.has('hold')) {
    const upstream = new URL(dataUrl);
    if (name !== null) upstream.searchParams.set('name', name);
    const user = fetch(upstream).then(response => response.json());
    return defer({ data: user });
  }

  const user = new Promise(resolve => {
    setTimeout(() => {
      resolve({
        name,
        age: 18,
      });
    }, 200);
  });

  return defer({ data: user });
};
