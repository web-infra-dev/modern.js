import type { LoaderFunction } from '@modern-js/runtime/router';
import { readFile } from './utils.server';

const loader: LoaderFunction = async ({ request }) => {
  // Keep the loader dependent on a server-only module.
  await readFile(__filename);
  const section = new URL(request.url).searchParams.get('section');
  const message =
    section === 'saved' || section === 'recent' ? section : 'user';
  return Response.json(
    { message },
    { headers: { 'x-fixture-loader': 'user-layout' } },
  );
};

export default loader;
