import { getUser } from '@service/user';

export const get = () => {
  return getUser() ? 'hello' : '';
};
