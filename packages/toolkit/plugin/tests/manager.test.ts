import { createPluginManager, type CLIPlugin } from '../src';

const pluginModern = (): CLIPlugin<{}, {}> => {
  return {
    name: 'pluginModern',
    setup() {
      console.log('run plugin Modern');
    },
  };
};

const pluginInner = (): CLIPlugin<{}, {}> => {
  return {
    name: 'pluginInner',
    usePlugins: [pluginModern()],
    pre: ['pluginModern'],
    setup() {
      console.log('run plugin Inner');
    },
  };
};

const pluginPost = (): CLIPlugin<{}, {}> => {
  return {
    name: 'pluginPost',
    usePlugins: [pluginModern()],
    post: ['pluginModern'],
    setup() {
      console.log('run plugin Post');
    },
  };
};

const pluginCustom = (): CLIPlugin<{}, {}> => {
  return {
    name: 'pluginCustom',
    post: ['pluginInner', 'pluginPost'],
    setup() {
      console.log('run plugin Custom');
    },
  };
};

describe('plugin order', () => {
  it('handle add plugin', () => {
    const manager = createPluginManager<{}, {}>();
    manager.addPlugins([pluginInner()]);
    const plugins = manager.getPlugins().map(plugin => plugin.name);
    expect(plugins).toEqual(['pluginModern', 'pluginInner']);
  });

  it('handle custom plugin', () => {
    const manager = createPluginManager<{}, {}>();
    manager.addPlugins([pluginModern(), pluginCustom()]);
    const plugins = manager.getPlugins().map(plugin => plugin.name);
    expect(plugins).toEqual(['pluginModern', 'pluginCustom']);
  });

  it('handle use plugin', () => {
    const manager = createPluginManager<{}, {}>();
    manager.addPlugins([pluginInner(), pluginCustom()]);
    const plugins = manager.getPlugins().map(plugin => plugin.name);
    expect(plugins).toEqual(['pluginCustom', 'pluginModern', 'pluginInner']);
  });

  it('handle use plugin but add post order', () => {
    const manager = createPluginManager<{}, {}>();
    manager.addPlugins([pluginPost(), pluginCustom()]);
    const plugins = manager.getPlugins().map(plugin => plugin.name);
    expect(plugins).toEqual(['pluginCustom', 'pluginPost', 'pluginModern']);
  });

  it('handles empty plugin list', () => {
    const manager = createPluginManager();
    manager.addPlugins([]);
    const plugins = manager.getPlugins().map(plugin => plugin.name);
    expect(plugins).toEqual([]);
  });

  it('handles single plugin without dependencies', () => {
    const manager = createPluginManager<{}, {}>();
    manager.addPlugins([pluginModern()]);
    const plugins = manager.getPlugins().map(plugin => plugin.name);
    expect(plugins).toEqual(['pluginModern']);
  });

  it('detects circular dependencies', () => {
    const pluginCircular = (): CLIPlugin<{}, {}> => {
      return {
        name: 'pluginCircular',
        pre: ['pluginInner'],
        post: ['pluginModern'],
        setup() {
          console.log('run plugin Circular');
        },
      };
    };

    const manager = createPluginManager<{}, {}>();
    manager.addPlugins([pluginInner(), pluginCircular()]);
    expect(() => manager.getPlugins()).toThrow(
      'Circular dependency detected: pluginInner',
    );
  });
});

it('keeps explicit dependencies before use plugins across repeated order queries', () => {
  const manager = createPluginManager();
  manager.addPlugins([
    {
      name: 'consumer',
      pre: ['second', 'first'],
      usePlugins: [{ name: 'used' }],
    },
    { name: 'first' },
    { name: 'second', required: ['first'] },
  ]);
  const order = () => manager.getPlugins().map(plugin => plugin.name);
  expect(order()).toEqual(['second', 'first', 'used', 'consumer']);
  expect(order()).toEqual(['second', 'first', 'used', 'consumer']);
});

it('satisfies topological pre/post constraints across randomized DAGs', () => {
  let seed = 0x12345678;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let round = 0; round < 100; round++) {
    const count = 6;
    const names = Array.from({ length: count }, (_, i) => `p_${i}`);
    const dagPlugins = names.map((name, i) => {
      const pre: string[] = [];
      const post: string[] = [];
      for (let j = 0; j < count; j++) {
        if (j < i && rand() < 0.3) pre.push(names[j]);
        if (j > i && rand() < 0.3) post.push(names[j]);
      }
      return {
        name,
        ...(pre.length ? { pre } : {}),
        ...(post.length ? { post } : {}),
      };
    });
    const manager = createPluginManager();
    manager.addPlugins(dagPlugins);
    const ordered = manager.getPlugins().map(p => p.name);
    expect(ordered).toHaveLength(count);
    for (const p of dagPlugins) {
      const idx = ordered.indexOf(p.name);
      for (const before of p.pre || []) {
        expect(ordered.indexOf(before)).toBeLessThan(idx);
      }
      for (const after of p.post || []) {
        expect(ordered.indexOf(after)).toBeGreaterThan(idx);
      }
    }
  }
});
