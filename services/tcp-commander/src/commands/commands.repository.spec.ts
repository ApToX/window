import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { Database } from '@window/database';
import { CommandsRepository } from './commands.repository.js';

const ENDPOINT = '0b3f2d4e-3c1a-4a8e-9f10-1d2b3c4d5e6f';
const SCAN = '11111111-1111-4111-8111-111111111111';

function repositoryOn(db: Partial<Database>): CommandsRepository {
  return new CommandsRepository(db as Database);
}

describe('CommandsRepository', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives up queuing a scan when its open scan keeps being answered in between', async () => {
    let attempts = 0;
    const commands = repositoryOn({
      // Never inserts (a scan is open) and never finds it (answered meanwhile).
      transaction: vi.fn(() => {
        if (++attempts > 10) {
          throw new Error('still retrying');
        }
        return Promise.resolve(undefined);
      }) as unknown as Database['transaction'],
      query: vi.fn().mockResolvedValue({ rows: [] }),
    });

    await expect(commands.openScanCommand(ENDPOINT)).rejects.toThrow(ServiceUnavailableException);
    expect(attempts).toBe(3);
  });

  it('closes, once and with a log, a stored terminate command whose payload is corrupt', async () => {
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const good = {
      id: 'a',
      endpoint_uuid: ENDPOINT,
      type: 'terminate',
      payload: { scanId: SCAN, hashes: [] },
    };
    const query = vi.fn().mockResolvedValue({
      rows: [
        { id: 'b', endpoint_uuid: ENDPOINT, type: 'terminate', payload: null },
        { id: 'c', endpoint_uuid: ENDPOINT, type: 'terminate', payload: { scanId: SCAN } },
        {
          id: 'd',
          endpoint_uuid: ENDPOINT,
          type: 'terminate',
          payload: { scanId: SCAN, hashes: [1] },
        },
        good,
      ],
    });
    const commands = repositoryOn({ query });

    expect(await commands.findDueCommands(ENDPOINT, 0)).toEqual([
      { id: 'a', endpointUuid: ENDPOINT, type: 'terminate', scanId: SCAN, hashes: [] },
    ]);
    expect(logged).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining("failed_reason = 'corrupt payload'"),
      [['b', 'c', 'd']],
    );
  });

  it('still returns the due commands when closing corrupt ones fails', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          { id: 'b', endpoint_uuid: ENDPOINT, type: 'terminate', payload: {} },
          { id: 'a', endpoint_uuid: ENDPOINT, type: 'scan', payload: {} },
        ],
      })
      .mockRejectedValueOnce(new Error('database down'));

    expect(await repositoryOn({ query }).findDueCommands(ENDPOINT, 0)).toEqual([
      { id: 'a', endpointUuid: ENDPOINT, type: 'scan' },
    ]);
  });
});
