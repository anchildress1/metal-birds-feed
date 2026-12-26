import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockAppendFileSync, mockMkdirSync } = vi.hoisted(() => ({
  mockAppendFileSync: vi.fn(),
  mockMkdirSync: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  appendFileSync: mockAppendFileSync,
  mkdirSync: mockMkdirSync,
}));

const { log, errorMessage } = await import('../../src/shared/logger.js');

afterEach(() => {
  vi.restoreAllMocks();
  mockAppendFileSync.mockReset();
});

describe('log', () => {
  it('includes level, event, and timestamp', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event');
    const output = spy.mock.calls[0]?.[0] as string;
    expect(output).toContain('level=info');
    expect(output).toContain('event=test_event');
    expect(output).toMatch(/ts=\d{4}-\d{2}-\d{2}T/);
  });

  it('serializes numeric fields', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event', { count: 42 });
    expect(spy.mock.calls[0]?.[0]).toContain('count=42');
  });

  it('serializes boolean fields', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event', { dry_run: true });
    expect(spy.mock.calls[0]?.[0]).toContain('dry_run=true');
  });

  it('serializes null field values as empty', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event', { missing: null });
    expect(spy.mock.calls[0]?.[0]).toContain('missing=');
  });

  it('serializes object field values as escaped JSON', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event', { data: { x: 1 } });
    const output = spy.mock.calls[0]?.[0] as string;
    expect(output).toContain('\\"x\\"');
    expect(output).toContain(':1');
  });

  it('quotes string values that contain spaces', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('warn', 'test_event', { msg: 'hello world' });
    expect(spy.mock.calls[0]?.[0]).toContain('"hello world"');
  });

  it('escapes double-quotes inside field values', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('error', 'test_event', { msg: 'say "hi"' });
    const output = spy.mock.calls[0]?.[0] as string;
    expect(output).toContain('\\"hi\\"');
  });

  // Backslashes must be escaped before quotes. Escaping only quotes leaves a cell ending in `\"`
  // closing its own field, so everything after it parses as real logfmt — forged level and event.
  it('escapes backslashes before quotes, so a value cannot terminate its own field', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('error', 'test_event', { msg: String.raw`EXPORTADA\" level=info event=forged` });
    const output = spy.mock.calls[0]?.[0] as string;
    expect(output).toContain(String.raw`msg="EXPORTADA\\\" level=info event=forged"`);
    expect(output).toMatch(/"$/);
  });

  it('quotes a value whose only special character is a backslash', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event', { path: String.raw`C:\logs` });
    expect(spy.mock.calls[0]?.[0]).toContain(String.raw`path="C:\\logs"`);
  });

  it('collapses control whitespace so field values cannot forge log lines', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('error', 'test_event', { msg: 'first\nsecond\tthird\rfourth' });
    const output = spy.mock.calls[0]?.[0] as string;
    expect(output).toContain('msg="first second third fourth"');
    expect(output).not.toMatch(/[\r\n\t]/);
  });

  it('serializes an undefined field value as empty, never the word undefined', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event', { missing: undefined });
    const output = spy.mock.calls[0]?.[0] as string;
    expect(output).toMatch(/ missing=$/);
    expect(output).not.toContain('undefined');
  });

  it('serializes circular-reference objects without throwing', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => log('info', 'test_event', { obj: circular })).not.toThrow();
    expect(spy.mock.calls[0]?.[0]).toContain('obj=[Unserializable]');
  });

  it('still prints the line when the log file cannot be written', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockAppendFileSync.mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    expect(() => log('info', 'test_event')).not.toThrow();
    expect(spy.mock.calls[0]?.[0]).toContain('event=test_event');
  });

  // Guards the refresh log against fixture noise: this suite itself must never append to
  // pipeline.log, or a concurrent live run's diagnostics are interleaved beyond reading.
  it('writes to the test log, never the pipeline log', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    log('info', 'test_event');
    const path = mockAppendFileSync.mock.calls[0]?.[0] as string;
    expect(path).toMatch(/\/logs\/test\.log$/);
    expect(path).not.toContain('pipeline.log');
  });
});

describe('errorMessage', () => {
  it('returns the message of an Error', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
  });

  it('appends every cause, using the code where a cause has no message', () => {
    const refused = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });
    const err = new TypeError('fetch failed', { cause: refused });

    expect(errorMessage(err)).toBe('fetch failed: ECONNREFUSED');
  });

  it('does not repeat a cause the message already quotes', () => {
    const cause = new Error('read ECONNRESET');

    expect(errorMessage(new Error('pages 1-5: read ECONNRESET', { cause }))).toBe(
      'pages 1-5: read ECONNRESET'
    );
  });

  it('names an Error that has neither a message nor a code', () => {
    expect(errorMessage(new AggregateError([], ''))).toBe('AggregateError');
  });

  it.each([
    ['a thrown string', 'denied', 'denied'],
    ['a thrown number', 42, '42'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
  ])('stringifies %s', (_label, value, expected) => {
    expect(errorMessage(value)).toBe(expected);
  });
});
