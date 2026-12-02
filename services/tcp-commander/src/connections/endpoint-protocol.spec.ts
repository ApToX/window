import { FrameDecoder, parseEndpointFrame, ProtocolError } from './endpoint-protocol.js';

const UUID = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const HASH = '44D88612FEA8A8F36DE82E1278ABB02F';

describe('FrameDecoder', () => {
  it('reassembles a frame split across chunks and splits frames sharing a chunk', () => {
    const decoder = new FrameDecoder(1024);

    expect(decoder.push('{"a":')).toEqual([]);
    expect(decoder.push('1}\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(decoder.push(':3}\n')).toEqual(['{"c":3}']);
  });

  it('skips empty lines', () => {
    const decoder = new FrameDecoder(1024);

    expect(decoder.push('{"a":1}\n\n  \n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('keeps a multi-byte character split across chunks intact', () => {
    const decoder = new FrameDecoder(1024);
    const bytes = Buffer.from('{"name":"€"}\n');
    const split = bytes.indexOf(0xe2) + 1; // inside the 3-byte euro sign

    expect(decoder.push(bytes.subarray(0, split))).toEqual([]);
    expect(decoder.push(bytes.subarray(split))).toEqual(['{"name":"€"}']);
  });

  it('refuses a frame longer than the limit', () => {
    const decoder = new FrameDecoder(8);

    expect(() => decoder.push('0123456789')).toThrow(ProtocolError);
  });

  it('refuses a complete line longer than the limit', () => {
    const decoder = new FrameDecoder(8);

    expect(() => decoder.push('0123456789\n{}\n')).toThrow(ProtocolError);
  });

  it('accepts a frame of exactly the limit, whole or in chunks, and ignores empty chunks', () => {
    const decoder = new FrameDecoder(8);

    expect(decoder.push('01234567\n')).toEqual(['01234567']);
    expect(decoder.push('0123')).toEqual([]);
    expect(decoder.push('')).toEqual([]);
    expect(decoder.push('4567\n')).toEqual(['01234567']);
    expect(() => decoder.push('0123')).not.toThrow();
    expect(() => decoder.push('45678')).toThrow(ProtocolError);
  });

  it('counts the bytes of a multi-byte character split across chunks', () => {
    const euro = Buffer.from('€'); // 3 bytes
    const fits = new FrameDecoder(3);
    const tooSmall = new FrameDecoder(2);

    expect(fits.push(euro.subarray(0, 1))).toEqual([]);
    expect(fits.push(euro.subarray(1))).toEqual([]);
    expect(fits.push('\n')).toEqual(['€']);
    tooSmall.push(euro.subarray(0, 1));
    expect(() => tooSmall.push(euro.subarray(1))).toThrow(ProtocolError);
  });

  it('starts counting afresh after each newline', () => {
    const decoder = new FrameDecoder(8);

    expect(decoder.push('0123456')).toEqual([]);
    expect(decoder.push('7\n0123456')).toEqual(['01234567']);
    expect(decoder.push('7\n')).toEqual(['01234567']);
  });

  it('drops what it buffered once it refused a frame', () => {
    const decoder = new FrameDecoder(8);
    expect(() => decoder.push('0123456789')).toThrow(ProtocolError);

    expect(decoder.push('{}\n')).toEqual(['{}']);
  });

  it('measures each byte of a frame dripped one byte at a time only once', () => {
    const decoder = new FrameDecoder(64 * 1024);
    const measured = vi.spyOn(Buffer, 'byteLength');
    const frame = 'x'.repeat(2_000);

    for (const char of frame) {
      decoder.push(char);
    }
    expect(decoder.push('\n')).toEqual([frame]);

    const bytesMeasured = measured.mock.calls.reduce(
      (sum, [value]) => sum + String(value).length,
      0,
    );
    measured.mockRestore();
    // Re-measuring the partial line on every push would add up to about 2,000,000.
    expect(bytesMeasured).toBeLessThan(3 * frame.length);
  });

  it('drops a split character it held back once it refused a frame', () => {
    const decoder = new FrameDecoder(8);
    const euroStart = Buffer.from('€').subarray(0, 1);
    expect(() => decoder.push(Buffer.concat([Buffer.from('0123456789'), euroStart]))).toThrow(
      ProtocolError,
    );

    expect(decoder.push(Buffer.from('{}\n'))).toEqual(['{}']);
  });
});

describe('parseEndpointFrame', () => {
  it('normalises a scan result', () => {
    expect(
      parseEndpointFrame(
        JSON.stringify({
          type: 'scan_result',
          scanId: UUID,
          hashes: [HASH],
          nextExpectedAt: '2026-11-02T10:05:00Z',
        }),
      ),
    ).toEqual({
      type: 'scan_result',
      commandId: undefined,
      scanId: UUID,
      hashes: [HASH.toLowerCase()],
      nextExpectedAt: '2026-11-02T10:05:00.000Z',
    });
  });

  it('accepts hello with or without the next expected time', () => {
    expect(parseEndpointFrame(JSON.stringify({ type: 'hello', endpointUuid: UUID }))).toEqual({
      type: 'hello',
      endpointUuid: UUID.toLowerCase(),
      nextExpectedAt: undefined,
    });
    expect(
      parseEndpointFrame(
        JSON.stringify({
          type: 'hello',
          endpointUuid: UUID,
          nextExpectedAt: '2026-11-02T10:05:00Z',
        }),
      ),
    ).toMatchObject({ nextExpectedAt: '2026-11-02T10:05:00.000Z' });
  });

  it('clamps a next expected time more than 30 days ahead and accepts the frame', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T10:00:00Z') });
    try {
      expect(
        parseEndpointFrame(
          JSON.stringify({
            type: 'hello',
            endpointUuid: UUID,
            nextExpectedAt: '9999-12-31T00:00:00Z',
          }),
        ),
      ).toMatchObject({ nextExpectedAt: '2026-12-02T10:00:00.000Z' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a terminate result for a stored hash of a non-standard length', () => {
    const legacy = 'a'.repeat(50);

    expect(
      parseEndpointFrame(
        JSON.stringify({
          type: 'terminate_result',
          commandId: UUID,
          scanId: UUID,
          results: [{ hash: legacy, status: 'eliminated' }],
        }),
      ),
    ).toMatchObject({ results: [{ hash: legacy, status: 'eliminated' }] });
  });

  it.each([
    ['not json', 'not valid JSON'],
    [JSON.stringify({ type: 'hello', endpointUuid: 'nope' }), 'endpointUuid must be a UUID'],
    [
      JSON.stringify({ type: 'scan_result', scanId: UUID, hashes: [], nextExpectedAt: 'x' }),
      'nextExpectedAt',
    ],
    [
      JSON.stringify({
        type: 'scan_result',
        scanId: UUID,
        hashes: ['zz'],
        nextExpectedAt: '2026-11-02T10:05:00Z',
      }),
      'hashes.0 must be a hex hash of 32, 40, 56, 64, 96 or 128 characters',
    ],
    [
      JSON.stringify({ type: 'scan_result', hashes: [], nextExpectedAt: '2026-11-02T10:05:00Z' }),
      'scanId',
    ],
    [
      JSON.stringify({ type: 'hello', endpointUuid: '12345678-1234-1234-1234-123456789012' }),
      'endpointUuid must be a UUID',
    ],
    [
      JSON.stringify({ type: 'hello', endpointUuid: UUID, nextExpectedAt: 'soon' }),
      'nextExpectedAt',
    ],
    [
      JSON.stringify({ type: 'hello', endpointUuid: UUID, nextExpectedAt: '2026-11-02T10:05:00' }),
      'timezone offset',
    ],
    [
      JSON.stringify({
        type: 'terminate_result',
        commandId: UUID,
        scanId: UUID,
        results: [{ hash: HASH, status: 'pending' }],
      }),
      'results.0.status must be eliminated or failed',
    ],
    [JSON.stringify({ type: 'reboot' }), 'Unknown frame type'],
    ['42', 'Unknown frame type'],
  ])('rejects %s', (line, message) => {
    expect(() => parseEndpointFrame(line)).toThrow(ProtocolError);
    expect(() => parseEndpointFrame(line)).toThrow(message);
  });

  it.each([[{ type: 'reboot' }], [{}], [42]])(
    'answers %j with exactly "Unknown frame type"',
    (frame) => {
      expect(() => parseEndpointFrame(JSON.stringify(frame))).toThrow(
        new ProtocolError('Unknown frame type'),
      );
    },
  );

  it('refuses a scan result with more hashes than a REST report may carry', () => {
    const line = JSON.stringify({
      type: 'scan_result',
      scanId: UUID,
      hashes: Array.from({ length: 10_001 }, (_, i) => i.toString(16).padStart(32, '0')),
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(() => parseEndpointFrame(line)).toThrow(
      new ProtocolError('hashes must hold at most 10000 hashes'),
    );
  });

  it('refuses a terminate result with more results than a scan report has hashes', () => {
    const line = JSON.stringify({
      type: 'terminate_result',
      commandId: UUID,
      scanId: UUID,
      results: Array.from({ length: 10_001 }, (_, i) => ({
        hash: i.toString(16).padStart(32, '0'),
        status: 'eliminated',
      })),
    });

    expect(() => parseEndpointFrame(line)).toThrow(
      new ProtocolError('results must hold at most 10000 results'),
    );
  });

  it('names only the first problem, however many there are', () => {
    const line = JSON.stringify({
      type: 'scan_result',
      scanId: UUID,
      hashes: Array<string>(10_000).fill('zz'),
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(() => parseEndpointFrame(line)).toThrow(
      new ProtocolError('hashes.0 must be a hex hash of 32, 40, 56, 64, 96 or 128 characters'),
    );
  });
});
