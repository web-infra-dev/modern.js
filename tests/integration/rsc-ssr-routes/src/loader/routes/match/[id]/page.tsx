import type { LoaderResult } from './page.data';

export default function MatchedPage({
  loaderData,
  matches,
}: {
  loaderData?: LoaderResult;
  matches?: { params: { id?: string } }[];
}) {
  return (
    <div>
      <p>
        Matched ID:{' '}
        <span className="matched-id">
          {matches?.at(-1)?.params.id ?? 'Not matched'}
        </span>
      </p>
      <p>
        Loaded ID:{' '}
        <span className="loaded-id">
          {loaderData?.loadedId ?? 'Not loaded'}
        </span>
      </p>
    </div>
  );
}
