# @pi-harness/logging

Centralized structured application logging for pi-harness.

```text
client: producer -> classify -> redact -> sample -> buffer -> webhook -> local spool
server: POST /api/logs -> authenticate -> validate -> durable outbox -> 202
                                                        |
                                                        v
                                              worker -> R2 -> done
```

- **Classification**: an event allowlist decides what may leave the machine. Prompts,
  responses, command output and the catch-all `harness.log` mirror stay local.
- **Redaction**: credential-looking keys, bearer tokens, JWTs and long token runs are
  replaced; strings are truncated and structures are depth limited.
- **Sampling**: minimum level, a deterministic sample rate for `debug` records and a
  per source+event rate limit. Errors are never sampled away.
- **Buffering**: bounded in-memory buffer; when it is full the least severe record is
  dropped and the drop is counted.
- **Delivery**: transports are a FALLBACK chain by default (the first success wins,
  the rest are skipped - never a broadcast). `PI_LOG_DELIVERY=fanout` switches to
  BROADCAST: every transport receives every batch, each transport tracks its own
  success (`getTransportStatus()`), and the batch is spooled only when *every*
  transport failed. If all of them fail the batch is spooled to disk as NDJSON and
  retried on the next flush.
- **Durability**: the server only answers `202` after the batch is written to its
  durable outbox. A background worker uploads it to R2 with a bounded backoff.

## Usage

```ts
import { centralInfo, centralWarn, initCentralLogging } from "./packages/logging/dist/index.js";

initCentralLogging();                       // reads the environment and the key files
centralInfo("harness.service-diagnostics", "service.check", "service is up", { durationMs: 3 });
```

The event name decides whether the record may be shipped: use an allowlisted shape
(`service.*`, `session.*`, `validation.*`, `harness.service-diagnostics.*`,
`harness.planner.decision`, `harness.glm-quota.quota`) or a `warn`/`error` level.

## Transports

| Transport | Purpose |
|-----------|---------|
| `createWebhookTransport` | HTTP POST to the unified webhook server (`/api/logs`) - the client ingress point |
| `createR2Transport` | Cloudflare R2 (S3 API), gzipped NDJSON under a date prefix - normally used by the server, not by clients |
| `LogSpool` | Local NDJSON fallback, rotated by size, with retention |

## Server side

```ts
import {
  LogCredentialStore,
  LogIndexStore,
  LogIngestService,
  LogOutbox,
  LogOutboxWorker,
  createLogHttpHandler,
} from "./packages/logging/dist/index.js";

const credentials = LogCredentialStore.load();
const outbox = new LogOutbox({ dir: `${home}/.pi-harness-runtime/logs/outbox` });
const index = new LogIndexStore({ dir: `${home}/.pi-harness-runtime/logs/index` });
const service = new LogIngestService({ credentials, outbox, index });
const handler = createLogHttpHandler({ service, outbox, index });
```

The credential store decides whether the endpoint exists: without a credential every
write is refused (`503`). The tenant comes from the credential, never from the body.

### Incidents

A log record is a moment, an incident is a recurring problem. The server derives the
incidents from the records it accepts:

- **Versioned**: every incident carries `schemaVersion: 1`; the Qdrant collection is
  `log_incidents_v1`, so a schema change means a new collection.
- **Stable fingerprint**: the same failure produces the same fingerprint even when the
  message carries a changing timestamp, id, path or number.
- **Server derived tenant**: the `tenant_id` comes from the ingest credential, never
  from the request body, and it is the filter of every query.
- **Durable**: the source of truth is plain NDJSON
  (`~/.pi-harness-runtime/logs/incidents/<tenant>/incidents-<day>.ndjson`); Qdrant
  holds the searchable view.

