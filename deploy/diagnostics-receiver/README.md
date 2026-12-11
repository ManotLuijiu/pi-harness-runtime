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

| File                          | Meaning                                                              |
| ----------------------------- | -------------------------------------------------------------------- |
| `receiver.ts`                 | The bootstrap of the receiver: the wiring, the paths, the listener.  |
| `lib.sh`                      | The shared parts of the start and the stop: the ownership of the process, the lock, the readiness. |
| `start.sh`                    | Starts the receiver detached, proves it is ready, and writes its pid and its state. |
| `stop.sh`                     | Stops the receiver through its own pid, after the ownership of the pid is proven. |
| `acceptance.ts`               | The acceptance of a deployed receiver.                                |
| `verify-final.sh`             | The full validation: the acceptance after a restart, plus the proof that nothing in production moved. |
| `verify-client.sh`            | The acceptance of the CLIENT: the configuration of the trace, a live session, the delivery in the view of the receiver. |
| `verify-outage.sh`            | The acceptance of the outage and the recovery of the receiver.        |
| `verify-lost-ack.sh`          | The acceptance of a lost acknowledgement: the retry must not duplicate the views. |
| `drop-ack-proxy.ts`           | The proxy that forwards a batch to the receiver and drops the answer of the first delivery. |
| `verify-diagnostics-final.sh` | The final validation of the diagnostics of the machine: the three acceptances of the client, the deployed artifacts against the repository, and the proof that nothing in production moved. |
| `verify-repaired-client.sh`   | The acceptance of the REPAIRED client of the machine.                |
| `probe-client.mjs`            | The probe of the client: one event, and what the delivery did.       |
| `verify-reboot.sh`            | The SIMULATOR of the reboot: the entry of the crontab in a cron. It is not the acceptance of a real boot. |
| `verify-post-reboot.sh`       | The READ-ONLY acceptance after a real reboot: it reads, it never starts, stops or signals anything. |

## The deployment

```sh
mkdir -p ~/.pi-harness-runtime/diagnostics-receiver
cp receiver.ts lib.sh start.sh stop.sh acceptance.ts verify-final.sh \
   verify-client.sh verify-outage.sh verify-lost-ack.sh drop-ack-proxy.ts \
   verify-diagnostics-final.sh verify-repaired-client.sh probe-client.mjs \
   verify-reboot.sh verify-post-reboot.sh \
   ~/.pi-harness-runtime/diagnostics-receiver/
cd ~/.pi-harness-runtime/diagnostics-receiver
mkdir -p vendor
cp -r <the built packages/logging> vendor/logging
chmod 700 start.sh stop.sh verify-final.sh verify-client.sh verify-outage.sh \
   verify-lost-ack.sh verify-diagnostics-final.sh verify-repaired-client.sh \
   verify-reboot.sh verify-post-reboot.sh
chmod 600 receiver.ts drop-ack-proxy.ts probe-client.mjs
```

The receiver needs the **built** logging package. It is a TypeScript package:
build it with `bun scripts/build-packages.ts` (or
`bun node_modules/typescript/bin/tsc -p packages/logging/tsconfig.json` when
the machine has no `node`), and vendor the result. The scripts in this
directory expect the built package at `vendor/logging/dist`.

`lib.sh` is sourced by `start.sh` and `stop.sh`, so it has to travel with
them. The three files share the paths of the machine: the deployment comes
from `HOME` (`~/.pi-harness-runtime/diagnostics-receiver`), the credential
from `~/.pi-harness-runtime/keys/log-ingest-token.txt`. Every path and every
bound (`HOST`, `PORT`, `BUN`, `REQUEST_TIMEOUT`, `START_TIMEOUT`,
`STOP_TIMEOUT`, `LOCK_ATTEMPTS`, `LOCK_SLEEP`) can be overridden from the
environment, which is what lets the scripts be exercised against a temporary
home without touching the machine.

## The process of the receiver

The receiver is a user-level process, so the deployment manages it through
its own pid. **A pid is not a proof**: the kernel reuses the numbers, so a
pid file that outlived its process can name an unrelated program of the same
user. The scripts therefore prove the ownership of a pid before they signal
it:

- the pid is a positive number (a zero is a process group, a negative number
  is every process),
- the process belongs to this user,
- the entry of the receiver is one of the **own arguments** of the process
  (a shell that merely mentions the path in its command line is not the
  receiver),
- the birth identity of the process (the start time of `/proc/<pid>/stat`)
  matches the state file, when there is one.

