import { posix } from 'node:path';

export function workspaceOwner(tree, path) {
  let dir = posix.dirname(path);
  while (dir !== '.' && !tree.workspaces.has(dir)) dir = posix.dirname(dir);
  return dir;
}

function workspaceGraph(tree, productionFiles) {
  const consumers = new Map();
  const published = new Map();
  let complete = true;
  for (const dir of tree.workspaces) {
    let manifest;
    try {
      manifest = tree.manifest(dir);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      complete = false;
      continue;
    }
    if (!manifest?.name) continue;
    const { name, dependencies, peerDependencies, optionalDependencies } =
      manifest;
    // Test apps can omit "private". Only packages/ workspaces are released.
    if (dir.startsWith('packages/') && manifest.private !== true)
      published.set(dir, name);
    for (const dep of Object.keys({
      ...dependencies,
      ...peerDependencies,
      ...optionalDependencies,
    })) {
      if (!consumers.has(dep)) consumers.set(dep, []);
      consumers.get(dep).push(name);
    }
  }
  const changed = new Set();
  for (const { path } of productionFiles) {
    if (!tree.paths.has(path)) continue;
    const dir = workspaceOwner(tree, path);
    if (published.has(dir)) changed.add(dir);
  }
  return { changed, published, consumers, complete };
}

function reachableInTree({ published, consumers }, seeds) {
  // Multi-source BFS seeds have distance zero. Each name is queued only once,
  // including private intermediate packages and members of dependency cycles.
  const queue = [...new Set(published.values())]
    .filter(name => seeds.has(name))
    .sort();
  const paths = new Map(queue.map(name => [name, [name]]));
  for (const name of queue) {
    for (const consumer of consumers.get(name) ?? []) {
      if (paths.has(consumer)) continue;
      paths.set(consumer, [...paths.get(name), consumer]);
      queue.push(consumer);
    }
  }
  const reachable = [];
  for (const [dir, name] of published)
    if (paths.has(name)) reachable.push({ dir, name, path: paths.get(name) });
  return reachable;
}

export function packageImpact(base, head, productionFiles) {
  // Traverse separately so a chain never mixes an old edge with a new one.
  const before = workspaceGraph(base, productionFiles);
  const after = workspaceGraph(head, productionFiles);
  const seeds = new Set();
  for (const graph of [before, after]) {
    for (const dir of graph.changed) seeds.add(graph.published.get(dir));
  }
  const byDir = new Map();
  // On equal-length paths keep the evidence from head.
  for (const pkg of [
    ...reachableInTree(after, seeds),
    ...reachableInTree(before, seeds),
  ]) {
    const previous = byDir.get(pkg.dir);
    if (!previous || pkg.path.length < previous.path.length)
      byDir.set(pkg.dir, pkg);
  }
  return {
    changed: new Set([...before.changed, ...after.changed]),
    complete: before.complete && after.complete,
    reachablePackages: [...byDir.keys()].sort().map(dir => byDir.get(dir)),
  };
}
