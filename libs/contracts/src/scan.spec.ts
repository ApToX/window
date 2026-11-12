import { CommunicationType } from './endpoint.js';
import { EVENT_SCHEMAS } from './events.js';
import { ROUTING_KEY } from './messaging.js';
import { normalizeHashes, toScanReceivedEvent } from './scan.js';

describe('normalizeHashes', () => {
  it('lowercases and removes duplicates, keeping first-seen order', () => {
    expect(normalizeHashes(['BB', 'aa', 'bb', 'AA', 'cc'])).toEqual(['bb', 'aa', 'cc']);
  });
});

describe('toScanReceivedEvent', () => {
  const report = {
    scanId: '6F1C2D3E-4B5A-4C7D-8E9F-0A1B2C3D4E5F',
    endpointUuid: '0B3F2D4E-3C1A-4A8E-9F10-1D2B3C4D5E6F',
    hashes: ['A'.repeat(32), 'a'.repeat(32)],
    nextExpectedAt: '2026-11-02T12:00:00+02:00',
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-11-02T09:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('normalizes ids, hashes and dates, and stamps the time it was received', () => {
    expect(toScanReceivedEvent(report, CommunicationType.Tcp)).toEqual({
      scanId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
      commandId: undefined,
      endpointUuid: '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f',
      hashes: ['a'.repeat(32)],
      nextExpectedAt: '2026-11-02T10:00:00.000Z',
      communicationType: CommunicationType.Tcp,
      receivedAt: '2026-11-02T09:00:00.000Z',
    });
  });

  it('builds an event its consumers accept unchanged', () => {
    const event = toScanReceivedEvent(
      { ...report, commandId: '9A8B7C6D-5E4F-4A3B-8C2D-1E0F9A8B7C6D' },
      CommunicationType.Rest,
    );
    // Over the wire, JSON drops the undefined commandId of a scheduled report.
    const wire = JSON.parse(JSON.stringify(event));

    expect(EVENT_SCHEMAS[ROUTING_KEY.ScanReceived].parse(wire)).toEqual(wire);
  });
});
