import {
  DeploymentSnapshotExpiredError,
  SNAPSHOT_EXPIRED_CODE,
} from '@module-federation/sdk';
import type { ApplicationRef } from './types';

export { SNAPSHOT_EXPIRED_CODE };

export interface SnapshotExpiredErrorOptions {
  source?: string;
  expectedSid?: string;
  receivedSid?: string;
  cause?: unknown;
}

export class SnapshotExpiredError extends DeploymentSnapshotExpiredError {
  constructor(
    message = 'Deployment snapshot has expired.',
    options: SnapshotExpiredErrorOptions = {},
  ) {
    super(message, options);
    if (options.cause !== undefined && !('cause' in this)) {
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        configurable: true,
        writable: true,
      });
    }
  }
}

export function createSnapshotExpiredError(
  message?: string,
  options?: SnapshotExpiredErrorOptions,
): SnapshotExpiredError {
  return new SnapshotExpiredError(message, options);
}

export function isSnapshotExpiredError(
  error: unknown,
): error is DeploymentSnapshotExpiredError {
  return (
    error instanceof DeploymentSnapshotExpiredError ||
    Boolean(
      error &&
        typeof error === 'object' &&
        (error as { code?: unknown }).code === SNAPSHOT_EXPIRED_CODE,
    )
  );
}

export type DiscoveryErrorCode =
  | 'RESOLVER_MISSING'
  | 'INVALID_RESULT'
  | 'INVALID_ROUTE'
  | 'MISSING_DISCOVER_CHILDREN'
  | 'MODULE_CONFLICT'
  | 'UNRESOLVED_VERSION'
  | 'CYCLE_DETECTED'
  | 'MAX_DEPTH_EXCEEDED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'RELOAD_LOOP';

export interface DiscoveryErrorDetails {
  code: DiscoveryErrorCode;
  target?: string;
  consumer?: ApplicationRef | null;
  mountId?: string;
  depth?: number;
  cause?: unknown;
}

export class DiscoveryError extends Error {
  readonly code: DiscoveryErrorCode;
  readonly target?: string;
  readonly consumer?: ApplicationRef | null;
  readonly mountId?: string;
  readonly depth?: number;

  constructor(message: string, details: DiscoveryErrorDetails) {
    super(
      message,
      details.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.name = 'DiscoveryError';
    this.code = details.code;
    this.target = details.target;
    this.consumer = details.consumer;
    this.mountId = details.mountId;
    this.depth = details.depth;
  }
}
