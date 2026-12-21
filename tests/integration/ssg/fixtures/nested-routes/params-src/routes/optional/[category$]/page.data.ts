import { appendFileSync } from 'node:fs';

export const ssgParams = () => [
  {},
  { category: undefined },
  { category: 'news' },
];
export const loader = ({
  params,
  request,
}: {
  params: { category?: string };
  request: Request;
}) => {
  if (process.env.SSG_RENDERED_PATHS) {
    appendFileSync(
      process.env.SSG_RENDERED_PATHS,
      `${new URL(request.url).pathname}\n`,
    );
  }
  return params.category || 'all';
};
