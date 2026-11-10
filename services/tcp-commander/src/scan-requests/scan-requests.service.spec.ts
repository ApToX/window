import type { OutboxRelay } from '@window/database';
import type { CommandsRepository } from '../commands/commands.repository.js';
import type { EndpointConnectionsService } from '../connections/endpoint-connections.service.js';
import { ScanRequestsService } from './scan-requests.service.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';

describe('ScanRequestsService', () => {
  const requestScan = vi.fn();
  const deliverPending = vi.fn().mockResolvedValue(undefined);
  const nudge = vi.fn();
  let connected: boolean;
  let service: ScanRequestsService;

  beforeEach(() => {
    requestScan.mockReset();
    deliverPending.mockClear();
    nudge.mockClear();
    connected = false;
    service = new ScanRequestsService(
      { requestScan } as unknown as CommandsRepository,
      { isConnected: () => connected, deliverPending } as unknown as EndpointConnectionsService,
      { nudge } as unknown as OutboxRelay,
    );
  });

  it('sends a new scan right away to an endpoint connected here', async () => {
    connected = true;
    requestScan.mockResolvedValue({ commandId: 'c1', alreadyPending: false });

    await expect(service.request(ENDPOINT)).resolves.toEqual({
      commandId: 'c1',
      alreadyPending: false,
    });
    expect(deliverPending).toHaveBeenCalledWith(ENDPOINT);
    expect(nudge).toHaveBeenCalled();
  });

  it('only stores the scan for an endpoint that is not connected', async () => {
    requestScan.mockResolvedValue({ commandId: 'c1', alreadyPending: false });

    await service.request(ENDPOINT);

    expect(deliverPending).not.toHaveBeenCalled();
  });

  it('does not send a scan that was already waiting again', async () => {
    connected = true;
    requestScan.mockResolvedValue({ commandId: 'c1', alreadyPending: true });

    await expect(service.request(ENDPOINT)).resolves.toMatchObject({ alreadyPending: true });
    expect(deliverPending).not.toHaveBeenCalled();
    expect(nudge).not.toHaveBeenCalled();
  });
});