A pid that fails the proof is a residue: the file is removed and **the
process is not signalled**. The start and the stop are serialized with a
lock (the atomic creation of a directory), and the pid file and the state
file are written atomically, so a crash never leaves a half written state.

The state file `receiver.state` holds the pid and the birth identity. The pid
file `receiver.pid` holds the pid alone, so every other script of the
deployment keeps reading it.

**The pid of the launch is not the pid of the receiver.** `setsid` forks when
it is a process group leader, so the pid of the launch can be an intermediate
that leaves at once. The start therefore resolves the pid of the receiver
from the process itself: the owner of the port when the system can name it,
and otherwise the process whose own arguments hold the entry. The pid file
and the state are written from the **resolved** pid, so the state never
names a process that is already gone.

**A second start never starts a second receiver.** The start asks the
readiness before it launches anything: a receiver that answers is adopted
(the pid is resolved and the state is written), and a receiver whose process
cannot be proven is reported and left alone - it is never signalled and no
second receiver is launched on its port. The lock of the deployment records
its owner, and it is taken over only when that owner is dead: a lock that is
old is not a free lock, because an owner may hold it longer than any age.

**A busy port never gets a launch.** The readiness is one question to one
listener, and a listener that answers late, answers something else or never
answers still holds the port. So a launch is guarded by a proof that the
port is free, and the only proof of a free port is the refusal of the
kernel: a refused connection means that nobody listens. When the port is
busy the start waits inside its own deadline for the listener to prove
itself as the receiver and adopts it, and when the listener never does the
start fails visibly - no second receiver is launched, and the receiver that
was already running is left alone.

**A receiver that is still starting is never started twice.** A receiver of
this deployment runs before it takes the port: the start that launched it
needs a moment to bind it, and the port looks free in that window. So the
process table is asked before every launch, and a process of this user whose
command line holds the entry of the deployment is the receiver of this
deployment. The start waits inside its own deadline for that receiver to
answer and adopts it, and when it never answers the start fails visibly - a
second receiver is not launched, and the process is not signalled.

**The launch has a lock of its own.** The window above is invisible to every
check of the other start: the receiver has no pid file yet, it does not
answer yet, the port looks free and the process table does not hold it yet.
So the launch takes a lock of its own (`.receiver.launch.lock`), and it
takes it **before** the launch and holds it until the receiver is proven.
A start that finds that lock held by a living owner waits inside its own
deadline for the receiver of that owner and adopts it, and when no receiver
comes the start fails visibly - no second receiver is launched, and no
process is signalled. The lock of the launch lives in the deployment
directory and not in the lock of the deployment, so it holds even when two
starts do not share the lock of the deployment. Its owner is written
atomically, and it is taken over only when that owner is dead: a lock whose
owner lives is never taken over, and a lock without an owner is a residue
only when it is old.

**The answers are asked again inside that lock.** Every check of the start was
asked before the lock was taken, and the state of the machine changes between
the question and the launch. So the start asks the readiness and the port
again **inside** the lock, immediately before it launches: a receiver that
answers in that window is adopted, a port that is busy in that window never
gets a launch, and the start waits inside its own deadline for the listener
to prove itself as the receiver. When the port is busy and no receiver of this
deployment answers on it, the start fails visibly - no second receiver is
launched, and no process is signalled.

## The readiness of the receiver

`start.sh` does not believe that the receiver is up because a socket
answers. The health route of the receiver answers `503` without a
credential, `401` without the right one and `200` with the body of the
receiver, so the readiness

- sends the credential of the key file (the value is never printed),
- requires the status `200` **and** the body of the receiver
  (`"configured":true`), so an unrelated listener cannot pass for it,
- bounds every attempt (`REQUEST_TIMEOUT`, three seconds), so a listener
  that never answers cannot hold the startup,
- bounds the whole startup (`START_TIMEOUT`, sixty seconds).

When the startup fails, only the process that the script started and that is
proven to be ours is stopped; the reason stays visible in the log and in the
exit code.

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

## The pairing of a machine

The shared token of the section above is the credential of the machine that
runs the receiver itself. A **remote** machine needs its own credential, and
the pairing issues it: the owner creates an invitation for one installation id
and the machine redeems it exactly once.

### The owner side (on the machine that runs the receiver)

