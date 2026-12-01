import os from 'os';
import path from 'path';
import { fs } from '@modern-js/utils';

export type BuildProcessMode = 'single' | 'multi' | 'auto';

/** Environment variable that overrides the `mode` option. */
export const MODE_ENV = 'MODERN_BUILD_PROCESS_MODE';
/** Environment variable that marks the server build child process. */
export const ROLE_ENV = 'MODERN_BUILD_PROCESS_ROLE';
export const SERVER_ROLE = 'server';

export const LOG_PREFIX = '[parallel-build]';
export const CHILD_LOG_PREFIX = '[server-build]';

export const DEFAULT_MIN_MEMORY_GIB = 28;
export const DEFAULT_CHILD_MAX_OLD_SPACE_MB = 16384;
export const DEFAULT_CLIENT_THREAD_SHARE = 0.65;
export const DEFAULT_MAX_EFFECTIVE_CORES = 24;

export const GIB = 1024 ** 3;

export const resolveBuildProcessMode = (
  raw: string | undefined,
  fallback: BuildProcessMode = 'auto',
): BuildProcessMode => {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return fallback;
  }
  if (['single', '0', 'false', 'off'].includes(value)) {
    return 'single';
  }
  if (['multi', '1', 'true', 'on'].includes(value)) {
    return 'multi';
  }
  if (value === 'auto') {
    return 'auto';
  }
  throw new Error(
    `${LOG_PREFIX} Invalid ${MODE_ENV}="${raw}". Expected "single", "multi" or "auto".`,
  );
};

export const isServerChildProcess = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env[ROLE_ENV] === SERVER_ROLE;

const parsePositiveByteLimit = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'max') {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed >= Number.MAX_SAFE_INTEGER
  ) {
    return undefined;
  }
  return parsed;
};

/**
 * Memory available to this process: the smaller of the host total and the
 * cgroup limit, so containers are judged by their own quota.
 */
export const resolveMemoryLimitBytes = (options?: {
  hostTotalMemBytes?: number;
  cgroupLimitFiles?: string[];
  readFile?: (filePath: string) => string;
}): number => {
  const hostTotal = options?.hostTotalMemBytes ?? os.totalmem();
  const cgroupFiles = options?.cgroupLimitFiles ?? [
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  ];
  const read =
    options?.readFile ??
    ((filePath: string) => fs.readFileSync(filePath, 'utf8'));

  let effective = hostTotal;
  for (const filePath of cgroupFiles) {
    try {
      const limit = parsePositiveByteLimit(read(filePath));
      if (limit !== undefined && limit < effective) {
        effective = limit;
      }
    } catch {
      // Non-Linux hosts or unmounted cgroup paths only expose os.totalmem().
    }
  }
  return effective;
};

export const hasUnsupportedCliFlag = (argv: string[]): boolean => {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (
      arg === '--watch' ||
      arg === '-w' ||
      arg === '--analyze' ||
      arg === '--skip-build' ||
      arg === '-s'
    ) {
      return true;
    }
  }
  return false;
};

export type DecisionReason =
  | 'child-process'
  | 'mode-single'
  | 'unsupported-command'
  | 'unsupported-cli-flag'
  | 'rsdoctor'
  | 'missing-server-environment'
  | 'unsupported-environments'
  | 'ssg'
  | 'rsc'
  | 'insufficient-memory';

export type ParallelBuildDecision =
  { enabled: true } | { enabled: false; reason: DecisionReason };

export interface DecisionInput {
  mode: BuildProcessMode;
  isChild: boolean;
  command: string | undefined;
  argv: string[];
  environmentNames: string[];
  serverEnvironmentName: string | undefined;
  ssg: boolean;
  rsc: boolean;
  rsdoctor: boolean;
  memoryLimitBytes: number;
  minMemoryBytes: number;
}

/** The decision matrix. Rules are checked in order; the first hit wins. */
export const canRunParallelBuild = (
  input: DecisionInput,
): ParallelBuildDecision => {
  if (input.isChild) {
    return { enabled: false, reason: 'child-process' };
  }
  if (input.mode === 'single') {
    return { enabled: false, reason: 'mode-single' };
  }
  if (input.command !== 'build' && input.command !== 'deploy') {
    return { enabled: false, reason: 'unsupported-command' };
  }
  if (hasUnsupportedCliFlag(input.argv)) {
    return { enabled: false, reason: 'unsupported-cli-flag' };
  }
  if (input.rsdoctor) {
    return { enabled: false, reason: 'rsdoctor' };
  }
  if (!input.serverEnvironmentName) {
    return { enabled: false, reason: 'missing-server-environment' };
  }
  const others = input.environmentNames.filter(
    name => name !== input.serverEnvironmentName,
  );
  if (others.length !== 1) {
    // No browser environment to overlap with, or extra environments
    // (worker SSR and the like) whose outputs the merge step does not know.
    return { enabled: false, reason: 'unsupported-environments' };
  }
  if (input.ssg) {
    // The server build process runs the whole CLI lifecycle, so SSG would
    // prerender a second time there, with the client output missing.
    return { enabled: false, reason: 'ssg' };
  }
  if (input.rsc) {
    return { enabled: false, reason: 'rsc' };
  }
  if (input.mode === 'auto' && input.memoryLimitBytes < input.minMemoryBytes) {
    return { enabled: false, reason: 'insufficient-memory' };
  }
  return { enabled: true };
};

