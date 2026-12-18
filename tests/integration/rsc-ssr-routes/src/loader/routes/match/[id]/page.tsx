import type { LoaderResult } from './page.data';

export default function MatchedPage({
  loaderData,
  matches,
}: {
  loaderData?: LoaderResult;
  matches: { params: { id: string } }[];
}) {
  const lastMatch = matches[matches.length - 1];
  return (
    <div>
      <p>
        Matched ID: <span className="matched-id">{lastMatch.params.id}</span>
      </p>
      <p>
        Loaded ID:{' '}
        <span className="loaded-id">
          {loaderData?.matchedId ?? 'Not loaded'}
        </span>
      </p>
    </div>
  );
}
