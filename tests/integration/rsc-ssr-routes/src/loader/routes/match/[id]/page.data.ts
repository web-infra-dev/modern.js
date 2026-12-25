export type LoaderResult = {
  loadedId: string;
};

export const loader = async ({
  params,
}: {
  request: Request;
  params: { id: string };
}): Promise<LoaderResult> => {
  return { loadedId: `loader:${params.id}` };
};
