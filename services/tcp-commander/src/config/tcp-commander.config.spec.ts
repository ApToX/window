import { MAX_SCAN_HASHES } from '@window/contracts';
import { tcpCommanderConfig } from './tcp-commander.config.js';

describe('tcpCommanderConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts the largest valid scan_result frame by default', () => {
    vi.stubEnv('MAX_FRAME_BYTES', undefined);
    const frame = {
      type: 'scan_result',
      scanId: '11111111-1111-4111-8111-111111111111',
      commandId: '22222222-2222-4222-8222-222222222222',
      hashes: Array.from({ length: MAX_SCAN_HASHES }, (_, i) => i.toString(16).padStart(128, 'a')),
      nextExpectedAt: '2026-11-02T10:05:00.000+00:00',
    };

    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(
      tcpCommanderConfig().maxFrameBytes,
    );
  });
});