```sh
# the first administrator, once, and only locally
harness-logs admin bootstrap --tenant frappe-target

# an invitation for one machine (the installation id of that machine)
harness-logs admin invite --installation <the installation id of the machine> \
  --label <a name for the owner> --ttl 3600

harness-logs admin list
harness-logs admin revoke --id <the id of the credential>
harness-logs admin rotate --id <the id of the credential>
```

The administrator is **bootstrapped locally**: there is no route that creates
an administrator without a credential, so nobody can become an administrator
over the network. The address of the receiver comes from `--receiver` or from
`LOG_RECEIVER_URL`; the command line never guesses an address.

The plaintext of an invitation is returned exactly once. It is never written
to a file of the receiver and never printed in a log; the receiver keeps the
hash of it in `~/.pi-harness-runtime/keys/log-pairing-invitations.json` with
the mode `600`.

### The machine side (the copyable setup prompt)

```text
This machine delivers the trace of its sessions to a receiver of the owner.

1. Run this command with the secret of the invitation and the address of the
   receiver:

   harness-logs pair --endpoint <the url of the receiver> --invitation <the secret>

2. The command verifies the credential before it uses it. When it answers
   "paired", the trace of the sessions is delivered. When it answers
   "failed", the reason is named and the previous credential keeps working.

3. `harness-logs status` shows the state of the machine at any time.
```

The command stores the credential, the endpoint and the state of the last
attempt in `~/.pi-harness-runtime/keys/`, every file with the mode `600`:

| File | Meaning |
|------|---------|
| `log-ingest-token.txt` | The credential of this machine, verified. |
| `log-ingest-token.pending.txt` | A credential that waits for its verification. |
| `log-ingest-endpoint.txt` | The paired receiver. |
| `log-ingest-pairing-status.json` | The outcome of the last attempt: the outcome, the code and the time. Never a secret. |

### The requirements of the address

- A **remote** receiver needs **HTTPS**. A plain HTTP is only accepted on a
  loopback address, so the receiver of the target (`127.0.0.1:18099`) is
  reachable without a certificate, and a receiver across the network needs a
  name that resolves, a certificate that the machine trusts and a reachable
  port.
- A **redirect is never followed** with an invitation or with a credential.
  The pairing is refused with the code `redirect_refused` instead of sending
  the secret to another origin.
- The **binding** is the installation id of the machine: a credential of one
  machine may not write the batch of another machine.

### The recovery

| Situation | What happens | What the owner does |
|-----------|--------------|---------------------|
| The pairing failed | The working credential of the machine is untouched | `harness-logs status` names the reason, `harness-logs pair` retries |
| The machine is lost | Its credential is revoked | `harness-logs admin revoke --id <id>` |
| The credential leaked | It is rotated, the binding and the limits stay | `harness-logs admin rotate --id <id>` |
| The machine is unpaired | The credential is revoked and the key files are removed | `harness-logs admin revoke --id <id>` |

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

`verify-reboot.sh` is a **simulator**: it proves what that promise needs
**without** a reboot: the command of the entry works in the environment of a
cron job (the minimal `PATH` of cron, no terminal, the home as the working
directory), the pid file holds the pid of the **running** receiver, and a
second invocation of the entry does not start a second receiver. The script
replays the command without the redirection of the entry, so the output of the
simulation goes to its own file and the boot log stays empty - the emptiness
of the boot log is the honest proof that no real boot has happened since the
entry was installed.

The simulator is **not** the acceptance of a real boot, and it must never be
used as one. It stops the running receiver, it starts the receiver again and
it requires the boot log to be **absent** - a real boot writes that log, so a
real boot would fail the simulator. The acceptance of a real boot is
`verify-post-reboot.sh`, and it is read-only.

What stays unproven by the simulator: that the cron daemon of the target runs
the entry at the boot. Only a real reboot can show that, and a reboot is the
decision of the owner.

### The acceptance after a real reboot

`verify-post-reboot.sh` is the acceptance after a real reboot. It **reads and
reports**: it starts nothing, it stops nothing, it sends no signal, it writes
nothing into the deployment and it never manufactures a boot log.

```sh
# before the reboot: the baseline of the state of the host
./verify-post-reboot.sh record --out /tmp/pre-boot.txt

# after the reboot that the owner authorized
./verify-post-reboot.sh verify --pre-boot /tmp/pre-boot.txt
```

