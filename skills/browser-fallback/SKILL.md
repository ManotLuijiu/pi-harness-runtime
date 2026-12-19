---
name: browser-fallback
description: The entry point for interactive browser work - Playwright first, an authorized local Shoulder session only after an observed failure of Playwright
---

# Browser fallback: Playwright first, Shoulder only when Playwright is gone

Playwright is the default for every browser task. **Shoulder is an opt-in
fallback** for interactive browser work, and only for that: it is used when
Playwright is unavailable and an authorized local Shoulder session is ready.

## The rule

| Situation | What to do |
| --- | --- |
| Playwright works | Use Playwright. Never ask for a share. |
| Playwright is installed but its browsers are missing | Playwright stays the default. A task can bring its own browser. When the launch fails, hand the failure over. |
| Playwright is not installed at all, an authorized local Shoulder session is ready | Use the Shoulder share of that session. |
| Playwright is not installed at all, no session is ready | Report that there is no browser route and ask the operator. |
| The lookup of the script does not see the Playwright of the task | The lookup is a lookup in the directory the script runs in. Run the script in the directory of the task and try the Playwright of the task; hand its failure over. |
| Playwright ran and the application failed (an assertion, a selector, a timeout of the application) | The failure is a finding about the application. Do not fall back. |
| The route said `shoulder`, but the request has no evidence of its own | The request is refused when Playwright can still do the work: hand the failure of Playwright to the request as well. It is allowed when the route found that Playwright is not installed at all, because there is no failure to hand over. |

A failure of Playwright is an availability failure only when the browser
itself is missing or cannot start (the module is not installed, the
executable does not exist, the browser cannot launch, the loader of the
machine cannot find a library of the browser, the branded channel of the
browser is not installed). Everything else is a finding, and a finding is
never a reason to switch tools.

A browser that is missing is not a proof that Playwright cannot do the work:
a task can bring its own browser and name it with the `executablePath` option
of Playwright, and the harness does not know the launch configuration of the
task. The script therefore keeps Playwright as the default and lets the
observed failure of the launch open the fallback.

**Never run `shoulder share` yourself.** The line it prints carries the
token of the session: it is a credential of the person who shares the
browser. The scripts of the harness read the line inside the process and
keep the token there. The same holds for the `curl` command of the line -
never run it, because the token would end up in the arguments of a
process and in the output of your tool.

**Never run `shoulder ls` yourself either.** The scripts of the harness read
the listing of the sessions inside the process. The listing names the
transports of every session, and that is how the harness knows that a
session stays on the machine.

## How to decide

The scripts of the harness ship with the package, next to this skill file.
In an installed package they are two directories above this skill file, so
name them once and reuse them in every command below:

```bash
BROWSER_ROUTE="<the directory of this skill file>/../../harness/browser/route.ts"
BROWSER_REQUEST="<the directory of this skill file>/../../harness/browser/shoulder-request.ts"
```

Run the routing script of the harness in the directory of the task:

```bash
bun "$BROWSER_ROUTE" --session <the name of the session of this task>
```

The script looks for Playwright in the directory it runs in. Run it in the
directory of the task, so that the lookup sees the Playwright of the task: a
package of the task that the lookup does not see is not a proof that
Playwright is gone. When the task brings a Playwright of its own, try it
first and hand its failure over.

The path is the same in a checkout of the repository, where the scripts are
at `harness/browser/route.ts` and `harness/browser/shoulder-request.ts`. Use
the path of the installation you have; the two examples above are the
installed package.

The name of the session is **required** for the fallback. The script asks
the CLI for the share of that session and never for the default share of
the CLI: the default share may belong to another session than the one of
this task, and the work of this task must not run in it. A script without
`--session` refuses the fallback before it opens anything and answers that
the fallback needs the name of the session.

It prints one JSON object:

```json
{ "route": "playwright", "reason": "Playwright is available at ..." }
{ "route": "shoulder", "reason": "...", "session": { "transport": "unix", "access": "read-only", "tabs": 1, "name": "demo" } }
{ "route": "none", "reason": "...", "message": "..." }
```

- `route: "playwright"` - carry on with Playwright.
- `route: "shoulder"` - the session is named by the same object. Use that
  session for every request.
