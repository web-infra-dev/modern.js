import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';
import {
  clearCompiledConsumedHost,
  recordConsumedSSRRemote,
} from '../../ssr-runtime/ssrConsumedTracker';

export default function ssrConsumed(): ModuleFederationRuntimePlugin {
  return {
    name: 'modern-ssr-consumed-snapshot',
    afterLoadRemote(args) {
      const remoteMatchInfo = (
        args as {
          remoteMatchInfo?: { remoteSnapshot?: Record<string, unknown> };
        }
      ).remoteMatchInfo;
      recordConsumedSSRRemote({
        origin: args.origin,
        remote: args.remote,
        options: args.options,
        error: (args as { error?: unknown }).error,
        remoteSnapshot: remoteMatchInfo?.remoteSnapshot,
      });
      return args;
    },
    dispose({ origin }) {
      clearCompiledConsumedHost(origin);
    },
  };
}
