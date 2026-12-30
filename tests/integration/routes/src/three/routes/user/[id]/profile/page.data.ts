import { modernTestActionName } from '@/common/utils';
import type { ActionFunction, LoaderFunction } from '@modern-js/runtime/router';

const storage = new Map<string, string>();
const keyFor = (id: string | undefined) => `${modernTestActionName}:${id}`;

export const loader: LoaderFunction = ({ params }) =>
  storage.get(keyFor(params.id)) ?? null;

export const action: ActionFunction = async ({ request, params }) => {
  const { name } = await request.json();
  storage.set(keyFor(params.id), name.trim().toUpperCase());
  return true;
};
