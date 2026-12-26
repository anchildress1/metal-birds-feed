import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { expect, it } from 'vitest';

// downloader.ts hands the npm `undici` Agent to Node's bundled fetch, and downloader.test.ts mocks
// it: only a real request catches the two drifting apart.
it('lets the built-in fetch dispatch through an undici Agent', async () => {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const dispatcher = new Agent();
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const res = await fetch(url, { dispatcher });

    expect(await res.text()).toBe('ok');
  } finally {
    await dispatcher.close();
    server.close();
  }
});