```ts
import { IncidentStore, IncidentQdrantWriter } from "./packages/logging/dist/index.js";

const incidents = new IncidentStore({ dir: `${home}/.pi-harness-runtime/logs/incidents` });
const service = new LogIngestService({ credentials, outbox, index, incidents });
// POST /api/logs/incidents - tenant scoped, bounded
```

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/logs` | POST | Accept a batch. `202` only after the durable write. |
| `/api/logs/query` | POST | Read-only, tenant scoped metadata query. |
| `/api/logs/incidents` | POST | Read-only, tenant scoped incident query. |
| `/api/logs/health` | GET | Queue depth, oldest pending age, failure count. |

## The pairing of a machine with a receiver

A machine that delivers its trace to a receiver needs a credential of that
receiver. The pairing issues that credential: the owner creates an
**invitation** for one machine, and the machine redeems it exactly once.

```text
owner                          machine
------                          -------
admin bootstrap   -> the first administrator of the receiver (local, once)
admin invite      -> an invitation for one installation id
                   -> the secret travels to the machine out of band
                                   harness-logs pair --endpoint <url> --invitation <secret>
                                   -> the machine redeems the invitation
                                   -> the receiver issues a credential for that machine
                                   -> the client verifies it and stores it privately
```

### The commands

```sh
harness-logs status                                        # the state of this machine
harness-logs pair --endpoint <url> --invitation <secret>    # pair this machine
harness-logs admin bootstrap [--tenant <id>]                # the first administrator, locally
harness-logs admin invite --installation <id> [--label <text>] [--ttl <seconds>]
harness-logs admin list
harness-logs admin revoke --id <id>
harness-logs admin rotate --id <id>
harness-logs admin read [--installation <id>] [--session <id>] [--project <name>]
```

The receiver address comes from `--receiver` or from `LOG_RECEIVER_URL`. There
is no built-in address: the deployment of the receiver is a decision of the
owner, and the command line never guesses it.

### The rules

- The **installation id** of the machine is the binding: a credential that
  belongs to one machine may not write the batch of another machine. The
  receiver answers such a batch with `403` and the code
  `installation_mismatch`.
- An **invitation** is used once, it expires, it is bound to one machine and
  the redemption is rate limited. The plaintext of the invitation and the
  plaintext of a credential travel exactly once; the files of the key
  directory keep the hash only, with the mode `600`.
- The **first administrator is bootstrapped locally**: there is no route that
  creates an administrator without a credential.
- An **invitation never grants the admin scope**: it may only pair a machine
  for the write and the read.
- The **owner-wide read** is a separate credential with its own limits. The
  limits live in the credential and the server applies them, so a request
  cannot widen its own view by naming another machine.
- The **legacy shared token** and the legacy entries of the credential file
  keep working exactly as before.

### The transport of the trace

The endpoint of the delivery is resolved in this order:

1. `PI_SESSION_DIAGNOSTICS_URL`
2. `PI_LOG_WEBHOOK_URL`
3. the durable paired endpoint (`~/.pi-harness-runtime/keys/log-ingest-endpoint.txt`)

A normal startup never enrolls a machine, never regenerates a token, never
overwrites a working credential and never selects a receiver of the
maintainer. The state of the pairing is visible in the startup row of the
session and in `harness-logs status`.

### The requirements of the transport

- A remote receiver needs **HTTPS**. A plain HTTP is only allowed on a
  loopback address (`127.0.0.1`, `::1`).
- A **redirect is never followed** with an invitation or with a credential:
  the answer is refused with the code `redirect_refused`.
- The receiver needs a **name** that resolves, a **certificate** that the
  machine trusts and a **port** that is reachable from the machine. The
  address of the receiver is a decision of the owner; nothing in the harness
  assumes one.

### The recovery

| Situation | What happens | What the owner does |
|-----------|--------------|---------------------|
| The pairing failed | The previous credential keeps working, the issued one waits in the pending file | `harness-logs status` names the state, `harness-logs pair` retries |
| The machine is lost | The credential of the machine is revoked | `harness-logs admin revoke --id <id>` |
| The credential leaked | The credential is rotated, the binding and the limits stay | `harness-logs admin rotate --id <id>` |
| The machine is unpaired | The credential is revoked and the key files of the machine are removed | `harness-logs admin revoke --id <id>` |

### The implementation status

| Piece | State |
|-------|-------|
| The credential store with the machine binding, the limits and the rotation | shipped |
| The invitation store with the single use, the expiry and the rate limit | shipped |
| The routes of the management and of the pairing | shipped |
| The client with the private files, the verification and the redirect refusal | shipped |
| The command line `harness-logs` | shipped |
| The state of the pairing in the startup row | shipped |

## Configuration

See the "Centralized Application Logging" section in the repository `AGENTS.md`.
