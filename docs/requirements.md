# Window: requirements

The task as given, followed by the questions asked about it: the clarified answers, and the open
questions with the assumption implemented for each. When a change in behaviour touches one of these
questions, update this file. How the design meets the task is in
[architecture.md](architecture.md); the vocabulary is in [GLOSSARY.md](../GLOSSARY.md).

- [1. Task description](#1-task-description)
- [2. How each requirement shaped the design](#2-how-each-requirement-shaped-the-design)
- [3. Clarified questions](#3-clarified-questions)
- [4. Open questions](#4-open-questions)

## 1. Task description

### Objective

Design and develop "Window", an innovative threat intelligence system designed to detect malicious
activity on endpoint devices.

Endpoint devices will report periodically or on demand on files activities to the server. Window
will manage the endpoint devices state, declare whether malicious indicators are detected and
prevent such.

### Core features

**a. Data reception**

1. Window sends `scan` command via TCP channel and receives endpoint device scan result.
2. REST endpoint for receiving endpoint device's scan result.
3. Scan result: list of file hashes which executed on endpoint.
4. Endpoint devices will identify with UUID (not generated on Window but on endpoint).
5. Each endpoint call/response will include the expected time of the next call.

**b. State management**

1. Manage and show the state of each endpoint device.
2. An endpoint device which did not contact Window on the next expected time will be considered
   **unstable**.
3. An endpoint device which did not contact Window on the next expected time **and** 1 day
   (configurable) passed since its last contact will be considered **inactive**.
4. The endpoint entity will be created on its REST first call.

**c. Hashes analyse**

1. Maintain a dynamic list of known malicious file hashes. The incoming hashes from endpoints will
   be compared with that list to conclude which are malicious.

**d. Elimination**

1. Window sends `terminate` command via TCP channel with list of the malicious files found for the
   endpoint device.

**e. User interface**

1. Endpoints table:

   | #   | Column                  | Notes                                                                                                                   |
   | --- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
   | 1   | UUID                    |                                                                                                                         |
   | 2   | State                   |                                                                                                                         |
   | 3   | Last seen               |                                                                                                                         |
   | 4   | Next expected date      |                                                                                                                         |
   | 5   | Threats count           | Last call malicious files count. Click on threats will show the detected malicious hashes and their elimination status. |
   | 6   | Last communication type | REST, TCP                                                                                                               |

2. Use sorting and pagination.

**f. Error handling**

1. Messages must not be lost, even in the event of error.

### Guidelines

- **a.** Use microservices architecture which each service has its own role.
- **b.** Allowed: Node.js with NestJS (backend), React (frontend), Postgres, MSSQL, MySQL or MongoDB
  (database), RabbitMQ (message queue).
- **c.** Include unit and integration tests.
- **d.** Endpoint devices are out of scope; instead include test clients in the project, written in
  any programming language.
- **e.** Include Dockerfile and docker-compose files.
- **f.** Deliver the source code with a README that provides setup and usage instructions, as well
  as any assumptions made during development.

## 2. How each requirement shaped the design

| Requirement                                                                                            | Effect on the design                                                                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Microservices, each with its own role                                                                  | Four services split by responsibility, each owning its data                                                              |
| Node.js/NestJS, React, a relational or document database, RabbitMQ                                     | NestJS services, React UI, Postgres ([ADR-004](adr/0004-one-postgres-schema-per-service.md)), RabbitMQ                   |
| Scan results arrive over REST, and over TCP in answer to a `scan` command                              | Two entry points (api-gateway and tcp-commander) that produce the same `scan.received` event                             |
| Endpoints identify themselves with their own UUID; each message carries the next expected contact time | The endpoint UUID is the primary key; state is derived from timestamps                                                   |
| Active / unstable / inactive state, with a configurable inactivity period                              | State computed from timestamps, not stored ([ADR-005](adr/0005-endpoint-state-computed-at-read-time.md))                 |
| A dynamic list of malicious hashes                                                                     | hash-analyzer owns the list, with create and delete over REST                                                            |
| `terminate` over TCP for every malicious file found                                                    | Commands stored durably until the endpoint answers ([ADR-007](adr/0007-commands-persisted-until-answered.md))            |
| A UI table with sorting and pagination                                                                 | Sorting and pagination done in SQL, including by state                                                                   |
| Messages must not be lost                                                                              | At-least-once delivery end to end, with idempotent consumers ([ADR-003](adr/0003-at-least-once-delivery-with-outbox.md)) |
| Unit and integration tests, Docker files, a test client                                                | Three test levels, Docker Compose, an endpoint simulator                                                                 |

The task states no scale. The design assumes that the number of endpoints and reports can grow, so
each part should be able to scale out, and that a lost detection or a lost `terminate` is worse than
a delayed one.

## 3. Clarified questions

Answers to the questions asked so far, and how each is implemented.

1. **Two ways a scan result arrives.** Window sends `scan` over TCP and gets the result back, or the
   endpoint reports over REST at its next connection time (not necessarily a fixed interval).
2. **Endpoint first seen over TCP.** It is registered on its first TCP `hello`
   (`endpoint.connected`).
3. **Next expected time.** Set by the endpoint and reported to Window, which tracks it. It must
   carry a timezone offset (`Z` or `±hh:mm`) and name a real calendar day: `2026-02-30` is refused,
   where `Date.parse` alone would read it as 2 March.
4. **Contact.** Any valid, identified communication: a scan report (REST or TCP), a TCP `hello` or
   `terminate_result`, and presence while connected.
5. **Malicious list updates.** Over REST (`/api/malicious-hashes`).
6. **Threats count.** Refers to the last report, so a clean report resets it to 0. History is not
   shown (it is kept in the database).
7. **Scan for an inactive endpoint.** Allowed; the command waits and is sent when the endpoint
   connects.
8. **No next expected time yet** (registered over TCP, not reported yet). Any state may be shown.
   _Chosen:_ active while connected, then unstable (no time given counts as overdue), then
   inactive; "Next expected" shows "—".
9. **Connected but silent.** Active for as long as the TCP connection is open. _Implemented_ as a
   lease that tcp-commander extends every 30 s, so a crashed instance cannot keep endpoints active.
10. **Channels.** Every endpoint uses both: TCP carries commands, REST carries the answers. A scan
    report answering a `scan` command carries its `commandId`, which closes the command.
11. **Who opens the TCP connection.** The endpoint.
12. **Hiding inactive endpoints.** No, they stay listed.
13. **Pending commands** (our choice). One open `scan` per endpoint; asking again returns it
    (`alreadyPending`), and the UI shows that a scan is waiting. No expiry. A `terminate` is still
    delivered after a newer clean report, because the file may still be on disk.
14. **Duplicate reports** (our choice). `scanId` is required on every report, so a retried report
    is counted once. An endpoint retries a report answered `503` (not queued) or `429` (over the
    gateway's per-address rate limit, after `Retry-After`) with the same `scanId`. A report reusing
    another endpoint's `scanId` is parked whole, so it does not count as contact or close the scan
    command it answers either; only a buggy or hostile endpoint gets there, and the parked message
    shows it to an operator.
15. **Clocks.** The clocks of endpoints and of Window's instances are assumed to be NTP-synced. All
    timestamps are stored and exchanged in UTC (ISO-8601). The UI shows them in the viewer's local
    time.
16. **Malicious hash descriptions** (our choice). Re-adding a listed hash with no description, or
    a blank one, keeps the stored description, so a retried or repeated add never wipes it. A
    description cannot be cleared; delete the hash and add it again instead.

## 4. Open questions

Each lists the assumption implemented until it is clarified. The design-level questions for the
team lead are in [architecture.md § 13](architecture.md#13-points-for-discussion).

1. **Scan content.** _Assumed:_ an empty hash list is a valid, clean scan; hashes are hex, 32, 40,
   56, 64, 96 or 128 characters (MD5, SHA-1, SHA-224, SHA-256, SHA-384, SHA-512), case-insensitive;
   at most 10,000 hashes per report. New reports can no longer claim more than 30 days of quiet: a later
   `nextExpectedAt` is clamped to 30 days ahead (`MAX_NEXT_EXPECTED_DAYS`) rather than refused, so a
   far-future date cannot keep an endpoint active forever and the report is not lost; a past
   date is accepted (the endpoint is simply overdue). Hours run 00–23, and a date outside years 1–9999 (in UTC) is refused. Hashes already stored with another
   length of 32–128 characters (accepted before) can still be removed and still flow through events
   and `terminate_result`, but a new report or list entry, including updating such an entry's
   description, needs a standard length. Agents must send standard digests: one hash of another
   length refuses the whole report.
2. **Inactivity threshold.** _Assumed:_ one global setting (`INACTIVE_AFTER_MS`), not per endpoint.
3. **Scan for a UUID Window has never seen.** _Assumed:_ accepted and kept until that endpoint
   connects. The UI lists the endpoint once it connects or reports, but does not mark that scan as
   waiting: state-manager had no endpoint to mark it on. The scan is still sent and its report shown.
   Should it be refused?
4. **Elimination status.** _Assumed:_ `pending` until the endpoint answers `eliminated` or
   `failed`; no separate "sent" status and no automatic retry of a failed elimination.
   `eliminated` is final: a later `failed` answer (a duplicate `terminate`, the file already gone)
   does not undo it, while `failed` can still become `eliminated`. `terminate` is delivered at
   least once, so endpoints must de-duplicate by `commandId`. A stored `terminate` whose payload is
   corrupt is closed unsent with `failed_reason` in `commander.commands`; its threats stay
   `pending`, since state-manager is not told.
5. **Security.** No authentication of endpoints (REST/TCP) or UI users, and no TLS. Is this in
   scope? _Known limitation until it is:_ a TCP `hello` for an endpoint that is already connected
   on the same tcp-commander instance replaces the old connection, so anyone who knows a UUID can
   take over that endpoint's commands and report for it. Refusing the newcomer instead would not
   stop this (an attacker can simply connect first, or while the endpoint is offline) and would
   lock out real reconnects: after a crash, NAT rebinding or network switch the old socket stays
   half-open until keep-alive closes it, about 40 s after its last traffic, or up to about 15 min
   on Linux if Window wrote to it meanwhile (kernel retransmission timeout; Node cannot set
   `TCP_USER_TIMEOUT`). Only a `hello` racing another `hello` of the same endpoint is refused.
   Authenticating `hello` is the fix.
6. **Who may edit the malicious list,** and is there a feed to import?
7. **Retention.** Scans and threats are kept indefinitely; an outbox row is deleted as soon as
   RabbitMQ confirms it. Required retention?
8. **Parked messages.** Messages that keep failing wait in `*.parking` queues for an operator; no
   alerting or replay tooling is included.
