import type { OutboxRelay } from '@window/database';
import type { CommandsRepository } from '../commands/commands.repository.js';
import type { EndpointConnectionsService } from '../connections/endpoint-connections.service.js';
import { ScanRequestsService } from './scan-requests.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';

describe('ScanRequestsService', () => {
  const openScanCommand = vi.fn();
  const deliverPending = vi.fn();
  const nudge = vi.fn();
  let service: ScanRequestsService;

  beforeEach(() => {
    openScanCommand.mockReset();
    deliverPending.mockClear();
    nudge.mockClear();
    service = new ScanRequestsService(
      { openScanCommand } as unknown as CommandsRepository,
      { deliverPending } as unknown as EndpointConnectionsService,
      { nudge } as unknown as OutboxRelay,
    );
  });

  it('stores a new scan and hands it to the connections to send right away', async () => {
    openScanCommand.mockResolvedValue({ commandId: 'c1', alreadyPending: false });

    await expect(service.requestScan(ENDPOINT)).resolves.toEqual({
      commandId: 'c1',
      alreadyPending: false,
    });
    expect(deliverPending).toHaveBeenCalledWith(ENDPOINT);
    expect(nudge).toHaveBeenCalled();
  });

  it('does not send a scan that was already waiting again', async () => {
    openScanCommand.mockResolvedValue({ commandId: 'c1', alreadyPending: true });

    await expect(service.requestScan(ENDPOINT)).resolves.toMatchObject({ alreadyPending: true });
    expect(deliverPending).not.toHaveBeenCalled();
    expect(nudge).not.toHaveBeenCalled();
  });
});
