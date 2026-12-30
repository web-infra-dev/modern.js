import { once } from 'events';
import net from 'net';
import { getPort } from '../src';

describe('get port', () => {
  const listen = async () => {
    const server = net.createServer();
    const close = () =>
      new Promise<void>(resolve => server.close(() => resolve()));

    // getPort(port + 1) can probe up to 20 more ports by default.
    const maxStartPort = 65535 - 1 - 20;
    for (let attempt = 0; attempt < 10; attempt++) {
      server.listen(0, '0.0.0.0');
      await once(server, 'listening');
      const { port } = server.address() as net.AddressInfo;
      if (port <= maxStartPort) {
        return { port, close };
      }
      await close();
    }
    throw new Error('Could not allocate a port with room for getPort retries');
  };

  test('should get port number correctly', async () => {
    const { port, close } = await listen();
    await close();
    expect(await getPort(port)).toEqual(port);
  });

  test('should increase port number when the port is occupied', async () => {
    const { port, close } = await listen();
    try {
      // Other processes may already be listening on the adjacent port.
      const nextAvailable = await getPort(port + 1);
      expect(await getPort(port)).toEqual(nextAvailable);
    } finally {
      await close();
    }
  });

  test('should throw an error when the port is occupied and strictPort is true', async () => {
    const { port, close } = await listen();
    try {
      await expect(getPort(port, { strictPort: true })).rejects.toThrow(
        `Port "${port}" is occupied, please choose another one.`,
      );
    } finally {
      await close();
    }
  });
});
