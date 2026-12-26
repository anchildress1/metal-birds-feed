import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Duplex, PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { download } from '../../src/upstream/downloader.js';

const entryBytes = Buffer.from('registration\nN123AB\n');
const writeBytes = vi.fn<(bytes: Uint8Array) => void>();
const finalize = vi.fn<() => void>();
let releaseWrite: () => void;
const createParser = () =>
  new Duplex({
    writableHighWaterMark: 1,
    read() {},
    write(bytes: Uint8Array, _encoding, callback) {
      writeBytes(bytes);
      if (writeBytes.mock.calls.length === 1) releaseWrite = callback;
      else callback();
    },
    final(callback) {
      finalize();
      const entry = Object.assign(new PassThrough(), {
        path: 'MASTER.txt',
        vars: { flags: 0, crc32: crc32(entryBytes) },
      });
      entry.end(entryBytes);
      parser.emit('entry', entry);
      // unzipper ends its readable side only on the end-of-central-directory record.
      parser.push(null);
      callback();
    },
  });
const state = vi.hoisted((): { parser: unknown } => ({ parser: undefined }));
let parser = createParser();
beforeEach(() => {
  writeBytes.mockClear();
  finalize.mockClear();
  parser = createParser();
  state.parser = parser;
});

// Control the external ZIP parser's backpressure with a real writable stream.
vi.mock('unzipper', () => ({ Parse: () => state.parser, Open: {} }));
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const config = {
  url: 'https://example.com/registry.zip',
  format: 'zip' as const,
  entries: { master: 'MASTER.txt' },
};
const setBody = (body: ReadableStream<Uint8Array>) => {
  globalThis.fetch = vi.fn(() => Promise.resolve(new Response(body)));
};

it('pauses reading ZIP bytes until the parser drains and preserves chunk order', async () => {
  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
  let chunkIndex = 0;
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const next = chunks[chunkIndex++];
    if (next) controller.enqueue(next);
    else controller.close();
  });
  const body = new ReadableStream({ pull }, { highWaterMark: 0 });
  setBody(body);

  const pending = download(config, { attempts: 1 });
  await setImmediate();
  expect(writeBytes).toHaveBeenCalledTimes(1);
  expect([...writeBytes.mock.calls[0][0]]).toEqual([...chunks[0]]);
  expect(pull).toHaveBeenCalledTimes(1);
  expect(finalize).not.toHaveBeenCalled();

  releaseWrite();
  const files = await pending;
  expect(writeBytes.mock.calls.map(([bytes]) => [...bytes])).toEqual(
    chunks.map((bytes) => [...bytes])
  );
  expect(pull).toHaveBeenCalledTimes(3);
  expect(finalize).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
  expect(files.get('master')).toEqual(entryBytes);
});

it.each(['reading', 'draining'] as const)(
  'cancels the response and releases its lock when parsing fails while %s',
  async (boundary) => {
    const cancel = vi.fn(() => Promise.resolve());
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          if (boundary === 'draining') controller.enqueue(new Uint8Array([1, 2]));
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    setBody(body);
    const pending = download(config, { attempts: 1 });
    void pending.catch(() => {});
    await setImmediate();
    expect(body.locked).toBe(true);
    expect(writeBytes).toHaveBeenCalledTimes(boundary === 'draining' ? 1 : 0);
    parser.destroy(new Error('invalid archive'));
    await expect(pending).rejects.toThrow('invalid archive');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(finalize).not.toHaveBeenCalled();
  }
);