/**
 * SSG is on when `output.ssgByEntries` enables any entry, or, without
 * per-entry settings, when `output.ssg` is set (the framework's own rule).
 */
export const isSSGEnabled = (output?: {
  ssg?: unknown;
  ssgByEntries?: Record<string, unknown>;
}): boolean => {
  const byEntries = output?.ssgByEntries;
  if (byEntries && Object.keys(byEntries).length > 0) {
    return Object.values(byEntries).some(Boolean);
  }
  return Boolean(output?.ssg);
};

export interface EnvironmentLike {
  output?: { target?: string };
}

/**
 * Find the server environment: the one named `server` when it targets node,
 * otherwise the only environment that targets node.
 */
export const findServerEnvironment = (
  environments: Record<string, EnvironmentLike | undefined>,
): string | undefined => {
  const named = environments.server;
  if (named && (!named.output?.target || named.output.target === 'node')) {
    return 'server';
  }
  const nodeTargets = Object.entries(environments).filter(
    ([, env]) => env?.output?.target === 'node',
  );
  return nodeTargets.length === 1 ? nodeTargets[0][0] : undefined;
};

export const stripMaxOldSpaceOption = (nodeOptions = ''): string =>
  nodeOptions
    .replace(/--max[-_]old[-_]space[-_]size(?:=\S+|\s+\S+)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export interface ResourceEnvInput {
  baseEnv: NodeJS.ProcessEnv;
  availableParallelism?: number;
  maxEffectiveCores: number;
  clientThreadShare: number;
  childMaxOldSpaceMB: number;
}

/**
 * Split the Rayon thread pool between the two processes and bound the child
 * heap. Rspack reads `RAYON_NUM_THREADS` once per process.
 */
export const buildProcessResourceEnv = (
  input: ResourceEnvInput,
): { mainRayonThreads: string; childEnv: NodeJS.ProcessEnv } => {
  const rawParallelism =
    input.availableParallelism ?? os.availableParallelism();
  const effectiveCores = Math.max(
    2,
    Math.min(rawParallelism, input.maxEffectiveCores),
  );
  const clientThreads = Math.max(
    1,
    Math.round(effectiveCores * input.clientThreadShare),
  );
  const serverThreads = Math.max(1, effectiveCores - clientThreads);

  const baseNodeOptions = stripMaxOldSpaceOption(input.baseEnv.NODE_OPTIONS);
  const childNodeOptions = [
    baseNodeOptions,
    `--max-old-space-size=${input.childMaxOldSpaceMB}`,
  ]
    .filter(Boolean)
    .join(' ');

  return {
    mainRayonThreads: String(clientThreads),
    childEnv: {
      ...input.baseEnv,
      [ROLE_ENV]: SERVER_ROLE,
      NODE_OPTIONS: childNodeOptions,
      RAYON_NUM_THREADS: String(serverThreads),
    },
  };
};

/** Only the config path is forwarded to the child; everything else is implied by the role. */
export const extractForwardedBuildArgs = (argv: string[]): string[] => {
  const forwarded: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '-c' || arg === '--config') && argv[i + 1]) {
      forwarded.push(arg, argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--config=')) {
      forwarded.push(arg);
    }
  }
  return forwarded;
};

const trimTrailingSlash = (value: string): string =>
  value.replace(/[\\/]+$/, '');

/** `dist` -> `dist.server-stage`; absolute paths keep their directory. */
export const getServerStageRoot = (distRoot: string): string =>
  `${trimTrailingSlash(distRoot)}.server-stage`;

/** `node_modules/.modern-js` -> `node_modules/.modern-js-server`. */
export const getServerTempDir = (tempDir: string): string =>
  `${trimTrailingSlash(tempDir)}-server`;

/**
 * Move the server bundles from the staging directory into dist. `move` is a
 * rename on the same file system, so dist never holds a partial copy.
 */
export const mergeServerStageBundles = (params: {
  stageDir: string;
  distDirectory: string;
  bundleDirName: string;
}): void => {
  const stageBundlesDir = path.join(params.stageDir, params.bundleDirName);
  if (!fs.existsSync(stageBundlesDir)) {
    throw new Error(
      `${LOG_PREFIX} Expected server bundles at ${stageBundlesDir}, but the directory does not exist.`,
    );
  }
  fs.ensureDirSync(params.distDirectory);
  const targetBundlesDir = path.join(
    params.distDirectory,
    params.bundleDirName,
  );
  fs.removeSync(targetBundlesDir);
  fs.moveSync(stageBundlesDir, targetBundlesDir);
  fs.removeSync(params.stageDir);
};
