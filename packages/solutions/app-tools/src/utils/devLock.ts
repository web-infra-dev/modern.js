import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chalk, logger } from '@modern-js/utils';
import type { LockDistPathMode } from '../types/config/output';

export const LOCK_SCHEMA_VERSION = 1;

// Identity tolerance: process start time read back from the OS and the value
// recorded in the lock never match exactly (tick rounding, ps formatting).
const START_TIME_TOLERANCE_MS = 5000;
// A lock whose content is not valid JSON is corrupted, but give a short grace
// period so we never race a writer from a different (non tmp+rename) source.
const BAD_JSON_GRACE_MS = 5000;
const STRICT_MUTEX_WAIT_TOTAL_MS = 10_000;
const WARN_MUTEX_WAIT_TOTAL_MS = 0;
// How often a queued command re-enters the mutex to re-evaluate, and how
// often it reminds the user it is still waiting.
const QUEUE_POLL_MS = 1_000;
const QUEUE_LOG_INTERVAL_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 10_000;

export type { LockDistPathMode };
export type LockOperation = 'dev' | 'build' | 'deploy' | 'inspect';
export type LockMode = 'shared' | 'exclusive';
export type LockState = 'starting' | 'ready' | 'running';

export interface DevLockInfo {
  sessionId?: string;
  schemaVersion: number;
  operation: LockOperation;
  mode: LockMode;
  state: LockState;
  hostname?: string;
  bootId?: string;
  pid: number;
  processStartedAt: number;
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

export type DevLockErrorCode =
  | 'EDEV_SERVER_RUNNING'
  | 'EDEV_BLOCKED_BY_BUILD'
  | 'EBUILD_BLOCKED_BY_DEV'
  | 'EBUILD_IN_PROGRESS'
  | 'EUNSUPPORTED_LEASE'
  | 'ELOCK_QUEUE_TIMEOUT'
  | 'EDEVLOCK_BUSY';

export interface DevLockInstance {
  pid: number;
  operation: LockOperation;
  mode: LockMode;
  hostname?: string;
  port?: number;
  urls?: string[];
  startedAt: number;
  heartbeatAt?: number;
  appDirectory: string;
  /** Whether the pid's real start time on the same host confirmed identity. */
  identityVerified: boolean;
}

export class DevServerLockError extends Error {
  code: DevLockErrorCode;
  instances: DevLockInstance[];
  metaName?: string;

