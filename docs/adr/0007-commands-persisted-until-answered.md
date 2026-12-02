# ADR-007: Commands are stored until the endpoint answers

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 5.3](../architecture.md#53-endpoint-offline-command-delivered-on-reconnect)

## Context

Endpoints are often offline when a `terminate` or `scan` is issued. tcp-commander can restart, and
it can run as several instances, each holding some of the sockets. Users may click "scan" many
times.

## Decision

We will store every command in `commander.commands` before acknowledging the message that caused
it. Commands are sent when the endpoint says `hello`, sent again if there is no answer after 60 s,
and closed only when the endpoint answers (or, with `failed_reason`, when the stored payload is
corrupt and cannot be sent). An instance that does not hold the socket leaves the
command for the instance that does, which picks it up on its 5 s sweep, or at once when the
`commands.pending` broadcast enqueued with the command reaches it. Each endpoint has at most
one open scan command; a repeated request returns it with `alreadyPending`. Commands do not expire.

## Alternatives considered

- **Send straight from the broker without storing.** This is simpler, but a command for an
  offline endpoint would either sit in a queue forever, blocking that queue, or be dropped. It
  would also not allow "one open scan per endpoint".

## Consequences

- No command is lost when an endpoint is away or tcp-commander restarts, and any instance can
  deliver any command.
- Repeated scan requests do not pile up; the UI is told that a scan is already waiting.
- Delivery is at least once, so endpoints must ignore a `commandId` they have already handled.
- With several instances, a command waits for the `commands.pending` broadcast to reach the
  instance holding the socket, or up to 5 s if that hint is lost.
- A `terminate` is still sent after a newer clean scan, because the file may still be on disk.
