import {
  useFetcher,
  useLoaderData,
  useParams,
} from '@modern-js/runtime/router';

const Page = () => {
  const params = useParams<{
    id: string;
  }>();
  const savedName = useLoaderData() as string | null;
  const fetcher = useFetcher();

  return (
    <div>
      <span data-testid="user-profile-id">item page, param is {params.id}</span>
      <output aria-label="Saved display name">
        {savedName ?? 'Not saved yet'}
      </output>
      <form
        onSubmit={event => {
          event.preventDefault();
          const name = new FormData(event.currentTarget).get('name');
          fetcher.submit(
            { name },
            { method: 'post', encType: 'application/json' },
          );
        }}
      >
        <label>
          Display name <input name="name" required />
        </label>
        <button type="submit" disabled={fetcher.state !== 'idle'}>
          Save name
        </button>
      </form>
    </div>
  );
};

export default Page;
