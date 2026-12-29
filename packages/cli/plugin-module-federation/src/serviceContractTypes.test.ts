import { describe, expect, it } from '@rstest/core';
import type {
  BridgeServiceFetchContext as CoreBridgeServiceFetchContext,
  BridgeServiceFetchResolver as CoreBridgeServiceFetchResolver,
  BridgeServicePolicy as CoreBridgeServicePolicy,
} from '@module-federation/react/service';
import type { BridgeMemoryRouteOptions as CoreBridgeMemoryRouteOptions } from '@module-federation/react';
import type {
  BridgeMemoryRouteOptions as ModernBridgeMemoryRouteOptions,
  BridgeServiceFetchContext as ModernBridgeServiceFetchContext,
  BridgeServiceFetchResolver as ModernBridgeServiceFetchResolver,
  BridgeServicePolicy as ModernBridgeServicePolicy,
} from './serviceContractTypes';

type AssertAssignable<To, _From extends To> = true;

// Bidirectional assignability checks between Core and Modern mirrored Service types.
const _coreToModernMemoryRoute: AssertAssignable<
  ModernBridgeMemoryRouteOptions,
  CoreBridgeMemoryRouteOptions
> = true;
const _modernToCoreMemoryRoute: AssertAssignable<
  CoreBridgeMemoryRouteOptions,
  ModernBridgeMemoryRouteOptions
> = true;

const _coreToModernContext: AssertAssignable<
  ModernBridgeServiceFetchContext,
  CoreBridgeServiceFetchContext
> = true;
const _modernToCoreContext: AssertAssignable<
  CoreBridgeServiceFetchContext,
  ModernBridgeServiceFetchContext
> = true;

const _coreToModernResolver: AssertAssignable<
  ModernBridgeServiceFetchResolver,
  CoreBridgeServiceFetchResolver
> = true;
const _modernToCoreResolver: AssertAssignable<
  CoreBridgeServiceFetchResolver,
  ModernBridgeServiceFetchResolver
> = true;

const _coreToModernPolicy: AssertAssignable<
  ModernBridgeServicePolicy,
  CoreBridgeServicePolicy
> = true;
const _modernToCorePolicy: AssertAssignable<
  CoreBridgeServicePolicy,
  ModernBridgeServicePolicy
> = true;

describe('serviceContractTypes Core <-> Modern compatibility', () => {
  it('allows reading request.memoryRoute?.entryPath and bidirectional resolver assignment', () => {
    const coreResolver: CoreBridgeServiceFetchResolver = ({ request }) => {
      const entryPath: string | undefined = request.memoryRoute?.entryPath;
      return entryPath ? fetch : undefined;
    };
    const modernResolver: ModernBridgeServiceFetchResolver = coreResolver;
    const roundTrippedCoreResolver: CoreBridgeServiceFetchResolver =
      modernResolver;

    const observed: Array<string | undefined> = [];
    const customModernResolver: ModernBridgeServiceFetchResolver = ({
      request,
    }) => {
      observed.push(request.memoryRoute?.entryPath);
      return undefined;
    };

    const sampleContext: ModernBridgeServiceFetchContext = {
      id: 'weather/App',
      remoteName: 'weather',
      expose: './App',
      url: 'https://weather.example/render',
      request: {
        instanceId: 'inst-1',
        identifierPrefix: 'mf-1-',
        moduleName: 'weather/App',
        url: 'https://host.example/weather',
        basename: '/weather',
        memoryRoute: { entryPath: '/detail/42' },
        props: { city: 'Hangzhou' },
        signal: new AbortController().signal,
      },
    };

    expect(
      _coreToModernMemoryRoute &&
        _modernToCoreMemoryRoute &&
        _coreToModernContext &&
        _modernToCoreContext &&
        _coreToModernResolver &&
        _modernToCoreResolver &&
        _coreToModernPolicy &&
        _modernToCorePolicy,
    ).toBe(true);
    expect(roundTrippedCoreResolver(sampleContext)).toBe(fetch);
    expect(customModernResolver(sampleContext)).toBeUndefined();
    expect(observed).toEqual(['/detail/42']);
  });
});
