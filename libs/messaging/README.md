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
// The payload was already checked against EVENT_SCHEMAS; an invalid one is parked before this runs.
bus.on(ROUTING_KEY.ScanReceived, async (event, meta) => {
  if (!(await endpointExists(event.endpointUuid))) throw new NonRetryableError('unknown endpoint'); // parked at once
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
| `on(routingKey, handler)` | Work-queue handler. Throws if the queue is not subscribed to the key in `SUBSCRIPTIONS`. The handler gets the payload parsed by `EVENT_SCHEMAS[routingKey]`; an invalid payload is parked |
| `onBroadcast(routingKey, handler)` | Every instance receives it (one exclusive, auto-delete queue per instance). Validated the same way. Never retried |
| `start()` | Resolves once the broker is reachable, the topology is declared and consuming started. Rejects (and closes the bus) when a channel setup fails, e.g. a queue that exists with other arguments; a setup cut off by a dropped connection waits for the reconnect instead |
| `publish(key, payload, {messageId?})` | Typed by `EventMap`; persistent unless the key is a broadcast. Rejects a payload that fails `EVENT_SCHEMAS` (its consumer would park it) with a `NonRetryableError`, and on confirm timeout |
| `publishRaw(key, payload, opts)` | Untyped, for the outbox relay |
| `isConnected()` | For readiness checks: the connection is up and the publishing and consuming channels are open and set up. A message whose delivering channel closed is not settled; the broker has requeued it |
| `close()` / `onModuleDestroy()` | Graceful shutdown: stops consuming, waits up to 5 s for deliveries in flight, then closes the channels and the connection |
| `NonRetryableError` | Throw it to park a message at once |
| `retryQueue(q)`, `parkingQueue(q)`, `RETRY_DELAY_MS`, `RETRY_COUNT_HEADER` | Topology helpers |

### Testing

`@window/messaging/testing` exports `FakeMessageBus`, an in-memory bus for unit and integration
tests. `on` and `onBroadcast` apply the real rules (the `SUBSCRIPTIONS` check and payload
validation), so a missing binding or an invalid fixture fails the test.

```ts
const bus = new FakeMessageBus(QUEUE.HashAnalyzer);
new ScanAnalysisConsumer(bus.asBus(), hashes).onModuleInit();

await bus.deliver(ROUTING_KEY.ScanPersisted, scan); // typed by EventMap
expect(bus.payloads(ROUTING_KEY.ScanAnalyzed)).toEqual([verdicts]);
vi.spyOn(bus, 'publish').mockRejectedValue(new Error('publish timeout')); // simulate no confirm
```

## Architecture

| File | Role |
| --- | --- |
| `src/topology.ts` | `declareTopology`: exchanges, and per work queue `Q` the queues `Q`, `Q.retry` and `Q.parking`. Idempotent |
| `src/dispatcher.ts` | `Dispatcher`: settles one delivery as `acked`, `retried`, `parked`, `requeued` or (broadcasts) `dropped`. Never rejects: an unexpected failure requeues the message. Pure logic over a `DeliveryChannel` interface, unit-tested without a broker |
| `src/message-bus.ts` | `MessageBus`: connection, confirm channel for publishing, consumer channel, broadcast queues, retry publishing |
| `src/registration.ts` | Internal rules shared with `FakeMessageBus`: `assertSubscribed`, `assertBroadcast`, `assertValidPayload` (the check `publish` runs), and `validated`, which wraps each handler with its payload schema |
| `src/testing.ts` | `FakeMessageBus` (export `@window/messaging/testing`) |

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
| Handler throws and `isDependencyOutage(error)` | As above without increasing the count, and the next deliveries are held, unacknowledged, for `RETRY_DELAY_MS` before they run, or until a handler succeeds. Prefetch caps how many are held, so an outage moves at most 20 messages through `Q.retry` per 5 s instead of the whole backlog. Held deliveries are let go unsettled (the broker requeues them) when their channel closes or the bus closes |
| The retry copy cannot be confirmed (broker gone) | `nack` with requeue after `RETRY_DELAY_MS`: the original stays in `Q`. Requeued at once it would loop and use up `x-delivery-limit` |
| `NonRetryableError`, retries exhausted, body over 4 MiB or not JSON, payload not matching its schema, or no handler for the type | `nack` without requeue, which dead-letters it to `Q.parking` |

`NonRetryableError` is recognised by a `Symbol.for` brand, not by prototype, so it still parks when
two copies of this package end up loaded.

**Payload validation.** A payload that fails `EVENT_SCHEMAS` is malformed or comes from an
incompatible producer version, so retrying cannot help and it is parked. Schemas ignore unknown
fields, so a producer may add an optional field before its consumers are deployed.

**Channel errors.** When the broker closes a channel (a failed declare, an unknown delivery tag),
amqplib escalates the error to the connection, so amqp-connection-manager reconnects and reopens
every channel; the integration test covers it. Until then `isConnected()` is false.

**Publishing** uses a confirm channel. `publish` resolves only once the message is on disk, and
rejects after `publishTimeoutMs`. Messages carry `type` (= routing key), `messageId`,
`contentType: application/json` and a timestamp. Callers pass a stable `messageId` derived from
business ids, so logs and consumers can recognise a redelivery.

**Broadcasts** (`hashes.updated`) are non-persistent and never retried; a failed one is dropped (its queue has no parking queue). They are hints, and losing
one only delays a periodic refresh.

## Performance

- **Prefetch 20** per consumer instance: up to 20 unacknowledged messages are processed
  concurrently. Ordering is per queue only, and no consumer relies on it.
- **Publish latency** is one confirm round trip. Publishers wait for it; only the outbox relay
  sends a batch and then awaits its confirms together.
- **Retry costs one extra publish** with confirm, plus a 5 s wait, per failed attempt. Ten attempts
  span about 50 s before a message is parked.
- **Heartbeat** every 15 s. Reconnects are automatic, retried every 2 s, and handlers and broadcast queues are set up
  again on reconnect.
- **Quorum queues** cost more disk and network than classic queues. In exchange, a 3-node cluster
  replicates every queue with no code change.
- **No tooling yet** for alerting on parking-queue depth or replaying parked messages (decisions
  § 7, item 2).
