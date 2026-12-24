import { type LoaderFunctionArgs, defer } from '@modern-js/runtime/router';
import type { User } from './page';

export default async ({ params }: LoaderFunctionArgs) => {
  const userId = params.id;
  const dataUrl = process.env.STREAMING_TEST_DATA_URL;
  const user: Promise<User> =
    userId === 'held' && dataUrl
      ? fetch(dataUrl).then(response => response.json())
      : new Promise(resolve => {
          setTimeout(() => resolve({ name: `user${userId}`, age: 18 }), 1000);
        });
  return defer({ data: user });
};
