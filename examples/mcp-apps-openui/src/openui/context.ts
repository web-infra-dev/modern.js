import { createContext, useContext } from 'react';
import type { Build } from '../../shared/metrics';

interface BuildContext {
  builds: Build[];
  current: Build;
  select: (build: Build) => void;
  readLog: (id: number) => Promise<string>;
}

export const BuildData = createContext<BuildContext | null>(null);

export function useBuilds() {
  return useContext(BuildData)!;
}
