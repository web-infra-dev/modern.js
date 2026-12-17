import { useMatches } from '@modern-js/runtime/router';

export default function Page() {
  const matches = useMatches();

  return (
    <>
      <nav aria-label="Breadcrumb">
        <ol>
          {matches.map(({ id, handle }) => (
            <li key={id}>
              {(handle as { crumbs?: string } | undefined)?.crumbs ??
                'Untitled'}
            </li>
          ))}
        </ol>
      </nav>
      <h1>Profile name</h1>
    </>
  );
}
