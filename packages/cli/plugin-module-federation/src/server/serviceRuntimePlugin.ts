import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';
import bridgeServicePlugin from '@module-federation/bridge-react/service-runtime-plugin.node';
import { getServiceConfig, getServiceRemotes } from './serviceConfig';
import { mergeServiceServerRemotes } from './serviceServerConfig';
import { runtimeOwnerKey, type SSRUpdateOwner } from './ssrUpdateOwner';

export default function serviceRuntimePlugin(options: {
  name?: string;
}): ModuleFederationRuntimePlugin {
  let instance: any;
  // A remote Node container also initializes this plugin in its Host process.
  // Only the Host's own bound root MF instance resolves the owner-scoped config;
  // remote containers fall back to their own container name when consuming a Service.
  const plugin = bridgeServicePlugin(() => {
    const owner = instance?.[runtimeOwnerKey] as SSRUpdateOwner | undefined;
    const key =
      owner && owner.instances.has(instance) ? owner.id : options.name;
    return key ? getServiceConfig(key) : {};
  });
  return {
    ...plugin,
    beforeInit(args) {
      const owner = instance?.[runtimeOwnerKey] as SSRUpdateOwner | undefined;
      const key =
        owner && owner.instances.has(instance) ? owner.id : options.name;
      const overrides = key ? getServiceRemotes(key) : undefined;
      if (overrides?.length)
        args.userOptions.remotes = mergeServiceServerRemotes(
          args.userOptions.remotes,
          overrides,
        );
      return args;
    },
    apply(mfInstance: any) {
      instance = mfInstance;
      return plugin.apply?.(mfInstance);
    },
  };
}