- `route: "none"` - the `message` says what the operator has to do. Report
  it and stop; do not invent a route.

The script only reads: it never starts a share, never opens a tab and never
changes a page.

When the script cannot read its input, it writes an error and stops with
the code `2`:

```json
{ "error": "the failure file /tmp/playwright-failure.txt could not be read: ENOENT: ..." }
```

That is an error of the input, not a decision about the browser. Fix the
input and run the script again; do not read it as "the work stays on
Playwright".

### When Playwright failed before you ran the script

A browser that is on the machine can still fail to start - a library of the
system is missing, for instance. The executable is there, so the script
alone would answer `playwright`. Hand the failure over, and the script asks
whether the failure is about the browser or about your work:

```bash
bun "$BROWSER_ROUTE" --session <the name of the session of this task> --failure-file /tmp/playwright-failure.txt
```

The file holds the message of the failure, so that a message with quotes
and newlines survives the shell. `--failure "<message>"` works as well, and
it needs the session as well:

```bash
bun "$BROWSER_ROUTE" --session <the name of the session of this task> --failure "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright"
```

Without the session the route cannot open the fallback, so the example
without it always ends in `route: "none"`.

- A failure that names the browser - the browser is missing, it cannot
  start, it does not start in the time that the task allows, its
  dependencies are missing - opens the fallback.
- A failure that is about your work - an assertion, a selector, a timeout
  of the application - keeps the work on Playwright. Do not fall back for it.

A failure that you hand over decides by itself, so the script does not ask
the Playwright of the workspace whether it can do the work. A workspace
that cannot load Playwright still gets its answer. Without a failure the
script has to ask, and the question is asked in the process of the script:
a Playwright that blocks while it loads can hold the answer, and the time
that the harness gives the command is the bound of that wait.

## The session of a share

The session is named by the routing decision. Pass that name to every
request, so that the request answers for the session of the decision and not
for another one:

```bash
bun "$BROWSER_REQUEST" --session <the name> --failure-file /tmp/playwright-failure.txt guide
```

The guide comes first: it says what the person allowed, and every other
endpoint of the session is read after it. The file of the failure is the file
you handed to the routing script, and **every** command that reads the
session carries it, so that a command that is copied keeps the proof that
Playwright cannot do the work:

```bash
bun "$BROWSER_REQUEST" --session <the name> --failure-file /tmp/playwright-failure.txt guide
```

After the guide, the state of the session answers what it shares:

```bash
bun "$BROWSER_REQUEST" --session <the name> --failure-file /tmp/playwright-failure.txt state
```

When the route answered `route: "shoulder"` because Playwright is not
installed at all, there is no failure to hand over and the request needs no
evidence. This is the only block without the file of the failure:

```bash
# no failure to hand over: Playwright is not installed at all
bun "$BROWSER_REQUEST" --session <the name> guide
bun "$BROWSER_REQUEST" --session <the name> state
```

The name of the session is **required**. A request without `--session` is
refused before a share is opened, because a request without a name would
land on whatever share the CLI answers with, and that share can belong to
another session than the one of the decision. The same holds for the
routing script: it asks the CLI for the share of the session that you
named, and it refuses a share whose session has another name.

The request script reads the line of the share inside the process and keeps
the token there. It never starts a share of its own. It checks that the
share it reached is the session of the decision, and it refuses the request
when it is not.

### The request needs the same evidence as the route

The request script is the boundary of the request, so it asks the same
question as the routing script: can the work stay on Playwright? It reads the
failure of Playwright exactly as the route reads it, and it refuses the
request when the failure is a finding about your work or when nothing shows
that Playwright cannot do the work. The share of Shoulder is never opened
for a request that it cannot prove.

The flags of the failure are removed before the endpoint is read, so the
endpoint of the request is the first argument that is left.

A request that cannot be authorised stops with the code `1` and the reason:

```text
the request is refused: the work can stay on Playwright. Pass --failure or --failure-file with the failure of Playwright when the browser cannot start.
```

A failure file that cannot be read stops the request with the code `2` and
the error of the input, exactly as the route does:

```json
{ "error": "the failure file /tmp/playwright-failure.txt could not be read: ENOENT: ..." }
```

A refusal is the harness telling you that the work belongs to Playwright.
Never turn it into a request anyway.