The acceptance demands a **changed** kernel boot id, an **authenticated**
answer of the health route, the **exact** identity and the ownership of the
receiver process, a receiver that **started after the boot** (inside the
window of the cron job, so a receiver that was started by hand does not
pass), the cron startup evidence (the entry is present and it did not change)
and the **continuity** of the durable data of the receiver. The boot log is
reported and never decides on its own: the existence of a file is not a
proof, and an empty log may not prove a failure when the command of the cron
job produces no output.

The facts of the kernel (`BOOT_ID_FILE`, `UPTIME_FILE`, `STAT_FILE`) and
every path of the deployment can be overridden from the environment, so the
acceptance is exercisable against a temporary home without a boot.

## The client

The receiver only answers a client that is configured. The trace of the
sessions leaves the machine over the **ingest route**, with the mode that
delivers to the server:

```sh
# in ~/.pi/agent/settings.json, in the section "env"
"PI_SESSION_DIAGNOSTICS": "both",
"PI_SESSION_DIAGNOSTICS_URL": "http://127.0.0.1:18099/api/logs",
"PI_LOG_INSTALLATION_ID": "<the value of ~/.pi-harness-runtime/installation-id.txt>"
```

Three facts of the client are worth knowing, and all three were measured on
the target:

- The endpoint is the **full ingest route**. The transport of the trace posts
  to the URL as it is given, so a base address answers `404`.
- The **installation id** has to match the schema of the ingest (8 to 64
  characters). The client sends the literal `unknown` when
  `PI_LOG_INSTALLATION_ID` is unset, and the receiver refuses such a batch
  with `400`. The configuration above bridges it; the shipped client resolves
  the id from the key file itself.
- **No token belongs in the settings.** The client reads the same key file
  the receiver reads (`~/.pi-harness-runtime/keys/log-ingest-token.txt`).

The startup row of a fresh session names the state of the delivery:
`[OK] Logging: local + server` when the chain is delivered, and the details
below the row name the queue when it is not.

## The checks

```sh
cd ~/.pi-harness-runtime/diagnostics-receiver
bun run acceptance.ts      # the acceptance of the deployed receiver
./verify-final.sh          # the acceptance after a restart cycle, plus the proof that nothing in production moved
./verify-client.sh         # the configuration of the client and a live delivery
./verify-outage.sh         # the outage of the receiver and the recovery through the armed retry
./verify-lost-ack.sh       # the lost acknowledgement: the retry must not duplicate the views
./verify-diagnostics-final.sh /path/to/the/repository/deploy/diagnostics-receiver
sh verify-repaired-client.sh /path/to/session-diagnostics.repaired.ts
./verify-reboot.sh          # the SIMULATOR: the entry of the crontab in the environment of a cron job
./verify-post-reboot.sh record --out /tmp/pre-boot.txt   # the baseline before an authorized reboot
./verify-post-reboot.sh verify --pre-boot /tmp/pre-boot.txt  # the READ-ONLY acceptance after that reboot
```

The last one is the acceptance of the **repaired** client. The shipped
client of the target sends the literal `"unknown"` as the installation id of
its batch when the environment does not name one, and the receiver refuses
such a batch (the schema of the ingest wants 8 to 64 characters). The script
proves both sides with the real key files of the machine and without any
installation id in the environment: the shipped client is refused with
`HTTP 400`, and the repaired client is acknowledged and leaves the queue
empty. The repaired harness file is its first argument; the default is
`session-diagnostics.repaired.ts` next to the script. The archive and the
queue of the probe live in a temporary directory, so the archive and the
queue of the real client are never touched.

`verify-diagnostics-final.sh` runs the three acceptances of the client,
compares the deployed artifacts with the repository (byte by byte, the
SHA-256) and proves that nothing in production moved. It takes the directory
of the repository sources as its first argument, because the checkout of the
production on the target stays at its own commit: without that argument the
expected hashes are empty and every comparison fails. The directory of the
sources is staged on the target with

```sh
scp -r deploy/diagnostics-receiver frappe@<target>:/tmp/sd-repo
```

The comparison names **every** deployed artifact, so a file that is not in
the list cannot drift from the repository unnoticed. Two drifts were found
that way: a script that had been repaired in the repository and never
redeployed, and a probe that had only ever been staged in a temporary
directory.

Every check reads the token from its key file. `acceptance.ts` is **relative
to the state before the run**: the stores accumulate, so the property to
measure is the number of entries **of the batch that was just delivered** and
the growth of the total, never an absolute count. The same holds for the
acceptances of the client: one entry of the view per **record** of a batch,
and one file of the outbox per **batch**.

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
