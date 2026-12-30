import { createContext, use, useState, type ReactNode } from 'react';
import type {
  Data,
  Query,
  ReadSection,
  Scope,
  Section,
} from '../../shared/report';

type Result<T> = { data: T; error?: never } | { error: string; data?: never };
function createReader(manifestUrl: string, read: ReadSection) {
  const cache = new Map<string, Promise<Result<unknown>>>();
  return <K extends Section>(
    section: K,
    options: Omit<Query, 'section'> = {},
  ) => {
    const key = JSON.stringify([section, options.scope, options.asset]);
    let task = cache.get(key);
    if (!task) {
      task = read({ manifestUrl, section, ...options })
        .then(data => ({ data }))
        .catch(err => ({
          error: err instanceof Error ? err.message : '无法加载报告分区。',
        }));
      cache.set(key, task);
    }
    return task as Promise<Result<Data[K]>>;
  };
}

const Manifest = createContext<{
  load: ReturnType<typeof createReader>;
  scope: Scope;
  asset?: string;
  selected?: string;
  select: (name: string) => void;
} | null>(null);

export function ManifestProvider({
  manifestUrl,
  read,
  scope,
  asset,
  children,
}: {
  manifestUrl: string;
  read: ReadSection;
  scope: Scope;
  asset?: string;
  children: ReactNode;
}) {
  const [load] = useState(() => createReader(manifestUrl, read));
  const [selected, select] = useState<string>();
  return (
    <Manifest.Provider value={{ load, scope, asset, selected, select }}>
      {children}
    </Manifest.Provider>
  );
}

export function useSection<K extends Section>(
  section: K,
  options?: Omit<Query, 'section'>,
) {
  const { load } = use(Manifest)!;
  return use(load(section, options));
}

export function useAssets() {
  const { scope, asset, selected, select } = use(Manifest)!;
  const { data, error } = useSection('chunkGraph', { scope, asset });
  const rows = data?.rows ?? [];
  return {
    data,
    rows,
    error,
    scope,
    select,
    current: selected ?? asset ?? rows[0]?.name,
  };
}
