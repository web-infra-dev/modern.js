import { type LoaderFunctionArgs, defer } from '@modern-js/runtime/router';
import type { User } from './page';

export default ({ params }: LoaderFunctionArgs) => {
  const userId = params.id;
  const source = process.env.TEST_DEFERRED_USER_ORIGIN;
  if (source && Number(userId) >= 40) {
    const user = fetch(new URL(`/users/${userId}`, source)).then(response => {
      if (!response.ok)
        throw new Error(`User data unavailable: ${response.status}`);
      return response.json() as Promise<User>;
    });
    return defer({ data: user });
  }

  const user = new Promise<User>(resolve => {
    setTimeout(() => {
      resolve({
        name: `user${userId}`,
        age: 18,
      });
    }, 1000);
  });

  return defer({ data: user });
};
