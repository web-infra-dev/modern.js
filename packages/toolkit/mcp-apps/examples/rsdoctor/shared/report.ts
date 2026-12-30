export const sample = 'rsdoctor://sample';
export const scopes = ['all', 'initial', 'async'] as const;
export type Scope = (typeof scopes)[number];
export type Asset = { name: string; bytes: number; initial: boolean | null };
export type Item = { name: string; bytes: number };
export type Focus = { asset: string; count: number; modules: Item[] };
export type Timing = { name: string; ms: number };
export type Package = Item & { version: string; versions: number };
export type Issue = {
  code: string;
  level: string;
  title: string;
  description?: string;
};
export const sections = [
  'chunkGraph',
  'moduleGraph',
  'summary',
  'packageGraph',
  'errors',
] as const;
export type Section = (typeof sections)[number];
export type Data = {
  chunkGraph: {
    rows: Asset[];
    count: number;
    bytes: number;
    initialBytes: number;
    unclassified: number;
  };
  moduleGraph: Focus;
  summary: { timings: Timing[]; duration: number | null };
  packageGraph: { count: number; rows: Package[]; multiple: Package[] };
  errors: { count: number; rows: Issue[] };
};
export type Query = { section: Section; scope?: Scope; asset?: string };
export type Payload = { manifestUrl: string; ui: string };
export type ReadSection = (
  query: Query & { manifestUrl: string },
) => Promise<unknown>;
