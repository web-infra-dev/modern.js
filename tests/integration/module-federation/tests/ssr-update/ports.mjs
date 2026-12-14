import getPort from 'get-port';

// Share the Lab's assigned port map; ordinary runs allocate ephemeral ports.
export async function updatePorts() {
  const assigned = JSON.parse(process.env.MF_LAB_PORTS || '{}');
  const result = {};
  const used = new Set();
  for (const [name] of [['host'], ['assets'], ['hostB']]) {
    let port = Number(assigned[name]);
    if (!port) {
      do port = await getPort();
      while (used.has(port));
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || used.has(port))
      throw new Error(`Invalid or duplicate SSR update port ${name}: ${port}`);
    used.add(port);
    result[name] = port;
  }
  return result;
}
