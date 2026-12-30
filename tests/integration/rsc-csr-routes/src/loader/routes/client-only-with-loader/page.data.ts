export const loader = ({ request }: { request: Request }) => {
  const visitor = request.headers
    .get('cookie')
    ?.match(/(?:^|;\s*)visitor=([^;]+)/)?.[1];
  return { message: `Welcome, ${visitor ?? 'guest'}` };
};
