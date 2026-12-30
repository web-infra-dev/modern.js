import { useHonoContext } from '@modern-js/server-runtime';

export default async () => {
  const { req, res } = useHonoContext();
  res.headers.set('x-id', req.query('id') ?? '1');
  return {
    message: 'Hello Modern.js',
    from: 'bff-api-app',
  };
};
