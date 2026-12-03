import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { CommunicationType, ROUTING_KEY, SCHEDULED_SCAN_KEY } from '@window/contracts';
import { type MessageBus, NonRetryableError } from '@window/messaging';
import { ScanResultsController } from './scan-results.controller.js';

const SCAN = '11111111-1111-4111-8111-111111111111';
const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';

describe('ScanResultsController', () => {
  const publish = vi.fn().mockResolvedValue(undefined);
  const controller = new ScanResultsController({ publish } as unknown as MessageBus);

  beforeAll(() => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => publish.mockClear());

  it('publishes a normalised report keyed by its scan id', async () => {
    await expect(
      controller.receiveScanResult({
        scanId: SCAN.toUpperCase(),
        endpointUuid: ENDPOINT.toUpperCase(),
        hashes: ['AA'.repeat(16), 'aa'.repeat(16), 'bb'.repeat(16)],
        nextExpectedAt: '2026-11-02T12:05:00+02:00',
      }),
    ).resolves.toEqual({ accepted: true, scanId: SCAN });

    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      {
        scanId: SCAN,
        commandId: undefined,
        endpointUuid: ENDPOINT,
        hashes: ['aa'.repeat(16), 'bb'.repeat(16)],
        nextExpectedAt: '2026-11-02T10:05:00.000Z',
        communicationType: CommunicationType.Rest,
        receivedAt: expect.any(String),
      },
      // The same id for a retried report, so the broker side recognises the duplicate.
      // Answering no command, it is routed past tcp-commander.
      { messageId: `scan:${SCAN}`, routingKey: SCHEDULED_SCAN_KEY },
    );
  });

  it('routes a report that answers a scan command to tcp-commander too', async () => {
    const COMMAND = '22222222-2222-4222-8222-222222222222';

    await controller.receiveScanResult({
      scanId: SCAN,
      commandId: COMMAND,
      endpointUuid: ENDPOINT,
      hashes: [],
      nextExpectedAt: '2026-11-02T10:05:00Z',
    });

    expect(publish).toHaveBeenCalledWith(
      ROUTING_KEY.ScanReceived,
      expect.objectContaining({ commandId: COMMAND }),
      { messageId: `scan:${SCAN}`, routingKey: ROUTING_KEY.ScanReceived },
    );
  });

  it('answers 503 when the broker does not confirm, so the endpoint retries', async () => {
    publish.mockRejectedValueOnce(new Error('publish timeout'));

    await expect(
      controller.receiveScanResult({
        scanId: SCAN,
        endpointUuid: ENDPOINT,
        hashes: [],
        nextExpectedAt: '2026-11-02T10:05:00Z',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('answers 500 to an event the schema refuses, so the endpoint does not retry it', async () => {
    const bug = new NonRetryableError('Published an invalid scan.received payload');
    publish.mockRejectedValueOnce(bug);

    await expect(
      controller.receiveScanResult({
        scanId: SCAN,
        endpointUuid: ENDPOINT,
        hashes: [],
        nextExpectedAt: '2026-11-02T10:05:00Z',
      }),
    ).rejects.toBe(bug);
  });
});
