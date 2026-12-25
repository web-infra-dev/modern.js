import { useHonoContext } from '@modern-js/server-runtime';
import { getUser } from '@service/user';
import { add } from 'lodash-es';

export const get = () => {
  const context = useHonoContext();
  const parsedUrl = new URL(context.req.url);
  const increment = Number(parsedUrl.searchParams.get('increment') ?? 2);

  return {
    company: 'bytedance',
    addRes: add(1, increment),
    url: parsedUrl.pathname + parsedUrl.search,
    user: getUser().name,
  };
};
