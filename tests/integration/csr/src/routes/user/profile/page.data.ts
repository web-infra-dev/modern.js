import type { ActionFunction, LoaderFunction } from '@modern-js/runtime/router';

const profileName = 'profile-name';

export const loader: LoaderFunction = () => sessionStorage.getItem(profileName);

export const action: ActionFunction = async ({ request }) => {
  const formData = await request.formData();
  const name = String(formData.get('name') ?? '').trim();
  sessionStorage.setItem(profileName, name);
  return null;
};
