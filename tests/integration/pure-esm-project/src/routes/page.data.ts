import { defer } from '@modern-js/runtime/router';
import { useHonoContext } from '@modern-js/server-runtime';

export const loader = () => {
  const ctx = useHonoContext();

  const url = ctx.req.url;
  const parsedUrl = new URL(url);
  const name = parsedUrl.searchParams.get('name');

  const dataUrl = process.env.PURE_ESM_TEST_DATA_URL;
  const data = dataUrl
    ? fetch(dataUrl)
        .then(response => response.text())
        .then(suffix => ({ name: `${name}${suffix}`, age: 18 }))
    : Promise.resolve({ name, age: 18 });

  return defer({ data });
};
