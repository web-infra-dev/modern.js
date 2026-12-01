import { describe, expect, it } from '@rstest/core';
import {
  ROLE_ENV,
  canRunParallelBuild,
  isSSGEnabled,
  isServerChildProcess,
} from '../src';

const GIB = 1024 ** 3;

const base = {
  mode: 'multi' as const,
  isChild: false,
  command: 'build',
  argv: ['build'],
  environmentNames: ['client', 'server'],
  serverEnvironmentName: 'server',
  ssg: false,
  rsc: false,
  rsdoctor: false,
  memoryLimitBytes: 64 * GIB,
  minMemoryBytes: 28 * GIB,
};

describe('isServerChildProcess', () => {
  it('reads the role env', () => {
    expect(isServerChildProcess({})).toBe(false);
    expect(isServerChildProcess({ [ROLE_ENV]: 'server' })).toBe(true);
    expect(isServerChildProcess({ [ROLE_ENV]: 'client' })).toBe(false);
  });
});

describe('canRunParallelBuild', () => {
  it('enables when every rule passes', () => {
    expect(canRunParallelBuild(base)).toEqual({ enabled: true });
    expect(
      canRunParallelBuild({ ...base, command: 'deploy', argv: ['deploy'] }),
    ).toEqual({ enabled: true });
  });

  it('never splits inside the child process', () => {
    expect(canRunParallelBuild({ ...base, isChild: true })).toEqual({
      enabled: false,
      reason: 'child-process',
    });
  });

  it('respects mode single', () => {
    expect(canRunParallelBuild({ ...base, mode: 'single' })).toEqual({
      enabled: false,
      reason: 'mode-single',
    });
  });

  it('only splits build and deploy', () => {
    expect(
      canRunParallelBuild({ ...base, command: 'dev', argv: ['dev'] }),
    ).toEqual({ enabled: false, reason: 'unsupported-command' });
  });

  it('falls back on watch, analyze and skip-build flags', () => {
    for (const argv of [
      ['build', '--watch'],
      ['build', '-w'],
      ['build', '--analyze'],
      ['deploy', '--skip-build'],
      ['deploy', '-s'],
    ]) {
      expect(canRunParallelBuild({ ...base, command: argv[0], argv })).toEqual({
        enabled: false,
        reason: 'unsupported-cli-flag',
      });
    }
  });

  it('falls back when Rsdoctor, SSG or RSC is enabled', () => {
    expect(canRunParallelBuild({ ...base, rsdoctor: true })).toEqual({
      enabled: false,
      reason: 'rsdoctor',
    });
    expect(canRunParallelBuild({ ...base, ssg: true })).toEqual({
      enabled: false,
      reason: 'ssg',
    });
    expect(canRunParallelBuild({ ...base, rsc: true })).toEqual({
      enabled: false,
      reason: 'rsc',
    });
  });

  it('requires exactly one client environment next to the server one', () => {
    expect(
      canRunParallelBuild({
        ...base,
        environmentNames: ['client'],
        serverEnvironmentName: undefined,
      }),
    ).toEqual({ enabled: false, reason: 'missing-server-environment' });
    expect(
      canRunParallelBuild({
        ...base,
        environmentNames: ['client', 'server', 'workerSSR'],
      }),
    ).toEqual({ enabled: false, reason: 'unsupported-environments' });
    expect(
      canRunParallelBuild({ ...base, environmentNames: ['server'] }),
    ).toEqual({ enabled: false, reason: 'unsupported-environments' });
  });

  it('applies the memory threshold only in auto mode', () => {
    const lowMemory = { ...base, memoryLimitBytes: 16 * GIB };
    expect(canRunParallelBuild({ ...lowMemory, mode: 'auto' })).toEqual({
      enabled: false,
      reason: 'insufficient-memory',
    });
    expect(canRunParallelBuild({ ...lowMemory, mode: 'multi' })).toEqual({
      enabled: true,
    });
  });
});

describe('isSSGEnabled', () => {
  it('follows the per-entry settings first, then the global switch', () => {
    expect(isSSGEnabled(undefined)).toBe(false);
    expect(isSSGEnabled({ ssg: true })).toBe(true);
    expect(isSSGEnabled({ ssg: { routes: ['/'] } })).toBe(true);
    expect(isSSGEnabled({ ssg: false, ssgByEntries: { index: true } })).toBe(
      true,
    );
    expect(isSSGEnabled({ ssg: true, ssgByEntries: { index: false } })).toBe(
      false,
    );
    expect(isSSGEnabled({ ssg: false, ssgByEntries: {} })).toBe(false);
  });
});
