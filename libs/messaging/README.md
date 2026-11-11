# @window/messaging

The RabbitMQ reliability layer every service uses. It declares the topology, publishes with broker
confirms, and consumes with manual acknowledgement, a delayed retry queue and a parking queue. It is
the code behind "messages must not be lost" on the broker side.

Design context: [docs/architecture.md § 6](../../docs/architecture.md#6-messaging-topology-and-delivery-guarantees) ·
[ADR-003](../../docs/adr/0003-at-least-once-delivery-with-outbox.md).

## Build and test

```bash
npm run build -w @window/messaging
```

```bash
npm run test:unit -w @window/messaging
```

The integration test (retry and redelivery, poison message and parking) needs a real broker:

```bash
npm run infra:up
```

```bash
RABBITMQ_URL=amqp://window:window@localhost:5672 npm run test:int -w @window/messaging
```

Without `RABBITMQ_URL` the integration test is skipped. The lib is built on `npm install`; rebuild
it with `npm run build:libs` after editing.

Dependencies: `amqp-connection-manager` (reconnects, re-declares the topology and resumes consumers)
over `amqplib`.

## Usage

```ts
import { MessageBus, NonRetryableError } from '@window/messaging';
import { QUEUE, ROUTING_KEY } from '@window/contracts';

const bus = new MessageBus({ url: process.env.RABBITMQ_URL!, queue: QUEUE.StateManager });

// 1. Register handlers before start(). The handler must be idempotent.
bus.on(ROUTING_KEY.ScanReceived, async (event, meta) => {
  if (!valid(event)) throw new NonRetryableError('bad payload'); // parked at once
  await store(event); // a thrown error is retried
});

// 2. Connect, declare the topology, start consuming.
await bus.start();

// 3. Publish: resolves only once the broker confirmed the message.
await bus.publish(ROUTING_KEY.ScanPersisted, payload, { messageId: `scan:${id}` });
```

In the services, the bus is a Nest provider. Consumers call `on()` in `onModuleInit`, and the
messaging module calls `start()` in `onApplicationBootstrap`, after every handler is registered. A
publish-only service (api-gateway) omits `queue`.

| API | Notes |
| --- | --- |
| `new MessageBus({url, queue?, prefetch?, maxRetries?, publishTimeoutMs?, logger?})` | Defaults: prefetch 20, maxRetries 10, publishTimeoutMs 5000 |
| `on(routingKey, handler)` | Work-queue handler. Throws if the queue is not subscribed to the key in `SUBSCRIPTIONS` |
| `onBroadcast(routingKey, handler)` | Every instance receives it (one exclusive, auto-delete queue per instance). Never retried |
| `start()` | Resolves once the broker is reachable and the topology is declared |
| `publish(key, payload, {messageId?})` | Typed by `EventMap`; persistent unless the key is a broadcast. Rejects on confirm timeout |
| `publishRaw(key, payload, opts)` | Untyped, for the outbox relay |
| `isConnected()` | For readiness checks |
| `close()` / `onModuleDestroy()` | Graceful shutdown |
| `NonRetryableError` | Throw it to park a message at once |
| `retryQueue(q)`, `parkingQueue(q)`, `RETRY_DELAY_MS`, `RETRY_COUNT_HEADER` | Topology helpers |

## Architecture

| File | Role |
| --- | --- |
| `src/topology.ts` | `declareTopology`: exchanges, and per work queue `Q` the queues `Q`, `Q.retry` and `Q.parking`. Idempotent |
| `src/dispatcher.ts` | `Dispatcher`: settles one delivery as `acked`, `retried`, `parked` or `requeued`. Pure logic over a `DeliveryChannel` interface, unit-tested without a broker |
| `src/message-bus.ts` | `MessageBus`: connection, confirm channel for publishing, consumer channel, broadcast queues, retry publishing |

## Design

**Topology declared by everyone.** Every service declares every exchange, queue and binding on
start, not just its own. A publisher that starts before the consumer therefore never sends into a
topic with nothing bound. Anything still unroutable goes to `window.unroutable` (the alternate
exchange) instead of disappearing.

Per work queue `Q`, all of them quorum queues (replicated when clustered):

| Queue | Arguments | Role |
| --- | --- | --- |
| `Q` | `x-delivery-limit` 50, dead-letter to `Q.parking` | Work. A message that crash-loops its consumer is parked by RabbitMQ itself |
| `Q.retry` | TTL 5 s, dead-letter back to `Q` | Delayed retry, no consumer |
| `Q.parking` | none | Poison messages, waiting for an operator |

Dead-lettering uses the `at-least-once` strategy (with `reject-publish` overflow, which RabbitMQ
requires for it), so a message moving between queues survives a broker crash.

**How a delivery is settled** (`Dispatcher`):

| Situation | Outcome |
| --- | --- |
| Handler resolves | `ack` |
| Handler throws, attempt < 10 | Copy to `Q.retry` with `x-window-retry-count + 1`, wait for the confirm, **then** `ack` the original. A crash in between duplicates the message but never loses it |
| The retry copy cannot be confirmed (broker gone) | `nack` with requeue: the original stays in `Q` |
| `NonRetryableError`, retries exhausted, body not JSON, or no handler for the type | `nack` without requeue, which dead-letters it to `Q.parking` |

**Publishing** uses a confirm channel. `publish` resolves only once the message is on disk, and
rejects after `publishTimeoutMs`. Messages carry `type` (= routing key), `messageId`,
`contentType: application/json` and a timestamp. Callers pass a stable `messageId` derived from
business ids, so logs and consumers can recognise a redelivery.

**Broadcasts** (`hashes.updated`) are non-persistent and never retried. They are hints, and losing
one only delays a periodic refresh.

## Performance

- **Prefetch 20** per consumer instance: up to 20 unacknowledged messages are processed
  concurrently. Ordering is per queue only, and no consumer relies on it.
- **Publish latency** is one confirm round trip. Publishers wait for it; nothing is batched.
- **Retry costs one extra publish** with confirm, plus a 5 s wait, per failed attempt. Ten attempts
  span about 50 s before a message is parked.
- **Heartbeat** every 15 s. Reconnects are automatic, and handlers and broadcast queues are set up
  again on reconnect.
- **Quorum queues** cost more disk and network than classic queues. In exchange, a 3-node cluster
  replicates every queue with no code change.
- **No tooling yet** for alerting on parking-queue depth or replaying parked messages (decisions
  § 7, item 2).
