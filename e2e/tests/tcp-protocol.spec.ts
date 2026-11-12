import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { EICAR_MD5, inMinutes, reportScan, requestScan, threatStatuses } from '../support/api';
import { EndpointDevice } from '../support/endpoint-device';

/** The TCP channel's edge cases, checked through the protocol and the REST API (no UI). */
test.describe('TCP protocol', () => {
  test('a bad frame gets one short error and the connection stays open', async ({ request }) => {
    const device = new EndpointDevice();
    await device.connect();

    device.send({
      type: 'scan_result',
      scanId: randomUUID(),
      hashes: Array<string>(5_000).fill('zz'),
      nextExpectedAt: inMinutes(10),
    });
    const tooMany = await device.next('error');
    expect(tooMany.message).toBe('hashes.0 must be a 32-128 character hex hash');

    await device.write('not json\n');
    expect((await device.next('error')).message).toBe('Frame is not valid JSON');

    device.send({ type: 'reboot' });
    expect((await device.next('error')).message).toBe('Unknown frame type');

    // Still served: a requested scan reaches it on the same connection.
    await requestScan(request, device.uuid);
    await expect(device.next('scan')).resolves.toMatchObject({ type: 'scan' });
    await device.disconnect();
  });

  test('a report before hello is refused and the connection closed', async () => {
    const device = new EndpointDevice();
    await device.open();

    device.send({
      type: 'terminate_result',
      commandId: randomUUID(),
      scanId: randomUUID(),
      results: [],
    });

    expect((await device.next('error')).message).toBe('Send hello first');
    await device.closed();
  });

  test('a hello with a UUID that is not RFC 9562 is refused', async () => {
    const device = new EndpointDevice('12345678-1234-1234-1234-123456789012');
    await device.open();

    device.send({ type: 'hello', endpointUuid: device.uuid });

    expect((await device.next('error')).message).toBe('endpointUuid must be a UUID');
    expect(device.received('welcome')).toEqual([]);
    await device.disconnect();
  });

  test('a frame longer than the limit closes the connection', async () => {
    const device = new EndpointDevice();
    await device.open();

    // No newline: one partial frame over the 1 MiB default.
    void device.write('x'.repeat(1_100_000));

    expect((await device.next('error')).message).toMatch(/^Frame exceeds \d+ bytes$/);
    await device.closed();
  });

  test('a hello split across many TCP writes, mid-character too, is reassembled', async () => {
    const device = new EndpointDevice();
    await device.open();

    // Unknown fields are ignored; this one holds a 3-byte character to split.
    const bytes = Buffer.from(
      `${JSON.stringify({ type: 'hello', endpointUuid: device.uuid, site: 'Büro €' })}\n`,
    );
    const euro = bytes.indexOf(0xe2);
    for (const chunk of [bytes.subarray(0, euro + 1), bytes.subarray(euro + 1, euro + 2)]) {
      await device.write(chunk);
      await sleep(50);
    }
    for (let at = euro + 2; at < bytes.length; at += 7) {
      await device.write(bytes.subarray(at, at + 7));
      await sleep(10);
    }

    await expect(device.next('welcome')).resolves.toEqual({ type: 'welcome' });
    await device.disconnect();
  });

  test('a terminate_result sent just before hanging up is still recorded', async ({ request }) => {
    const device = new EndpointDevice();
    await device.connect();
    const scanId = await reportScan(request, { endpointUuid: device.uuid, hashes: [EICAR_MD5] });
    const terminate = await device.next('terminate');

    // Hang up right after answering, without waiting for the ack.
    device.send({
      type: 'terminate_result',
      commandId: terminate.commandId,
      scanId,
      results: [{ hash: EICAR_MD5, status: 'eliminated' }],
    });
    await device.disconnect();

    await expect
      .poll(async () => (await threatStatuses(request, device.uuid))[EICAR_MD5], {
        timeout: 20_000,
      })
      .toBe('eliminated');
  });

  test('an unanswered terminate is sent again on reconnect, and a repeated answer is harmless', async ({
    request,
  }) => {
    const device = new EndpointDevice();
    await device.connect();
    const scanId = await reportScan(request, { endpointUuid: device.uuid, hashes: [EICAR_MD5] });
    const first = await device.next('terminate');
    await device.disconnect();

    await device.connect();
    const again = await device.next('terminate');
    expect(again).toEqual(first);

    const answer = {
      type: 'terminate_result',
      commandId: again.commandId,
      scanId,
      results: [{ hash: EICAR_MD5, status: 'failed' }],
    };
    device.send(answer);
    await expect(device.next('ack')).resolves.toEqual({ type: 'ack', ref: again.commandId });
    // Delivery is at least once, so the endpoint may answer twice.
    device.send(answer);
    await expect(device.next('ack')).resolves.toEqual({ type: 'ack', ref: again.commandId });

    await expect
      .poll(async () => (await threatStatuses(request, device.uuid))[EICAR_MD5], {
        timeout: 20_000,
      })
      .toBe('failed');
    await device.disconnect();
  });

  test('a second connection for the same endpoint replaces the first', async ({ request }) => {
    const older = new EndpointDevice();
    await older.connect();
    const newer = new EndpointDevice(older.uuid);
    await newer.connect();

    await older.closed();

    await requestScan(request, newer.uuid);
    await expect(newer.next('scan')).resolves.toMatchObject({ type: 'scan' });
    await newer.disconnect();
  });
});
