import path from 'node:path';

export const LOCK_SCHEMA_VERSION = 1;

export interface ProcessIdentity {
  pid: number;
  processStartedAt: number;
  hostname?: string;
  bootId?: string;
}

export type LockOperation = 'dev' | 'build' | 'deploy' | 'inspect';
export type LockMode = 'shared' | 'exclusive';
export type LockState = 'starting' | 'ready' | 'running';

export interface DevLockInfo extends ProcessIdentity {
  sessionId?: string;
  schemaVersion: number;
  operation: LockOperation;
  mode: LockMode;
  state: LockState;
  port?: number;
  host?: string;
  urls?: string[];
  appDirectory: string;
  /**
   * The write set of this command: the framework-generated file directory
   * and the build output directory. Two locks conflict only when either
   * path is shared; fully disjoint write sets run in parallel. Locks from
   * older writers may miss these fields — the safe reading of an unknown
   * write set is "the whole app".
   */
  additionalDirectories?: string[];
  internalDirectory?: string;
  distDirectory?: string;
  /**
   * Whether the holder is a long-lived task (dev server, `build --watch`).
   * A persistent holder can never be waited on — queuing behind it would
   * hang forever, so a conflicting command fails fast instead.
   */
  persistent?: boolean;
  allowMultiple?: boolean;
  heartbeatAt?: number;
  /**
   * Runtime-only (never written to disk): whether the holder's identity was
   * verified via same-host real process start time. When false, kill
   * suggestions must be softened — the pid could belong to an unrelated
   * process or another container/host.
   */
  identityVerified?: boolean;
}

export function hasProcessIdentity(owner: ProcessIdentity): boolean {
  return (
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    Number.isFinite(owner.processStartedAt) &&
    owner.processStartedAt > 0 &&
    (owner.hostname === undefined || typeof owner.hostname === 'string') &&
    (owner.bootId === undefined || typeof owner.bootId === 'string')
  );
}

const isDirectory = (value: unknown): value is string =>
  typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

// Validate the fields used for liveness and conflict decisions before filtering
// holders. An unknown mode would otherwise disappear from both holder lists.
export function invalidRecordReason(record: DevLockInfo, filename: string) {
  if (!record || !Number.isSafeInteger(record.schemaVersion)) {
    return 'Invalid lock format';
  }
  if (record.schemaVersion !== LOCK_SCHEMA_VERSION) {
    return 'Unsupported lock version. Use a compatible CLI';
  }
  if (!hasProcessIdentity(record) || filename !== `${record.pid}.lock`) {
    return 'Invalid lock identity';
  }
  const {
    operation,
    mode,
    persistent,
    internalDirectory,
    distDirectory,
    additionalDirectories,
  } = record;
  const expectedMode = operation === 'dev' ? 'shared' : 'exclusive';
  if (
    !['dev', 'build', 'deploy', 'inspect'].includes(operation) ||
    mode !== expectedMode ||
    (persistent !== undefined && typeof persistent !== 'boolean')
  ) {
    return 'Invalid lock operation or mode';
  }
  // Missing roots from older writers are treated as overlapping the whole app.
  if (
    (internalDirectory !== undefined && !isDirectory(internalDirectory)) ||
    (distDirectory !== undefined && !isDirectory(distDirectory)) ||
    (additionalDirectories !== undefined &&
      (!Array.isArray(additionalDirectories) ||
        !additionalDirectories.every(isDirectory)))
  ) {
    return 'Invalid lock directories';
  }
}
