import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';
import {
  clearCompiledConsumedHost,
  recordConsumedSSRRemote,
  stashPendingRemoteSnapshot,
} from '../../ssr-runtime/ssrConsumedTracker';

export default function ssrConsumed(): ModuleFederationRuntimePlugin {
  return {
    name: 'modern-ssr-consumed-snapshot',
    beforeLoadRemote({ origin, remote, remoteSnapshot }) {
      stashPendingRemoteSnapshot(
        origin,
        remote?.name,
        remoteSnapshot as Record<string, unknown> | undefined,
      );
    },
    afterLoadRemote(args) {
      recordConsumedSSRRemote({
        origin: args.origin,
        remote: args.remote,
        options: args.options,
        error: (args as { error?: unknown }).error,
      });
      return args;
    },
    dispose({ origin }) {
      clearCompiledConsumedHost(origin);
    },
  };
}