  constructor(
    code: DevLockErrorCode,
    message: string,
    instances: DevLockInstance[] = [],
    metaName?: string,
  ) {
    super(message);
    this.name = 'DevServerLockError';
    this.code = code;
    this.instances = instances;
    this.metaName = metaName;
  }
}

export const isDevServerLockError = (err: unknown): err is DevServerLockError =>
  err instanceof Error && err.name === 'DevServerLockError';

export const getCliCommandName = (metaName?: string): string => {
  if (!metaName || metaName === 'modern-js') {
    return 'modern';
  }
  return metaName;
};

export const getLockDirectory = (appDirectory: string, metaName: string) =>
  path.join(appDirectory, 'node_modules', '.cache', metaName, 'locks', 'v1');

const VALID_LOCK_MODES: ReadonlySet<string> = new Set([
  'warn',
  'strict',
  'off',
]);

const isLockDistPathMode = (value: unknown): value is LockDistPathMode =>
  typeof value === 'string' && VALID_LOCK_MODES.has(value);

let warnedInvalidEnvMode: string | undefined;

/**
 * Resolve the effective lock mode with precedence:
 * `MODERN_LOCK_MODE` > `output.lockDistPath` > `'warn'`.
 */
export const resolveLockMode = (
  configMode?: LockDistPathMode,
): LockDistPathMode => {
  const fromEnv = process.env.MODERN_LOCK_MODE?.trim();
  if (fromEnv) {
    if (isLockDistPathMode(fromEnv)) {
      return fromEnv;
    }
    if (warnedInvalidEnvMode !== fromEnv) {
      warnedInvalidEnvMode = fromEnv;
      logger.warn(
        `[dev-lock] ignoring invalid MODERN_LOCK_MODE="${fromEnv}" (expected "warn", "strict", or "off").`,
      );
    }
  }
  if (isLockDistPathMode(configMode)) {
    return configMode;
  }
  return 'warn';
};

/** dev|start share the dev semantics; anything else does not take a lock. */
export const normalizeLockOperation = (
  command: string | undefined,
): LockOperation | null => {
  if (command === 'dev' || command === 'start' || command === 'dev-worker') {
    return 'dev';
  }
  if (command === 'build') {
    return 'build';
  }
  if (command === 'deploy') {
    return 'deploy';
  }
  if (command === 'inspect') {
    // inspect empties `internalDirectory` on startup (it is in the analyze
    // plugin's build-commands list) and dumps configs into dist — a short
    // exclusive task.
    return 'inspect';
  }
  return null;
};

const CURRENT_HOSTNAME = os.hostname();

const readLinuxBootId = (): string | undefined => {
  if (process.platform !== 'linux') {
    return undefined;
  }
  try {
    const id = fs
      .readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8')
      .trim();
    return id || undefined;
  } catch {
    return undefined;
  }
};

const CURRENT_BOOT_ID = readLinuxBootId();

const isProcessAlive = (pid: number): boolean => {
  // A process asking about itself is alive by definition; this also keeps
  // sandboxes that guard `process.kill` on the own pid out of the picture.
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Best-effort process start time for PID-reuse detection. Returns null when
 * the platform offers no cheap way to read it (Windows), in which case
 * liveness alone decides and stale-lock handling stays fail-safe.
 */
const getProcessStartTime = (pid: number): number | null => {
  try {
    if (process.platform === 'linux') {
      // /proc/<pid> is created when the process starts.
      return fs.statSync(`/proc/${pid}`).ctimeMs;
    }
    if (process.platform === 'darwin') {
      // Force C locale so `ps -o lstart=` output is always parseable by Date.parse.
      const out = execSync(`ps -o lstart= -p ${pid}`, {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      })
        .toString()
        .trim();
      if (out) {
        const parsed = Date.parse(out);
        return Number.isNaN(parsed) ? null : parsed;
      }
    }
  } catch {
    // fall through
  }
  return null;
};

// Sample our own start time once at initialization so wall-clock sleep or
// NTP jumps never drift our self-identity across config hot restarts.
const SELF_STARTED_AT =
  getProcessStartTime(process.pid) ?? Date.now() - process.uptime() * 1000;

const selfStartedAt = () => SELF_STARTED_AT;

interface ProcessIdentityRecord {
  pid: number;
  processStartedAt: number;
  hostname?: string;
  bootId?: string;
}

type LivenessResult = {
  status: 'dead' | 'alive';
  identityVerified: boolean;
};

/**
 * Determine whether a recorded lock/mutex owner is provably dead on this host.
 *
 * Fail-safe rules:
 * - Different `hostname` (shared volume across containers/hosts): never probe
 *   local PID to delete; report alive with `identityVerified: false`.
 * - Same host on Linux with mismatched `bootId`: the host rebooted since the
 *   lock was created, so the owner is provably dead.
 * - Same host: delete only on `ESRCH` or start-time mismatch (PID reuse).
 * - Never delete based on `heartbeatAt`: paused/debugger/SIGSTOP/slept live
 *   processes stop refreshing heartbeats while remaining able to resume writes.
 */
const inspectLockLiveness = (entry: ProcessIdentityRecord): LivenessResult => {
  if (entry.hostname && entry.hostname !== CURRENT_HOSTNAME) {
    return { status: 'alive', identityVerified: false };
  }
  if (
    CURRENT_BOOT_ID &&
    entry.bootId &&
    (!entry.hostname || entry.hostname === CURRENT_HOSTNAME) &&
    entry.bootId !== CURRENT_BOOT_ID
  ) {
    return { status: 'dead', identityVerified: true };
  }
  if (!isProcessAlive(entry.pid)) {
    return { status: 'dead', identityVerified: true };
  }
  const actualStartTime = getProcessStartTime(entry.pid);
  if (actualStartTime === null) {
    // Platform cannot verify start time (Windows): keep fail-safe.
    return { status: 'alive', identityVerified: false };
  }
  if (
    Math.abs(actualStartTime - entry.processStartedAt) > START_TIME_TOLERANCE_MS
  ) {
    // The pid was reused by an unrelated process.
    return { status: 'dead', identityVerified: true };
  }
  return { status: 'alive', identityVerified: true };
};

const isSelfRecord = (entry: ProcessIdentityRecord): boolean => {
  if (entry.pid !== process.pid) {
    return false;
  }
  if (entry.hostname && entry.hostname !== CURRENT_HOSTNAME) {
    return false;
  }
  if (CURRENT_BOOT_ID && entry.bootId && entry.bootId !== CURRENT_BOOT_ID) {
    return false;
  }
  return (
    Math.abs(entry.processStartedAt - selfStartedAt()) <=
    START_TIME_TOLERANCE_MS
  );
};

const atomicWrite = (filePath: string, data: string) => {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface MutexOwner {
  hostname?: string;
  bootId?: string;
  pid: number;
  processStartedAt: number;
  token: string;
  acquiredAt: number;
}

const MUTEX_DIR_NAME = '.mutex';
const TOMBSTONE_PREFIX = '.stale-';
const CANDIDATE_PREFIX = '.mutex-candidate-';
// A mutex detached by its owner on release. Unlike a tombstone it no longer
// occupies a name any waiter can rename onto, so it is always safe to sweep.
const RELEASE_PREFIX = '.mutex-release-';

// Internal override so tests do not have to wait the full deadline.
const mutexWaitTotalMs = (defaultMs: number) => {
  const fromEnv = Number(process.env.MODERN_DEV_LOCK_MUTEX_WAIT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : defaultMs;
};

// Internal override so queueing tests do not poll at one-second granularity.
const queuePollMs = () => {
  const fromEnv = Number(process.env.MODERN_DEV_LOCK_QUEUE_POLL_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : QUEUE_POLL_MS;
};

const readMutexOwner = (mutexDir: string): MutexOwner | null => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(mutexDir, 'owner.json'), 'utf-8'),
    );
  } catch {
    return null;
  }
};

const renameQuietly = (from: string, to: string): void => {
  try {
    fs.renameSync(from, to);
  } catch {
    // ENOENT: another waiter already took it over. EEXIST/ENOTEMPTY: the
    // tombstone for this owner already exists, so this late rename is the
    // exact race the deterministic target name is there to stop — either
    // way the current `.mutex` (with its new owner) is left untouched.
  }
};

/**
 * Sweep candidate directories left behind by dead processes.
 *
 * Token tombstones (`.stale-<token>`) are deliberately never collected: a
 * waiter suspended for an arbitrary time may still hold a pre-suspension
 * read of a long-dead owner, and the tombstone occupying that exact target
 * name is the only thing preventing it from renaming the *current* holder's
 * mutex away. They are tiny and only ever created by abnormal takeovers.
 */
const cleanMutexDebris = (lockDir: string): void => {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(lockDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith(RELEASE_PREFIX)) {
      // Detached by a releaser that died before deleting it. Nothing can
      // reach it any more, so it is unconditionally collectible — and a
      // failed sweep must never abort the acquisition that triggered it.
      try {
        fs.rmSync(path.join(lockDir, entry), { recursive: true, force: true });
      } catch {
        // Left for the next sweep.
      }
      continue;
    }
    if (!entry.startsWith(CANDIDATE_PREFIX)) {
      continue;
    }
    const full = path.join(lockDir, entry);
    try {
      const owner = readMutexOwner(full);
      if (owner) {
        if (inspectLockLiveness(owner).status === 'dead') {
          fs.rmSync(full, { recursive: true, force: true });
        }
        continue;
      }
      // No owner.json yet: the creator may be alive between mkdir and the
      // owner write. The candidate name embeds its creator's pid — only
      // remove once that process is provably gone (or, for unparsable
      // names, after a generous grace period).
      const pidFromName = Number.parseInt(
        entry.slice(CANDIDATE_PREFIX.length),
        10,
      );
      if (Number.isInteger(pidFromName) && pidFromName > 0) {
        if (!isProcessAlive(pidFromName)) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } else if (Date.now() - fs.statSync(full).mtimeMs > BAD_JSON_GRACE_MS) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // debris cleanup is best-effort
    }
  }
};

