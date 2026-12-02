import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { reportScan, requestScan, threatStatus } from '../helpers/api-client';
import { EndpointDevice } from '../helpers/endpoint-device';
import { inMinutes } from '../helpers/time';
import { TCP_PROTOCOL_CONTENT as CONTENT } from '../object-repository/application-content/tcp-protocol-content';
import { SEEDED_MALICIOUS_HASHES } from '../object-repository/test-data/hashes';

const { EICAR_MD5 } = SEEDED_MALICIOUS_HASHES;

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
    expect((await device.next('error')).message).toBe(CONTENT.INVALID_HASH_ERROR);

    await device.write('not json\n');
    expect((await device.next('error')).message).toBe(CONTENT.NOT_JSON_ERROR);

    device.send({ type: 'reboot' });
    expect((await device.next('error')).message).toBe(CONTENT.UNKNOWN_FRAME_ERROR);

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

    expect((await device.next('error')).message).toBe(CONTENT.HELLO_FIRST_ERROR);
    await device.closed();
  });

  test('a hello with a UUID that is not RFC 9562 is refused', async () => {
    const device = new EndpointDevice('12345678-1234-1234-1234-123456789012');
    await device.open();

    device.send({ type: 'hello', endpointUuid: device.uuid });

    expect((await device.next('error')).message).toBe(CONTENT.INVALID_UUID_ERROR);
    expect(device.received('welcome')).toEqual([]);
    await device.disconnect();
  });

  test('a frame longer than the limit closes the connection', async () => {
    const device = new EndpointDevice();
    await device.open();

    // No newline: one partial frame that grows until Window refuses it, whatever the limit.
    let closed = false;
    void device.closed().then(() => (closed = true));
    const chunk = 'x'.repeat(64 * 1024);
    for (let sent = 0; sent < 16 * 1024 * 1024; sent += chunk.length) {
      if (closed || device.received('error').length > 0) {
        break;
      }
      await device.write(chunk);
    }

    expect((await device.next('error')).message).toMatch(CONTENT.FRAME_TOO_LONG_ERROR);
    await device.closed();
  });

  test('a hello split across many TCP writes, mid-character too, is reassembled', async () => {
    const device = new EndpointDevice();
    await device.open();

    // Unknown fields are ignored; this one holds a 3-byte character to split.
    const helloBytes = Buffer.from(
      `${JSON.stringify({ type: 'hello', endpointUuid: device.uuid, site: 'Büro €' })}\n`,
    );
    const euroStart = helloBytes.indexOf(0xe2);

    // First split the € itself: its first byte, then its second, each in its own write.
    await device.write(helloBytes.subarray(0, euroStart + 1));
    await sleep(50);
    await device.write(helloBytes.subarray(euroStart + 1, euroStart + 2));
    await sleep(50);

    // Then the rest, 7 bytes at a time.
    for (let offset = euroStart + 2; offset < helloBytes.length; offset += 7) {
      await device.write(helloBytes.subarray(offset, offset + 7));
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
      .poll(() => threatStatus(request, device.uuid, EICAR_MD5), { timeout: 20_000 })
      .toBe('eliminated');
  });

  test('an unanswered terminate is sent again on reconnect, and a repeated answer is harmless', async ({
    request,
  }) => {
    const device = new EndpointDevice();
    await device.connect();
    const scanId = await reportScan(request, { endpointUuid: device.uuid, hashes: [EICAR_MD5] });
    const firstTerminate = await device.next('terminate');
    await device.disconnect();

    await device.connect();
    const resentTerminate = await device.next('terminate');
    expect(resentTerminate).toEqual(firstTerminate);

    const answer = {
      type: 'terminate_result',
      commandId: resentTerminate.commandId,
      scanId,
      results: [{ hash: EICAR_MD5, status: 'failed' }],
    };
    const expectedAck = { type: 'ack', ref: resentTerminate.commandId };
    device.send(answer);
    await expect(device.next('ack')).resolves.toEqual(expectedAck);
    // Delivery is at least once, so the endpoint may answer twice.
    device.send(answer);
    await expect(device.next('ack')).resolves.toEqual(expectedAck);

    await expect
      .poll(() => threatStatus(request, device.uuid, EICAR_MD5), { timeout: 20_000 })
      .toBe('failed');
    await device.disconnect();
  });

  test('a second connection for the same endpoint replaces the first', async ({ request }) => {
    const olderConnection = new EndpointDevice();
    await olderConnection.connect();
    const newerConnection = new EndpointDevice(olderConnection.uuid);
    await newerConnection.connect();

    await olderConnection.closed();

    await requestScan(request, newerConnection.uuid);
    await expect(newerConnection.next('scan')).resolves.toMatchObject({ type: 'scan' });
    await newerConnection.disconnect();
  });
});
