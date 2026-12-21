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

export const get = async () => {
  // A NodeNext-style `.js` specifier backed by `user.ts`. Resolve it during
  // the request so a failed resolution doesn't prevent the server from starting.
  const { getUser } = await import('../service/user.js');
  return {
    result: `${Color.Blue}-${new Service('svc').get()}-${getUser().name}`,
  };
};
