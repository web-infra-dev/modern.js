import { useHonoContext } from '@modern-js/server-runtime';
// NodeNext-style `.js` specifier backed by `user.ts`.
import { getUser } from '../service/user.js';

enum Color {
  Red,
  Blue,
}

class Service {
  constructor(private name: string) {}
  get() {
    return this.name;
  }
}

export const get = () => {
  const { req } = useHonoContext();
  const color = req.query('color') === 'red' ? Color.Red : Color.Blue;
  const service = new Service(req.query('name') ?? 'svc');

  return { result: `${color}-${service.get()}-${getUser().name}` };
};
