# The diagnostics receiver of the centralized application logs

The deployment of the receiver of the **centralized application logging**
(`packages/logging`) on a target machine. The receiver serves the four
routes of the ingest contract:

| Route                 | Method | Meaning                                            |
| --------------------- | ------ | -------------------------------------------------- |
| `/api/logs`           | POST   | Accept a batch. 202 after the durable write.       |
| `/api/logs/query`     | POST   | Read the metadata of the tenant.                   |
| `/api/logs/incidents` | POST   | Read the derived incidents of the tenant.          |
| `/api/logs/health`    | GET    | The queue depth, the oldest pending age, failures. |

The components are the shipped ones of `packages/logging`: `LogCredentialStore`,
`LogOutbox`, `LogIndexStore`, `IncidentStore` and `createLogHttpHandler`.
`receiver.ts` only wires them and points them at the production paths.

## The files

| File              | Meaning                                                              |
| ----------------- | -------------------------------------------------------------------- |
| `receiver.ts`     | The bootstrap of the receiver: the wiring, the paths, the listener.  |
| `start.sh`        | Starts the receiver detached and writes its pid.                     |
| `stop.sh`         | Stops the receiver through its own pid.                              |
| `acceptance.ts`   | The acceptance of a deployed receiver.                                |
| `verify-final.sh` | The full validation: the acceptance after a restart, plus the proof that nothing in production moved. |

## The deployment

```sh
mkdir -p ~/.pi-harness-runtime/diagnostics-receiver
cp receiver.ts start.sh stop.sh acceptance.ts verify-final.sh ~/.pi-harness-runtime/diagnostics-receiver/
cd ~/.pi-harness-runtime/diagnostics-receiver
mkdir -p vendor
cp -r <the built packages/logging> vendor/logging
chmod 700 start.sh stop.sh verify-final.sh
chmod 600 receiver.ts
```

The receiver needs the **built** logging package. It is a TypeScript package:
build it with `bun scripts/build-packages.ts` (or
`bun node_modules/typescript/bin/tsc -p packages/logging/tsconfig.json` when
the machine has no `node`), and vendor the result. The scripts in this
directory expect the built package at `vendor/logging/dist`.

## The credential

The receiver refuses every request without a credential, so the credential has
to exist before the first start:

```sh
mkdir -p ~/.pi-harness-runtime/keys
umask 077
openssl rand -hex 32 > ~/.pi-harness-runtime/keys/log-ingest-token.txt
```

The file holds the shared token. **The receiver reads it and the client reads
the same file**, so one file serves both sides. The value is never printed
and never travels in a command line. The tenant comes from the credential
(`LOG_INGEST_TENANT`), never from the body of a request.

## The ports

The receiver takes a **loopback** port that belongs to no other service. The
production webhook of the target owns `8443` and `8444`; the receiver was
deployed on `18099` and reached only through `127.0.0.1`. Exposing the
receiver on a production port needs root and a restart of the owning service,
which is an owner decision and not part of this deployment.

## The durability

`systemctl --user` is not reliable on the target (`Linger=no`, a degraded
user manager), and a root unit needs root. The durability mechanism is
therefore the **user crontab**:

```sh
(crontab -l 2>/dev/null; echo '@reboot ~/.pi-harness-runtime/diagnostics-receiver/start.sh >> ~/.pi-harness-runtime/diagnostics-receiver/boot.log 2>&1') | crontab -
```

## The checks

```sh
cd ~/.pi-harness-runtime/diagnostics-receiver
bun run acceptance.ts      # the acceptance of the deployed receiver
./verify-final.sh          # the acceptance after a restart cycle, plus the proof that nothing in production moved
```

Both read the token from its key file. `acceptance.ts` is **relative to the
state before the run**: the stores accumulate, so the property to measure is
the number of entries **of the batch that was just delivered** and the growth
of the total, never an absolute count.

## The rollback

```sh
cd ~/.pi-harness-runtime/diagnostics-receiver && ./stop.sh
crontab -l | grep -v 'diagnostics-receiver/start.sh' | crontab -
rm -rf ~/.pi-harness-runtime/diagnostics-receiver
rm -f ~/.pi-harness-runtime/keys/log-ingest-token.txt
```

Nothing else has to be restored: the deployment never touches the checkout of
the production service and never restarts it.

## The archive

The R2 upload is **not** started by this deployment. Without R2 credentials
the accepted batches stay in the durable outbox of the machine, which is
complete for the ingest path: a batch is durable before the endpoint answers
`202`. The R2 credentials are an owner decision.