**The share is read-only.** Every session of Shoulder carries two
credentials, one for reading and one for writing, and the command picks the
one that is asked for. The harness asks for the read-only one, so a request
never types into the browser of the operator. A state that says the access is
a write one is refused: the work of the task would act in the browser of a
person without their approval. The request script checks this again for the
share that it resolves itself, so a request that the route would have
refused is refused as well.

**The session has to stay on the machine.** The line of the share carries
the transport that was asked for, so a session that the operator also opened
on the LAN answers with a local line that hides it. The harness reads the
listing of the sessions before it uses a share and refuses a session that is
open on the network (`lan`, `tailscale`, `tailcat`), and it refuses a
session whose transports it cannot read.

**The browser has to be shared.** A browser session is not shared until the
person has picked a tab on the first screen of Shoulder. Until then the
session is not ready, and the work of the task waits with it. The upstream
serves the endpoints of the browser only for a browser session, so a session
whose state does not say that a browser is shared is refused as well: a
session of a terminal cannot do the browser work of the task.

The endpoints of the session are the ones the upstream serves. **A read-only
share can only read.** The harness refuses a write itself: the request script
accepts only `GET`, and it refuses a `POST` before it reads the failure,
before it derives the authorization and before it contacts the share, so a
write never leaves the machine. The refusal stops the request with the code
`2` and names the reason. The upstream refuses it as well: it answers every
`POST` of a read-only share with the status `403` and the message `this code
is read-only: you can look at the shared tabs but not act in them`.

| Endpoint | What it does | With the read-only share of the harness |
| --- | --- | --- |
| `GET guide` | The guide of the session: what the person allowed. Read it first. | Allowed. |
| `GET state` | JSON: the shared tabs, the current one and your access. | Allowed. |
| `GET page` | The page as readable text, with the actable elements numbered in brackets. | Allowed. |
| `GET screenshot` | A JPEG of the tab (`?format=png` for a PNG). Name a file for it with `--out <path>`. | Allowed. |
| `POST open` | Opens the URL of the body in a new tab. | **Refused.** The harness refuses a write before the share is contacted. |
| `POST focus?tab=t1` | Makes a tab current. | **Refused.** The harness refuses a write before the share is contacted. |
| `POST close?tab=t2` | Closes a tab that you opened. | **Refused.** The harness refuses a write before the share is contacted. |
| `POST dialog` | Answers the dialog of the page (`accept` or `dismiss`). | **Refused.** The harness refuses a write before the share is contacted. |

Work that needs an operation the share refuses cannot be done through the
fallback. Do not ask the operator for a write share and do not act in the
browser of the person by another way: report what the work needs, that the
share is read-only, and let the operator decide. Reading the page, the state
and the screenshot is what the fallback is for; a task that has to type, click
or open a tab belongs to Playwright, or to the operator.

The guide of the session says what the person allowed: read-only or
read-write. Read it before you touch anything.

## The boundary

- **The operator starts the share.** Never run `shoulder browser` yourself:
  it starts sharing a browser of the person.
- **One tab, read-only when it is offered.** `shoulder browser -standalone`
  opens a Chrome of its own with its own profile, `shoulder browser` shares
  the tab that is in use, `shoulder browser -tabs new` opens a tab for the
  agent. Never share every tab (`-tabs all`) and never share another profile
  than the one the operator chose.
- **Never expose the session on the network.** The share belongs to the Unix
  socket of the machine or to the loopback. The transports `lan`, `tailscale`
  and `tailcat` are not yours to use, and a session that the operator opened
  on them is refused by the harness.
- **Never install anything.** The fallback works with the CLI that is there.
- **Never write the token of a share into a log, a message or a file.** It is
  a credential of the person who shares the browser.
- **Never bypass the sandbox or an approval.** The share is an ordinary tool
  with the ordinary limits.
- **The browser of a person is not a test environment.** Do not buy, send,
  post, delete, accept terms or change settings; do not type a password.
  The share of the harness is read-only, so it opens no tab and there is no
  tab of yours to close. A tab that a task opens with Playwright is closed
  by the task itself.

## The E2E results and the scrapers

The fallback covers interactive browser work only. The E2E runner of
Playwright, the quota scrapers and the auth scrapers keep their own paths and
never fall back to a shared browser.