export interface AcquireMutexOptions {
  maxWaitMs?: number;
  metaName?: string;
}

/**
 * Cross-process critical section. Acquisition publishes a fully-populated
 * candidate directory and atomically renames it to the fixed `.mutex` path —
 * a rename onto an existing non-empty directory fails, so winning the rename
 * is winning the mutex, and a published mutex always carries a complete
 * `owner.json` (there is no created-but-not-yet-written window).
 *
 * The only condition that allows taking over someone else's mutex is proof
 * that its owner is dead on this host; the takeover is itself an atomic rename
 * to a tombstone whose name is derived from the dead owner's token, so among
 * concurrent waiters exactly one wins and a late waiter cannot displace the
 * next owner's mutex. A live or cross-host owner is waited on and, past the
 * deadline, reported as busy — never broken.
 */
export const acquireRegistryMutex = async (
  lockDir: string,
  options: AcquireMutexOptions = {},
): Promise<string> => {
  const mutexDir = path.join(lockDir, MUTEX_DIR_NAME);
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const candidate = path.join(lockDir, `${CANDIDATE_PREFIX}${token}`);
  const deadline =
    Date.now() +
    mutexWaitTotalMs(options.maxWaitMs ?? STRICT_MUTEX_WAIT_TOTAL_MS);
  const cliName = getCliCommandName(options.metaName);
  let delay = 50;

  cleanMutexDebris(lockDir);

  for (;;) {
    // Preparing the candidate only touches paths we own — any failure here
    // (read-only cache dir, ENOSPC, …) is a real IO error and must surface
    // immediately instead of degenerating into a busy retry loop.
    try {
      fs.mkdirSync(candidate, { recursive: true });
      const owner: MutexOwner = {
        hostname: CURRENT_HOSTNAME,
        ...(CURRENT_BOOT_ID ? { bootId: CURRENT_BOOT_ID } : {}),
        pid: process.pid,
        processStartedAt: selfStartedAt(),
        token,
        acquiredAt: Date.now(),
      };
      atomicWrite(path.join(candidate, 'owner.json'), JSON.stringify(owner));
    } catch (err) {
      try {
        fs.rmSync(candidate, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      throw err;
    }

    try {
      fs.renameSync(candidate, mutexDir);
      return token;
    } catch (err) {
      try {
        fs.rmSync(candidate, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      const code = (err as NodeJS.ErrnoException).code;
      // An occupied rename target reads differently per platform
      // (EEXIST/ENOTEMPTY on POSIX, EPERM/EACCES on Windows); anything else
      // is a real IO error and must surface.
      if (
        code !== 'EEXIST' &&
        code !== 'ENOTEMPTY' &&
        code !== 'EPERM' &&
        code !== 'EACCES'
      ) {
        throw err;
      }
    }

    const owner = readMutexOwner(mutexDir);
    if (owner) {
      if (inspectLockLiveness(owner).status === 'dead') {
        renameQuietly(
          mutexDir,
          path.join(lockDir, `${TOMBSTONE_PREFIX}${owner.token}`),
        );
        continue;
      }
    } else {
      // A published mutex always contains owner.json, so a missing or
      // unreadable one can only come from manual damage or an old layout.
      // Grace it briefly, then take it over via a deterministic tombstone.
      // A vanished mutex (stat failure) falls through to the normal
      // deadline/backoff path — never into a hot spin.
      try {
        const mtime = fs.statSync(mutexDir).mtimeMs;
        if (Date.now() - mtime > BAD_JSON_GRACE_MS) {
          renameQuietly(
            mutexDir,
            path.join(
              lockDir,
              `${TOMBSTONE_PREFIX}corrupt-${Math.floor(mtime)}`,
            ),
          );
          continue;
        }
      } catch {
        // fall through to deadline check + backoff
      }
    }

    if (Date.now() >= deadline) {
      throw new DevServerLockError(
        'EDEVLOCK_BUSY',
        `Another ${cliName} process is checking this project, please retry shortly.`,
        [],
        options.metaName,
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 1.5, 500);
  }
};

export const releaseRegistryMutex = (lockDir: string, token: string): void => {
  const mutexDir = path.join(lockDir, MUTEX_DIR_NAME);
  const owner = readMutexOwner(mutexDir);
  if (!owner || owner.token !== token) {
    // Either the mutex changed hands (we were declared dead) or it is being
    // handed over right now, so its owner is momentarily unreadable. Neither
    // is ours to delete.
    return;
  }

  // Detach under our own name before deleting. A recursive delete of the
  // shared path removes `owner.json` first and only then the directory, and
  // a waiter may rename its complete candidate onto that momentarily empty
  // directory — the trailing rmdir would fail with ENOTEMPTY and take files
  // from the new owner with it. A rename is atomic: either we move the whole
  // directory out of the shared name, or we never touch it.
  const detached = path.join(lockDir, `${RELEASE_PREFIX}${token}`);
  try {
    fs.renameSync(mutexDir, detached);
  } catch {
    // Taken over or already gone between the read and the rename; whatever
    // occupies the shared name now belongs to someone else.
    return;
  }

  try {
    fs.rmSync(detached, { recursive: true, force: true });
  } catch {
    // The mutex is already released — the shared name is free. Failing to
    // delete the detached copy must not surface as an error from the command
    // that was holding it; `cleanMutexDebris` collects it on the next acquire.
  }
};

const acquireMutex = acquireRegistryMutex;
const releaseMutex = releaseRegistryMutex;

const toInstance = (lock: DevLockInfo): DevLockInstance => ({
  pid: lock.pid,
  operation: lock.operation,
  mode: lock.mode,
  hostname: lock.hostname,
  port: lock.port,
  urls: lock.urls,
  startedAt: lock.processStartedAt,
  heartbeatAt: lock.heartbeatAt,
  appDirectory: lock.appDirectory,
  identityVerified: lock.identityVerified === true,
});

/**
 * Enumerate lock files, delete stale ones (only when provably dead on this
 * host), and return the live locks held by other processes plus (when present)
 * our own lock for hot-restart reuse.
 */
const collectLiveLocks = async (lockDir: string, metaName: string) => {
  const others: DevLockInfo[] = [];
  let self: DevLockInfo | undefined;

  // The registry directory exists while we own its mutex. A failed read
  // cannot establish that the directories are safe to clean.
  const entries = fs.readdirSync(lockDir);
  for (const entry of entries) {
    if (!entry.endsWith('.lock')) {
      continue;
    }
    const filePath = path.join(lockDir, entry);

    let lock: DevLockInfo;
    try {
      lock = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (error) {
      // Exit cleanup can race the scan. All other failures leave ownership
      // unknown: strict must stop, while warn handles the diagnostic outside.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw new DevServerLockError(
        'EUNSUPPORTED_LEASE',
        `Cannot read lock ${filePath}: ${String(error)}. Verify the writer before removing it.`,
        [],
        metaName,
      );
    }

    if (
      !lock ||
      !Number.isSafeInteger(lock.schemaVersion) ||
      !Number.isSafeInteger(lock.pid) ||
      lock.pid <= 0 ||
      !Number.isFinite(lock.processStartedAt)
    ) {
      throw new DevServerLockError(
        'EUNSUPPORTED_LEASE',
        `Invalid lock identity in ${filePath}. Verify the writer before removing it.`,
        [],
        metaName,
      );
    }
    if (lock.schemaVersion > LOCK_SCHEMA_VERSION) {
      // Written by a newer CLI: never delete what we cannot understand.
      throw new DevServerLockError(
        'EUNSUPPORTED_LEASE',
        `Found a lock file written by a newer version of the CLI (${filePath}). Upgrade this CLI, or remove the file manually if you are sure no other process is running.`,
        [toInstance(lock)],
        metaName,
      );
    }

    if (isSelfRecord(lock)) {
      self = lock;
      continue;
    }

    const liveness = inspectLockLiveness(lock);
    if (liveness.status === 'dead') {
      logger.debug(`[dev-lock] removing stale lock ${filePath}`);
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // best-effort
      }
      continue;
    }

    // Fail-safe: live same-host locks, cross-host locks, and platform-unverified
    // locks (Windows) are all kept; `identityVerified` controls kill-hint safety.
    lock.identityVerified = liveness.identityVerified;
    others.push(lock);
  }

  return { others, self };
};

interface WriteSet {
  additionalDirectories?: string[];
  internalDirectory?: string;
  distDirectory?: string;
}

function physicalPath(directory: string): string {
  let current = path.resolve(directory);
  const tail: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail);
    } catch (error) {
      const parent = path.dirname(current);
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        parent === current
      ) {
        throw error;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

const writeSetsIntersect = (a: WriteSet, b: WriteSet): boolean => {
  if (
    !a.internalDirectory ||
    !b.internalDirectory ||
    !a.distDirectory ||
    !b.distDirectory
  ) {
    // Unknown write set (an older writer): assume it spans the whole app.
    return true;
  }
  const roots = (set: WriteSet) =>
    [
      set.internalDirectory!,
      set.distDirectory!,
      ...(set.additionalDirectories ?? []),
    ].map(physicalPath);
  const left = roots(a);
  const right = roots(b);
  return left.some(x => right.some(y => contains(x, y) || contains(y, x)));
};

type ConflictDecision =
  | { kind: 'proceed' }
  | { kind: 'error'; error: DevServerLockError }
  | { kind: 'wait'; holders: DevLockInfo[] };

/**
 * First step: physical conflict = write sets intersect (either directory
 * shared). Fully disjoint commands — a per-config isolation set up through
 * `output.tempDir` + `output.distPath` — run in parallel, whatever they are.
 *
 * Second step, for the conflicting ones: fail fast when the wait would be
 * unbounded (the holder is persistent) or the intent is wrong (a second bare
 * dev); wait when the holder is a finite build-like task.
 */
const decideConflict = (
  op: LockOperation,
  mine: WriteSet,
  allowMultiple: boolean,
  others: DevLockInfo[],
  metaName: string,
): ConflictDecision => {
  const conflicting = others.filter(lock => writeSetsIntersect(mine, lock));
  if (conflicting.length === 0) {
    return { kind: 'proceed' };
  }

  const exclusive = conflicting.filter(lock => lock.mode === 'exclusive');
  const shared = conflicting.filter(lock => lock.mode === 'shared');

  if (op === 'dev') {
    if (exclusive.length > 0) {
      return {
        kind: 'error',
        error: new DevServerLockError(
          'EDEV_BLOCKED_BY_BUILD',
          'A build/deploy/inspect command is currently writing the output of this project.',
          exclusive.map(toInstance),
          metaName,
        ),
      };
    }
    if (shared.length > 0 && !allowMultiple) {
      return {
        kind: 'error',
        error: new DevServerLockError(
          'EDEV_SERVER_RUNNING',
          'Another dev server is already running for this project.',
          shared.map(toInstance),
          metaName,
        ),
      };
    }
    return { kind: 'proceed' };
  }

  // build / deploy / inspect
  if (shared.length > 0) {
    return {
      kind: 'error',
      error: new DevServerLockError(
        'EBUILD_BLOCKED_BY_DEV',
        'A dev server is running for this project; stop it before building.',
        shared.map(toInstance),
        metaName,
      ),
    };
  }
  const persistentHolders = exclusive.filter(lock => lock.persistent === true);
  if (persistentHolders.length > 0) {
    return {
      kind: 'error',
      error: new DevServerLockError(
        'EBUILD_IN_PROGRESS',
        'A watch build is running for this project; stop it before building.',
        persistentHolders.map(toInstance),
        metaName,
      ),
    };
  }
  if (exclusive.length > 0) {
    // Finite build-like holders: queue behind them in strict mode, or warn in warn mode.
    return { kind: 'wait', holders: exclusive };
  }
  return { kind: 'proceed' };
};

// ---- user-facing error & warning formatting ----

const formatHeartbeatAge = (heartbeatAt?: number): string => {
  if (typeof heartbeatAt !== 'number' || !Number.isFinite(heartbeatAt)) {
    return '';
  }
  const seconds = Math.max(0, Math.round((Date.now() - heartbeatAt) / 1000));
  return `, last heartbeat ${seconds}s ago`;
};

const formatLockDiagnosticLines = (
  err: DevServerLockError,
  severity: 'error' | 'warn',
  metaName?: string,
): string[] => {
  const cliName = getCliCommandName(metaName ?? err.metaName);
  const tag =
    severity === 'error'
      ? `${chalk.red('error')}  `
      : `${chalk.yellow('warn')}   `;
  const lines: string[] = [`${tag} [${err.code}] ${err.message}`];

  for (const instance of err.instances) {
    const url =
      instance.urls?.[0] ??
      (instance.port ? `http://localhost:${instance.port}` : undefined);
    const hostPart =
      instance.hostname && instance.hostname !== CURRENT_HOSTNAME
        ? `, host: ${instance.hostname}`
        : '';
    const heartbeatPart = formatHeartbeatAge(instance.heartbeatAt);
    lines.push(
      `${tag}   ${instance.operation} (PID: ${instance.pid}${hostPart}${
        url ? `, URL: ${chalk.cyan(url)}` : ''
      }${heartbeatPart})`,
    );
  }

  const [first] = err.instances;
  if (first?.identityVerified) {
    const killCommand =
      process.platform === 'win32'
        ? `taskkill /PID ${first.pid} /F`
        : `kill ${first.pid}`;
    lines.push(`${tag} Reuse it, or stop it first: ${chalk.cyan(killCommand)}`);
  } else if (first) {
    const crossHost =
      first.hostname && first.hostname !== CURRENT_HOSTNAME
        ? ` on host "${first.hostname}"`
        : '';
    lines.push(
      `${tag} Verify PID ${first.pid}${crossHost} before stopping it manually, or bypass with ${chalk.cyan('MODERN_LOCK_MODE=off')}.`,
    );
  }

  if (err.code === 'EDEV_SERVER_RUNNING') {
    if (severity === 'warn') {
      lines.push(
        `${tag} To silence this warning when running multiple dev servers: ${chalk.cyan(`${cliName} dev --allow-multiple`)}`,
      );
    } else {
      lines.push(
        `${tag} To intentionally run another dev server: ${chalk.cyan(`${cliName} dev --allow-multiple`)}`,
      );
    }
  }

  if (severity === 'warn') {
    lines.push(
      `${tag} To enforce blocking/queueing: set ${chalk.cyan("output.lockDistPath = 'strict'")} or ${chalk.cyan('MODERN_LOCK_MODE=strict')}`,
    );
  }

  return lines;
};

export const printDevServerLockError = (
  err: DevServerLockError,
  metaName?: string,
): void => {
  for (const line of formatLockDiagnosticLines(err, 'error', metaName)) {
    console.error(line);
  }
};

export const printDevServerLockWarning = (
  err: DevServerLockError,
  metaName?: string,
): void => {
  for (const line of formatLockDiagnosticLines(err, 'warn', metaName)) {
    console.warn(line);
  }
};

// ---- per-process session (heartbeat + exit cleanup, hot-restart safe) ----

interface DevLockSession {
  lockDir: string;
  lockFile: string;
  current?: DevLockInfo;
  strict?: boolean;
  heartbeat?: ReturnType<typeof setInterval>;
}

const sessions = new Map<string, DevLockSession>();
let exitHookInstalled = false;

const sessionKey = (appDirectory: string, metaName: string) =>
  `${appDirectory}\u0000${metaName}`;

const writeLockFile = (session: DevLockSession, lock: DevLockInfo) => {
  atomicWrite(session.lockFile, JSON.stringify(lock, null, 2));
  session.current = lock;
};

// Publish before sending the build payload. An orphan can outlive its parent,
// so its record must survive parent exit and be reclaimed by PID liveness.
export function registerBuildWorker(
  appDirectory: string,
  metaName: string,
  pid: number,
) {
  const session = sessions.get(sessionKey(appDirectory, metaName));
  if (!session?.current) {
    return;
  }
  const file = path.join(session.lockDir, `${pid}.lock`);
  const record = {
    ...session.current,
    sessionId: randomUUID(),
    pid,
    processStartedAt: getProcessStartTime(pid) ?? Date.now(),
  };
  try {
    atomicWrite(file, JSON.stringify(record));
  } catch (error) {
    if (session.strict) {
      throw error;
    }
    logger.warn(
      `[dev-lock] cannot register build worker ${pid}: ${String(error)}`,
    );
    return;
  }
  return () => {
    try {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (current.sessionId === record.sessionId) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // A competing command may have already reclaimed the exited worker.
    }
  };
}

const removeOwnLock = (session: DevLockSession) => {
  stopHeartbeat(session);
  if (!session.current) {
    return;
  }
  const owner = session.current.sessionId;
  session.current = undefined;
  try {
    const current = JSON.parse(fs.readFileSync(session.lockFile, 'utf8'));
    if (owner && current.sessionId === owner) {
      fs.rmSync(session.lockFile, { force: true });
    }
  } catch {
    // best-effort
  }
};

const stopHeartbeat = (session: DevLockSession) => {
  if (session.heartbeat) {
    clearInterval(session.heartbeat);
    session.heartbeat = undefined;
  }
};

const startHeartbeat = (session: DevLockSession) => {
  stopHeartbeat(session);
  session.heartbeat = setInterval(() => {
    if (session.current) {
      try {
        writeLockFile(session, {
          ...session.current,
          heartbeatAt: Date.now(),
        });
      } catch {
        // best-effort
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  // Never keep the process alive just for the heartbeat.
  session.heartbeat.unref?.();
};

const installExitHook = () => {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const session of sessions.values()) {
      removeOwnLock(session);
    }
  });
};

export interface AcquireOptions {
  appDirectory: string;
  metaName: string;
  operation: LockOperation;
  lockMode?: LockDistPathMode;
  allowMultiple?: boolean;
  /** `build --watch`: marks the lock persistent so nobody queues behind it. */
  watch?: boolean;
  /** Write set of this command; missing values fall back to app defaults. */
  additionalDirectories?: string[];
  internalDirectory?: string;
  distDirectory?: string;
}

/**
 * Check existing locks and register our own, atomically (inside the registry
 * mutex).
 *
 * - `'off'`: skips the entire lock subsystem (zero disk IO).
 * - `'warn'` (default): best-effort short mutex; prints a structured warning
 *   on conflict and proceeds without blocking, queueing, or failing. IO or
 *   mutex-contention errors degrade with a warning.
 * - `'strict'`: full mutex wait; fails fast on persistent/intent conflicts
 *   and queues behind conflicting finite builds.
 */
export const acquireCommandLock = async ({
  appDirectory,
  metaName,
  operation,
  lockMode,
  allowMultiple = false,
  watch = false,
  additionalDirectories = [],
  internalDirectory,
  distDirectory,
}: AcquireOptions): Promise<void> => {
  const effectiveMode = resolveLockMode(lockMode);
  if (effectiveMode === 'off') {
    releaseCommandLock(appDirectory, metaName);
    return;
  }

  // Fall back to the app defaults so programmatic callers that do not pass
  // the write set still participate with the standard directories.
  const mine: Required<WriteSet> = {
    additionalDirectories,
    internalDirectory:
      internalDirectory ??
      path.join(appDirectory, 'node_modules', `.${metaName}`),
    distDirectory: distDirectory ?? path.join(appDirectory, 'dist'),
  };
  const persistent = operation === 'dev' || (operation === 'build' && watch);

  const registerLock = (
    session: DevLockSession,
    self: DevLockInfo | undefined,
    effectiveAllowMultiple: boolean,
  ) => {
    const mode: LockMode = operation === 'dev' ? 'shared' : 'exclusive';
    const state: LockState = operation === 'dev' ? 'starting' : 'running';
    writeLockFile(session, {
      // Hot restart in the same process: reuse (rewrite) our existing file.
      ...(self ?? {}),
      sessionId: randomUUID(),
      schemaVersion: LOCK_SCHEMA_VERSION,
      operation,
      mode,
      state,
      persistent,
      hostname: CURRENT_HOSTNAME,
      ...(CURRENT_BOOT_ID ? { bootId: CURRENT_BOOT_ID } : {}),
      pid: process.pid,
      processStartedAt: selfStartedAt(),
      appDirectory,
      additionalDirectories,
      internalDirectory: mine.internalDirectory,
      distDirectory: mine.distDirectory,
      allowMultiple: operation === 'dev' ? effectiveAllowMultiple : undefined,
      heartbeatAt: Date.now(),
    });
    session.strict = effectiveMode === 'strict';
    startHeartbeat(session);
  };

  const lockDir = getLockDirectory(appDirectory, metaName);
  const key = sessionKey(appDirectory, metaName);

  if (effectiveMode === 'warn') {
    // Isolate all lock-subsystem IO and contention errors so `'warn'` never
    // blocks or breaks existing projects, while never wrapping real build/dev
    // execution outside this function.
    try {
      fs.mkdirSync(lockDir, { recursive: true });
      let session = sessions.get(key);
      if (!session) {
        session = {
          lockDir,
          lockFile: path.join(lockDir, `${process.pid}.lock`),
        };
        sessions.set(key, session);
      }
      installExitHook();

      const token = await acquireMutex(lockDir, {
        maxWaitMs: WARN_MUTEX_WAIT_TOTAL_MS,
        metaName,
      });
      try {
        const { others, self } = await collectLiveLocks(lockDir, metaName);
        const effectiveAllowMultiple =
          allowMultiple ||
          (self?.operation === 'dev' && self.allowMultiple === true);

        const decision = decideConflict(
          operation,
          mine,
          effectiveAllowMultiple,
          others,
          metaName,
        );

        if (decision.kind === 'error') {
          printDevServerLockWarning(decision.error, metaName);
        } else if (decision.kind === 'wait') {
          printDevServerLockWarning(
            new DevServerLockError(
              'EBUILD_IN_PROGRESS',
              'Another build/deploy/inspect command is currently writing the output of this project.',
              decision.holders.map(toInstance),
              metaName,
            ),
            metaName,
          );
        }

        registerLock(session, self, effectiveAllowMultiple);
      } finally {
        releaseMutex(lockDir, token);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(
        `${chalk.yellow('warn')}    [dev-lock] lock check degraded (${detail}); continuing without lock protection.`,
      );
    }
    return;
  }

  // ---- strict mode ----
  fs.mkdirSync(lockDir, { recursive: true });

  let session = sessions.get(key);
  if (!session) {
    session = {
      lockDir,
      lockFile: path.join(lockDir, `${process.pid}.lock`),
    };
    sessions.set(key, session);
  }
  installExitHook();

  let waitedSince: number | undefined;
  let lastWaitLog = 0;

  // Bound time spent waiting for another writer, never its own build duration.
  const configuredTimeout = Number(
    process.env.MODERN_DEV_LOCK_QUEUE_TIMEOUT_MS,
  );
  const timeout =
    Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : 30 * 60_000;
  for (;;) {
    const token = await acquireMutex(lockDir, {
      maxWaitMs: STRICT_MUTEX_WAIT_TOTAL_MS,
      metaName,
    });
    let decision!: ConflictDecision;
    try {
      const { others, self } = await collectLiveLocks(lockDir, metaName);

      // A hot restart re-enters without the original CLI/run intent; the
      // privilege granted at the first acquire is persisted in our own lock
      // file, so a multi-instance dev survives config restarts.
      const effectiveAllowMultiple =
        allowMultiple ||
        (self?.operation === 'dev' && self.allowMultiple === true);

      decision = decideConflict(
        operation,
        mine,
        effectiveAllowMultiple,
        others,
        metaName,
      );

      if (decision.kind === 'error') {
        throw decision.error;
      }
      if (decision.kind === 'proceed') {
        registerLock(session, self, effectiveAllowMultiple);
        return;
      }
    } finally {
      releaseMutex(lockDir, token);
    }

    if (decision.kind !== 'wait') {
      continue;
    }
    const holder = decision.holders[0];
    const now = Date.now();
    if (waitedSince === undefined) {
      waitedSince = now;
      lastWaitLog = now;
      logger.info(
        `[dev-lock] waiting for ${holder.operation} (PID ${holder.pid}) to finish before starting ${operation}...`,
      );
    } else if (now - lastWaitLog >= QUEUE_LOG_INTERVAL_MS) {
      lastWaitLog = now;
      logger.info(
        `[dev-lock] still waiting for ${holder.operation} (PID ${holder.pid}) after ${Math.round((now - waitedSince) / 1000)}s...`,
      );
    }
    const remaining = timeout - (now - waitedSince);
    if (remaining <= 0) {
      throw new DevServerLockError(
        'ELOCK_QUEUE_TIMEOUT',
        `Timed out after ${timeout}ms waiting for PID ${holder.pid} writing ${[holder.internalDirectory, holder.distDirectory, ...(holder.additionalDirectories ?? [])].join(', ')}.`,
        decision.holders.map(toInstance),
        metaName,
      );
    }
    await sleep(Math.min(queuePollMs(), remaining));
  }
};

/**
 * Upgrade the current lock to persistent. `build --watch` learns about the
 * watch flag in the command action (after the lock was taken in `onPrepare`),
 * and a watcher that keeps writing output must never be queued behind.
 */
export const markLockPersistent = (
  appDirectory: string,
  metaName: string,
): void => {
  const session = sessions.get(sessionKey(appDirectory, metaName));
  if (!session?.current || session.current.persistent) {
    return;
  }
  try {
    writeLockFile(session, {
      ...session.current,
      persistent: true,
      heartbeatAt: Date.now(),
    });
  } catch {
    // Losing the upgrade only risks a waiter queuing behind a watcher; the
    // periodic waiting log keeps that observable.
  }
};

/** dev only: fill in the real port/urls once `server.listen` succeeded. */
export const markDevLockReady = (
  appDirectory: string,
  metaName: string,
  info: { port?: number; host?: string; urls?: string[] },
): void => {
  const session = sessions.get(sessionKey(appDirectory, metaName));
  if (!session?.current) {
    return;
  }
  try {
    writeLockFile(session, {
      ...session.current,
      state: 'ready',
      port: info.port,
      host: info.host,
      urls: info.urls,
      heartbeatAt: Date.now(),
    });
  } catch (err) {
    // Losing the update downgrades protection but must not break dev itself.
    logger.warn(
      `[dev-lock] failed to update lock file, duplicate-instance protection is degraded: ${err}`,
    );
  }
};

/** Release the lock this process holds for the given operation, if any. */
export const releaseCommandLock = (
  appDirectory: string,
  metaName: string,
  operation?: LockOperation,
): void => {
  const session = sessions.get(sessionKey(appDirectory, metaName));
  if (!session) {
    return;
  }
  if (operation && session.current && session.current.operation !== operation) {
    return;
  }
  removeOwnLock(session);
};

export const releaseAllLocks = (): void => {
  for (const session of sessions.values()) {
    removeOwnLock(session);
  }
};

// ---- run-scoped intent (typed run options → guard plugin) ----

export interface DevLockIntent {
  allowMultiple?: boolean;
}

// Keyed by appDirectory so concurrent runs against different apps in one
// process cannot cross-pollinate. The entry lives only for the duration of
// the `run()` invocation that set it (cleared in its `finally`), so a stale
// `allowMultiple: true` can never leak into a later `cli.init()` for the
// same app. Hot restarts do not need this map: the privilege is persisted
// in the process's own lock file and re-applied on self re-entry.
const runIntents = new Map<string, DevLockIntent>();

export const setDevLockIntent = (
  appDirectory: string,
  intent: DevLockIntent,
): void => {
  runIntents.set(appDirectory, intent);
};

export const getDevLockIntent = (
  appDirectory: string,
): DevLockIntent | undefined => runIntents.get(appDirectory);

export const clearDevLockIntent = (appDirectory: string): void => {
  runIntents.delete(appDirectory);
};
