import { describe, expect, it } from 'vitest';
import {
  MAX_LINE_BYTES,
  MindalError,
  NdjsonDecoder,
  encodeMessage,
  isEventMessage,
  isMethod,
  isRequest,
  isResponse,
  toErrorPayload,
  type DecodeError,
} from '../../src/core/protocol';

function decoder(max?: number) {
  const messages: unknown[] = [];
  const errors: DecodeError[] = [];
  const d = new NdjsonDecoder({ onMessage: (m) => messages.push(m), onError: (e) => errors.push(e) }, max);
  return { d, messages, errors };
}

describe('encodeMessage', () => {
  it('writes one line per message, even with newlines in strings', () => {
    const line = encodeMessage({ id: 1, method: 'session.write', params: { text: 'a\nb' } });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({ id: 1, method: 'session.write', params: { text: 'a\nb' } });
  });

  it('sends an undefined result as null, so the peer recognizes the response', () => {
    const value = JSON.parse(encodeMessage({ id: 1, result: undefined }));
    expect(value).toEqual({ id: 1, result: null });
    expect(isResponse(value)).toBe(true);
    expect(JSON.parse(encodeMessage({ id: 2, result: 0 }))).toEqual({ id: 2, result: 0 });
  });
});

describe('NdjsonDecoder', () => {
  it('splits lines across chunks and joins partial lines', () => {
    const { d, messages, errors } = decoder();
    d.push('{"id":1,"meth');
    d.push('od":"app.ping"}\n{"id":2,');
    d.push(Buffer.from('"method":"x"}\n\n'));
    expect(messages).toEqual([
      { id: 1, method: 'app.ping' },
      { id: 2, method: 'x' },
    ]);
    expect(errors).toEqual([]);
  });

  it('keeps multi-byte characters split across chunks intact', () => {
    const { d, messages } = decoder();
    const bytes = Buffer.from(encodeMessage({ id: 1, result: { title: '✳ Review — ok' } }));
    for (let i = 0; i < bytes.length; i++) d.push(bytes.subarray(i, i + 1));
    expect(messages).toEqual([{ id: 1, result: { title: '✳ Review — ok' } }]);
  });

  it('accepts CRLF line ends and a last line without a newline on end()', () => {
    const { d, messages } = decoder();
    d.push('{"a":1}\r\n{"b":2}');
    expect(messages).toEqual([{ a: 1 }]);
    d.end();
    expect(messages).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('reports invalid JSON and goes on', () => {
    const { d, messages, errors } = decoder();
    d.push('not json\n{"ok":true}\n');
    expect(errors).toEqual([{ kind: 'invalid_json', line: 'not json' }]);
    expect(messages).toEqual([{ ok: true }]);
  });

  it('stops on a line over the cap, also without a newline yet', () => {
    const { d, messages, errors } = decoder(16);
    d.push('{"a":"0123456789abcdef"}\n{"b":1}\n');
    expect(errors).toEqual([{ kind: 'line_too_long', bytes: 24 }]);
    expect(messages).toEqual([]);

    const second = decoder(16);
    second.d.push('{"a":"012345');
    second.d.push('6789abcdef');
    expect(second.errors).toEqual([{ kind: 'line_too_long', bytes: 22 }]);
    second.d.push('"}\n{"b":1}\n');
    expect(second.messages).toEqual([]);
  });

  it('accepts a line of exactly the cap', () => {
    const { d, messages, errors } = decoder(10);
    d.push('"12345678"\n');
    expect(errors).toEqual([]);
    expect(messages).toEqual(['12345678']);
  });

  it('has a 16 MiB default cap', () => {
    expect(MAX_LINE_BYTES).toBe(16 * 1024 * 1024);
  });
});

describe('message guards', () => {
  it('recognizes requests', () => {
    expect(isRequest({ id: 1, method: 'app.ping' })).toBe(true);
    expect(isRequest({ id: 'a', method: 'session.list', params: { workspace: 'x' } })).toBe(true);
    expect(isRequest({ id: 1, method: 'x', params: [1] })).toBe(false);
    expect(isRequest({ method: 'x' })).toBe(false);
    expect(isRequest({ id: null, method: 'x' })).toBe(false);
  });

  it('recognizes responses', () => {
    expect(isResponse({ id: 1, result: null })).toBe(true);
    expect(isResponse({ id: 1, error: { code: 'not_found', message: 'x' } })).toBe(true);
    expect(isResponse({ id: null, error: { code: 'invalid_params', message: 'x' } })).toBe(true);
    expect(isResponse({ id: 1, error: { code: 'nope', message: 'x' } })).toBe(false);
    expect(isResponse({ id: 1 })).toBe(false);
  });

  it('recognizes events and methods', () => {
    expect(isEventMessage({ event: 'session.status', data: { id: 's_a' } })).toBe(true);
    expect(isEventMessage({ event: 'session.unknown', data: {} })).toBe(false);
    expect(isMethod('session.wait')).toBe(true);
    expect(isMethod('session.input')).toBe(false);
  });
});

describe('errors', () => {
  it('turns errors into payloads', () => {
    expect(toErrorPayload(new MindalError('ambiguous', 'two'))).toEqual({ code: 'ambiguous', message: 'two' });
    expect(toErrorPayload(new Error('boom'))).toEqual({ code: 'internal', message: 'boom' });
    expect(toErrorPayload('x')).toEqual({ code: 'internal', message: 'x' });
  });
});
