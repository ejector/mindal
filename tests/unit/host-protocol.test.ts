// The frames of `mindal-host` as bytes and their content; connections are in
// tests/integration/host-client.test.ts.
import { describe, expect, it } from 'vitest';
import { encodeFrame, encodeJson, FrameDecoder, FROM, hostTheme, parseAnswer, parseHostFile, TO, type Frame } from '../../src/core/host-protocol';
import { DARK_THEME } from '../../src/core/terminal-theme';

function decode(pieces: Uint8Array[]): Frame[] {
  const decoder = new FrameDecoder();
  const frames: Frame[] = [];
  for (const piece of pieces) {
    decoder.push(Buffer.from(piece));
    for (let frame = decoder.next(); frame; frame = decoder.next()) frames.push(frame);
  }
  return frames;
}

describe('frames', () => {
  it('are a type, a length and the payload', () => {
    expect([...encodeFrame(TO.INPUT, 'жa')]).toEqual([2, 3, 0, 0, 0, 0xd0, 0xb6, 0x61]);
    expect([...encodeFrame(TO.END, new Uint8Array())]).toEqual([13, 0, 0, 0, 0]);
  });

  it('come out as they went in, however the bytes are cut', () => {
    const payloads = ['', 'a', 'x'.repeat(300), '', 'жук 😀'];
    const all = Buffer.concat(payloads.map((payload, i) => encodeFrame(64 + i, payload)));
    for (const size of [1, 2, 3, 4, 5, 6, 7, 64, 305, all.length]) {
      const pieces = Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.subarray(i * size, (i + 1) * size));
      expect(decode(pieces).map(({ type, payload }) => [type, payload.toString()])).toEqual(payloads.map((payload, i) => [64 + i, payload]));
    }
  });

  it('are refused when they claim to be endless', () => {
    expect(() => decode([Buffer.from([FROM.OUTPUT, 0xff, 0xff, 0xff, 0xff])])).toThrow(/too long/);
  });
});

describe('their content', () => {
  it('is JSON without halves of surrogate pairs, which a host refuses', () => {
    expect(encodeJson({ a: 'x\ud83d', b: ['\ude00', '😀', 1], c: null })).toBe('{"a":"x\ufffd","b":["\ufffd","😀",1],"c":null}');
    expect(encodeJson(undefined)).toBe('null');
  });

  it('starts with an ID and numbers in answers', () => {
    const payload = Buffer.from([7, 0, 0, 1, 80, 0, 24, 1, 0x61]);
    expect(parseAnswer(payload, 2)).toEqual({ id: 0x01000007, about: [80, 256 + 24], content: Buffer.from('a') });
    expect(() => parseAnswer(payload.subarray(0, 3))).toThrow(/too short/);
  });

  it('holds the 16 colours of a theme, also those that it does not set', () => {
    const theme = hostTheme({ ...DARK_THEME, red: '#123456' });
    expect(theme).toMatchObject({ foreground: DARK_THEME.foreground, background: DARK_THEME.background, cursor: DARK_THEME.cursor });
    expect(theme.ansi).toHaveLength(16);
    expect(theme.ansi[1]).toBe('#123456');
    for (const color of theme.ansi) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('a host file', () => {
  const file = { protocol: 1, version: '0.4.0', pid: 12, socket: '/x.sock', token: 't' };

  it('is read, whatever else a later version puts in', () => {
    expect(parseHostFile(`${JSON.stringify({ ...file, started: 5 })}\n`)).toEqual(file);
    expect(parseHostFile(JSON.stringify({ ...file, version: undefined }))).toEqual({ ...file, version: '' });
  });

  it('is none when something is missing or wrong', () => {
    for (const text of ['', '{', '[]', 'null', ...[{ pid: 0 }, { pid: '12' }, { socket: null }, { token: 1 }, { protocol: undefined }].map((wrong) => JSON.stringify({ ...file, ...wrong }))]) {
      expect(parseHostFile(text)).toBeNull();
    }
  });
});
