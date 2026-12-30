# Agent Instructions

## Terminology: Two Task Tracking Systems (CRITICAL)

This project has **TWO separate task trackers** with different purposes:

| Term | Tool | Purpose |
|------|------|---------|
| **bd** / **beads** / **issues** | `bd create`, `bd list`, `bd close` | Issue tracker synced with GitHub issues |
| **todo** / **todos** / **task list** | `todo` tool (JSON-RPC) | Local task list for in-session tracking |

**When in doubt, ASK**: If a user mentions "tasks", "todos", or "track this" without specifying, ask:

> **"Did you mean bd (issue tracker) or todo (local task list)?"**

### When to use each:
- **bd (beads)**: Long-lived issues, bugs, feature requests, GitHub-synced items
- **todo (local task list)**: Short-lived session tasks, step-by-step workflows, immediate action items

---

## Pre-Commit/Build Checklist

**BEFORE any `git commit`, `git push`, or `bench build`:**

1. Run `bd ready` to check for pending tasks
2. Check if any todo-list items are marked as done → **mark them complete** with `bd close <id>`
3. Ensure all pending tasks are tracked in bd before committing
4. If todos exist, acknowledge them in response before proceeding

```bash
# Check pending todos before commit
bd ready
bd list --status pending
```

**Why**: Agent often builds/commits without checking todos. This causes incomplete tasks to be forgotten.

## Staged Validation & Test-Cost Discipline (CRITICAL)

A task with a cheap tier and an expensive tier MUST use the cheap tier while the code is still changing. Repeating an expensive regression after every fix is the most common way an autonomous run burns an entire night.

1. **Declare the tiers.** Put the plan in the todo metadata (`metadata.validationPlan`):

   ```json
   {
     "metadata": {
       "validationPlan": {
         "fast": {
           "command": "bun test tests/fast",
           "expectedDurationMs": 18000,
           "datasetSize": 100,
           "owner": "the agent that runs the validation",
           "passCriteria": ["every record is written once", "the counts of source and target match"],
           "failureAction": "stop the job and report the failure of the pilot"
         },
         "full": {
           "command": "bun test tests/full",
           "expectedDurationMs": 2400000,
           "datasetSize": 10000,
           "owner": "the agent that runs the validation",
           "scaleUpFrom": "fast"
         },
         "budgetMinutes": 90,
         "finalTierRequired": true
       }
     }
   }
   ```

   The harness never guesses a tier from a command string. Without a declared plan the current behaviour is unchanged.

   A tier that declares `scaleUpFrom: "fast"` is the scale-up of a large job: it only counts when the fast tier passed. The fast tier of such a plan is the representative pilot and declares `"representative": true`.

2. **Iterate on the fast tier.** After every code edit, rerun the fast tier plus the focused unit/type checks the edit touches.

3. **Run the full tier once.** Run the full tier as the final acceptance check, when the implementation and the fast tier are stable.

4. **Do not repeat the full tier blindly.** Never rerun the full tier after an edit that cannot affect the behavior it covers. If it genuinely must be repeated, say why in one line.

5. **Make the cost visible.** Report each validation run compactly: `[TEST] fast: bun test tests/fast - passed (18s, 100 records)`. A test that is not reported cannot be budgeted.

6. **No false completion.** A todo whose `finalTierRequired` plan is set must not be marked completed while that tier is pending or failed. Pause instead and report what passed, what is pending, and why.

7. **Respect the time budget.** `budgetMinutes` is a soft budget. When it is reached, stop at a safe boundary, report completed and skipped checks, and leave the work open. Never kill a destructive or non-interruptible test mid-run.

8. **The fast tier must be representative.** A small fixture keeps the shape of the data (optional fields, relations, uniqueness, boundary values, aggregates under test), not just the row count. Use deterministic data with cleanup so repeated runs do not accumulate rows.

9. **A large job starts with a measured pilot.** The pilot is the fast tier: it runs over a representative subset (100 records when that is safe) and it is measured, not assumed. The scale-up only starts when the pilot passed, the pilot ran on the declared number of records, and the run stayed inside the budget. A pilot that fails stops the job: report the finding instead of scaling up. The batches of a scale-up are bounded and explicit (`packages/jev-judge/src/batch-plan.ts`), a failed batch is retried instead of restarting the job, and the concurrency limit is always a declared number.

10. **The size of a job is a fact, not a phrase.** The harness assesses the workload of a job from the facts that exist (`packages/jev-judge/src/workload.ts`): a record count that the request declares, the scope that was measured in the repository, the dataset size and the expected duration of a declared tier, and a measured cost per record. A request that says "large refactor" is not a large job, and a request that says "10,000 records" is a large job even when the phrase is missing. A job without any fact is **unknown**, never small. A plan that requires the final tier for a large job but declares no pilot is an incomplete plan: the status says `pilot missing (1)`, the todo stays open, and the reason names the repair (a fast tier with `"representative": true` and a final tier with `"scaleUpFrom": "fast"`). The batches of a job run one at a time unless the caller proves that they write to disjoint destinations.

11. **Record every tier run in the ledger.** The harness never runs the tests, so the run is recorded by whoever knows the result. A run is bound to the code that ran, so the code is captured **before** the test and the record names that capture:

   ```bash
   # 1. capture the candidate of the workspace before the test runs
   bun scripts/validation-run.ts --capture --workspace . --out /tmp/candidate.json

   # 2. run the tests

   # 3. record the run with the candidate that ran
   bun scripts/validation-run.ts --item 12 --tier fast --status passed --duration 18s --dataset 100 \
     --candidate /tmp/candidate.json
   bun scripts/validation-run.ts --item 12 --tier full --status passed --duration 41m \
     --candidate /tmp/candidate.json -- "bun test tests/full"
   ```

   The digest of the candidate names the content of the files of the scope, and the same digest is computed again later: two equal digests mean that the code did not change between the test and the comparison. A run that passed and names no candidate is **refused**: a green result without the code it measured says nothing about the code. The scope resolves against the workspace under test (`--workspace`, else `PI_VALIDATION_WORKSPACE`, else the current directory), and a path that the scope cannot cover is refused and named, so a scope that lost a file never becomes a digest that looks complete.

   A run that passed and names no **identity** is refused as well. The ledger is shared by every session of the machine, and the ids of the items are session-local: the run 42 of one session and the run 42 of another session are two different runs. A run is evidence of the work of a task only when it names the workspace, the session and the workflow it belongs to. The harness publishes the identity of its task (`~/.pi-harness-runtime/logs/task-identity/`), and the recorder reads it; `--session <id>` and `--workflow <id>` name it by hand when the harness published nothing.

   The ledger is plain NDJSON under `~/.pi-harness-runtime/logs/validation-runs.jsonl` (inspectable with `tail` or `jq`) and every record is mirrored into the central logging pipeline. The harness reads it to know which tier already passed, so an unreported run looks like a run that never happened.

**What the harness does with the plan:**

- The continuation message carries the plan, the recorded tier state and the remaining budget, so the agent never re-runs a tier that already passed.
- A scale-up that ran before its pilot passed does not count: the final tier stays pending and the task stays open.
- A plan that declares a large job without a pilot cannot be completed: the plan is incomplete, the reason is reported, and the tier that is missing is named.
- The status line names the phase, the progress, the validation state and the children that really ran.
- When `budgetMinutes` is spent, the item pauses at a safe boundary: nothing is dispatched, the work stays open, and the reason is reported.
- When a todo with `finalTierRequired` is marked complete while that tier is pending or failed, the completion report is suppressed and the item is named instead. A todo may not be reported as done on the strength of an unreported run.

## Versioning Convention

**Only patch-level updates (`1.1.x`)** — no minor/major bumps until the app is fully functional.

When releasing:

```bash
bun scripts/release-all.ts --release-as patch   # default, use this
bun scripts/release-all.ts --release-as minor   # only if explicitly requested
bun scripts/release-all.ts --release-as major   # only if explicitly requested
```

The version of a release follows the published history, not the manifest.
The script reads the last tag and bumps from there, so a release that
follows `v1.1.447` is `v1.1.448`.

## Release Path: develop -> main -> npm (CRITICAL)

`develop` is the branch the work is done on. `main` is the branch npm
publishes. A release is a **tag on `main`**, and only such a tag
publishes.

```bash
# 1. The work is committed to develop and pushed.
git push origin develop

# 2. The version is prepared on develop. The script bumps the manifest,
#    syncs the workspace, commits, pushes develop, and opens the pull
#    request into main.
bun scripts/release-all.ts --release-as patch

# 3. The auto merge workflow merges the pull request into main as soon
#    as the gates are green: "No sensitive terms" and "Tests".
#    The workflow merges the pull request itself, with the commit that
#    was checked. A pull request that is not green waits for a human.

# 4. After the gated merge, tag-release.yml automatically tags main.
# The App-created tag triggers the publish workflow without a local tag command.

# 5. The tag triggers release.yml, which publishes to npm through OIDC
#    and creates the GitHub release.
```

**The merge gate**: `.github/workflows/auto-merge.yml` runs on a pull
request into `main`. It reads the checks of the head commit of the pull
request and merges the pull request when `No sensitive terms` and
`Tests` are both green. The merge is the GraphQL mutation
`mergePullRequest`, with the head commit that was checked - a push to
the pull request after the check has to pass the gates again. The
workflow checks out the base branch and runs no code of the pull
request, so a pull request cannot change the rule that judges it.

**The manual path**: a pull request that a workflow opened starts no
workflow of its own, so the manual run takes that work over.

```bash
gh workflow run auto-merge.yml --ref develop -f open_release_pr=true
```

The manual run opens the pull request from `develop` into `main` when
there is none, reads the same gates and merges the pull request when
they are green.

**Rules**:

- **Never publish from `develop`.** The release workflow refuses a tag
  that is not reachable from `main`.
- **Never run a local `npm publish`.** The registry is published by the
  release workflow, with the OIDC credential of the repository.
- **A tag is a release.** The tag names the version, and the version in
  the manifest of `main` has to be the one the tag names.
- **The npm Trusted Publisher is bound to `release.yml` on `main`.** A
  tag or a branch push cannot publish on its own.

**The alignment of the versions** (the release makes it, nobody
maintains it by hand):

- **npm publishes the version of the tag on `main`.** The release
  workflow reads the version of the released commit and refuses to
  publish a version that npm already has.
- **The channels of the package name the release.** A channel is a
  pointer, and `npm install pi-harness-runtime@develop` resolves the
  channel `develop`. `scripts/align-dist-tags.mjs` names every channel
  that points at an older version and can remove it. The removal is a
  write to the packument, and the registry guards a write with a second
  factor, so it belongs to a session that can answer it - not to the
  release, whose only job is to publish the version of the tag through
  OIDC.
- **A version tag without a published version is a residue.** The
  release reports the tags that are newer than the newest published
  version, because such a tag promises a release that never reached npm.
  The report never deletes a tag: a tag is a public ref, and its removal
  is the owner's decision.

## Local Hooks: Husky (CRITICAL)

The hooks of the repository live in `.husky/` and are managed by
[Husky](https://typicode.github.io/husky/). There is no second hook
mechanism: `core.hooksPath` is `.husky/_`.

```bash
bunx husky            # install the hooks (also done by `bun install`)
```

- **`.husky/pre-commit`** scans the staged change for a client name and
  runs `lint-staged` on the staged files.
- **`.husky/pre-push`** scans the whole pushed range.
- The terms live in `~/.pi-harness-runtime/sensitive-terms.txt` (mode
  `600`), outside the repository. The list is never committed and never
  printed.
- The hooks **fail closed**: a machine without the list stops the commit
  and names the way out. `PI_SENSITIVE_TERMS_SKIP=1` is the documented
  way out for a contributor without the private list — the check of the
  repository does that work for them.
- `git commit --no-verify` and `git push --no-verify` skip the hooks.
  They are an escape hatch for a broken checkout, not a way to work.

**The local hook is the primary protection.** This repository and
`develop` are public: a name that is pushed there is disclosed, and the
check of the repository can only keep it from being merged.

## npm Publish Authentication

- **Normal release path: do NOT run local `npm publish`.** Push the change to `develop`, merge it into `main`, and tag `main`; the release workflow publishes through OIDC.
- **GitHub Actions OIDC release path should not require `npm login`.**
- If a **local/manual npm publish fallback** is needed and `npm whoami` fails, ask the user to run:

  ```bash
  npm login
  ```

  before retrying the publish.
- Do not assume a previous local npm login is still valid.

## Context-Mode Tool Priority

Use tools in this order (highest to lowest priority):

1. **`ctx_batch_execute`** — Multiple commands with queries in one call
2. **`ctx_execute`** — Single command or data derivation
3. **`ctx_execute_file`** — Read/analyze file before editing
4. **`ctx_search`** — Query indexed knowledge base

**File operations**: Always use `ctx_execute_file` to read/analyze files before editing.

## File Copy Rule (Mimic/Clone Between Folders)

**When asked to mimic, clone, or copy code/files from one folder to another:**

1. **USE `cp` or `sudo cp`** instead of writing files from scratch
2. **Do NOT write files from scratch** — copying is faster, more accurate, and preserves exact code
3. **Use `sudo cp` when permissions require it** (different owners, protected directories)

```bash
# ✅ CORRECT - direct copy
cp /path/to/source/file.ts /path/to/dest/file.ts

# ✅ CORRECT - sudo for permission issues
sudo cp /path/to/source/file.ts /path/to/dest/file.ts

# ❌ WRONG - writing from scratch (loses fidelity, wastes time)
write /path/to/dest/file.ts
<content>
```

**Why**: Copying preserves exact code including comments, formatting, and subtle details. Writing from scratch introduces drift and incompleteness.

## NPM Package Build Issues (Important!)

### Bug: Missing `dist/` Directories in Packages

**Problem**: When `packages/*/dist/` is gitignored and a package has `.js` imports but no compiled output, the published npm package will crash pi on load with:

```
Cannot find module '../packages/notification/dist/notification-center.js'
```

**Root Cause**:

- The main build script (`bun scripts/build-packages.ts`) only compiles packages with `tsconfig.json`
- If TypeScript is missing from `devDependencies`, `node_modules/.bin/tsc` doesn't exist
- The build loop silently ignores errors: `|| true`
- Packages get published WITHOUT their `dist/` directories
- Runtime imports from `dist/*.js` fail

**Solution**:

1. Ensure `typescript` is in `devDependencies` (so `tsc` is available)
2. Run `bun scripts/build-packages.ts` locally BEFORE pushing
3. Verify `packages/*/dist/` contains compiled `.js` files
4. Commit the `dist/` output or ensure build succeeds in CI

```bash
# Check if dist exists before publishing
ls packages/notification/dist/

# If missing, build and check again
bun scripts/build-packages.ts
ls packages/notification/dist/
```

**Prevention**: Add `typescript` to `devDependencies`:

```bash
bun add -d typescript
```

**The canonical build**: the compiled output that is committed comes from
`bun scripts/build-packages.ts`, which uses the TypeScript of the root
(`node_modules/.bin/tsc`). A package-level `bun run build` uses the
TypeScript that the package itself installed, and the two write different
source maps for the same source. A package-level build therefore leaves
the tree with a `dist/` that the next canonical build changes again.

```bash
# The build whose output is committed
bun scripts/build-packages.ts
```

## Icon Usage

**This is a Node.js CLI daemon — do NOT add React as a dependency for icons.**

### Default: ASCII (no extra deps, keeps bundle small)

ASCII is the default choice for regular cases — it keeps the bundle small and works everywhere.

```typescript
// Stage indicators
[>>>] [==>] [###] [---] [OK!]

// Status icons
> write   ✓ review   ✗ blocked   ~ retry

// Compact flags (preferred for status lines)
[P] [W] [R] [F]  // plan/write/review/finish
```

**Never use emoji** — they render inconsistently across terminals and fonts, and CJK terminals display them at double width which breaks layout alignment.

### Nice/beautiful icons: Lucide (SVG, no React)

Use `lucide` only when you need polished SVG icons for display in a UI (not terminal output).

```typescript
import { FileCode, CheckCircle, XCircle, AlertTriangle } from 'lucide';

// Render to SVG string (no React, no DOM)
const svg = FileCode({ size: 16, strokeWidth: 2 });
// svg is an HTML string like '<svg width="16" height="16" ...>...</svg>'
```

Or use `lucide-static` for pre-built SVG strings — no runtime import:

```typescript
// No React, just static SVG strings
const icon = await readFile('./node_modules/lucide-static/icons/file-code.svg', 'utf8');
```

**Never use `react-icons`** — it pulls in React as a dependency.

## Todo List Rule (CRITICAL)

**When you identify 2+ tasks, issues, or jobs — add ALL of them to the task list immediately.**

Do NOT just list them in text. Use the `todo` tool to create tracked tasks:

```bash
# Creating multiple tasks at once (use todo tool, NOT bd!)
todo create "Fix initialRemotionData not defined"
todo create "Fix dictionary.title undefined"
todo create "Replace Film icon with themed icon"
```

**Rule**: If you write something like:

- "There are 3 issues: ..."
- "I found several problems: ..."
- "Let me fix these: 1) X 2) Y 3) Z"
- "Here are the tasks to do: ..."

**Then you MUST create Todo items for each one.** Single-issue fixes don't need tracking.

**Why**: Agents often identify issues verbally but forget to track them. This rule ensures nothing slips through.

**Recheck before you create, and after you finish.** The full `todo list`
output can exceed the limit of a tool result and arrive **truncated** — the
first entries only. A truncated list is not an empty list: it is a list you
have not really read. Before you create a task, ask for the open work with
a status filter, which is small enough to read in full:

```bash
todo list --status pending
todo list --status in_progress
```

After the work is done, run the same two queries again and mark every item
that is genuinely finished as completed. A task that is still `pending` or
`in_progress` after the code is merged is a lie the next agent has to
undo.

**Duplicates are a defect.** When a task is created twice, the second copy
is not harmless: the harness reads the list, and a finished task that stays
open blocks the report of the whole work. When you find a duplicate,
tombstone the newer copy (`todo delete`), move the evidence into the
description of the original, and record the validation runs under the
**original** id.

**IMPORTANT**: The `todo` tool and `bd` commands are DIFFERENT systems. Use `todo` for local task tracking.

**Who owns the todo list.** The **agent** creates the todos, the harness
only reads them. Two consequences:

- The kind of a todo is read from `metadata.kind` first and from the title
  prefix second. An explicit kind is more reliable than a prefix, and the
  agent can always set it.
- When the todo provider is not available, the harness says so: the status
  line reads `[?] TODOS unavailable` and the agent is told that the phase
  gate is not active. The harness never claims a gate it cannot enforce.

---

## Priority Habit (CRITICAL)

The habit has two halves: the steps of the agent (MiniMax) and the
scheduling of Jev. The source of the habit is the wiki file
`wiki/minimax-cross-agent-todo-intake-2026-12-22.md`.

### The agent (MiniMax)

1. **Reconcile the active request first.** Read the existing pending and
   in-progress todos. Reuse their IDs, update stale completion criteria
   against the current candidate, and attach evidence to the item it
   proves. Complete an item only after its required review and validation
   pass. Use the existing duplicate handling when two todos cover the same
   work.
2. **Finish the highest-priority work that can proceed.** Move current
   release blockers ahead of routine follow-up. Keep an item's fix, focused
   checks, and closure together where the phase model permits. Create
   separate todos for new deliverables and required review or validation
   phases. Record routine bookkeeping in the original item.
3. **Identify the owner of each blocker.** Keep engineering work, operator
   decisions, and external blockers visible with their own next action.
   Raise an owner decision when it blocks progress, then continue
   authorized independent work.
4. **Bound review work.** Give each reviewer a diff slice, a specific
   question, and a concise output requirement. Use the tools available to
   that reviewer. Ask for a short checkpoint and set a deadline appropriate
   to the slice. On timeout, keep the verified findings and review only the
   outstanding scope. A timeout leaves the review open. Preserve
   checkpoints and referenced evidence when moving to a fresh session.

### Jev (scheduling)

- The priority of a todo is `metadata.priority`, a number. **Lower numbers
  represent higher priority.** A missing or invalid value uses the default
  of `2` (the default that `packages/todo-bd-sync/src/sync.ts` already
  reads). The priority stays in the session-local todo metadata: `bd` keeps
  its own role.
- Priority applies **after** the ownership, phase, dependency,
  queued-handoff, validation-budget and approval gates. An urgent item
  that needs an owner answer stays visible as blocked, while a
  lower-priority eligible item advances. Priority applies at a safe
  scheduling boundary and never interrupts an active tool or grants new
  authority.
- In the eligible set, the **highest-priority** item is selected. At equal
  priority, the eligible in-progress work continues first, and the
  existing order is the final tie-break. Every path that chooses the next
  todo uses the same rule, so the continuation of Jev and the lifecycle of
  the request produce the same result.
- The reconciliation report surfaces the work that is ready for verified
  closure and the blockers that need action. It names the selected todo,
  its priority, and the gate that holds a higher-priority item, and it
  publishes the counts of runnable work and of owner or external blockers,
  so a large pending total stays actionable.

### The acceptance of the habit

- A ready release blocker wins over routine work at the next safe boundary.
  Equal-priority and legacy todos keep deterministic behavior.
- A high-priority item blocked on approval, review, validation, or
  dependency remains visible. An eligible item advances without bypassing
  that blocker or the current request's scope.
- The reconciliation reuses existing IDs, updates stale completion
  evidence, and closes only verified work. A todo with a required final
  validation tier stays open until the ledger confirms that tier passed.
- A reviewer timeout preserves the completed slices and schedules only the
  outstanding review work.

---

## Phase Model: Implementation, Review, Validation (CRITICAL)

A task with several steps runs in three phases, and the harness enforces
the order. The todo prefixes are the contract:

| Prefix | Meaning |
|--------|---------|
| `[IMPLEMENT]` | implementation work of the current request |
| `[REVIEW]` | the review of the task diff (one todo per chunk) |
| `[REVIEW-FIX]` | a confirmed finding that has to be fixed |
| `[TEST]` | the validation of the task (the tiers are declared in its metadata) |

**Phase 1 - implementation.** Every open `[IMPLEMENT]` todo (and every
unclassified todo) is implementation work. The phase ends when the list
shows finished implementation work.

**Phase 2 - review.** The review starts **on its own**: as soon as the
implementation is done and the task changed a file, the harness derives the
scope from the task diff, splits it into chunks and asks for one `[REVIEW]`
todo per chunk. You never have to queue a review item to get one. A task
that changed no file completes without a review - there is nothing to
review.

**Phase 3 - validation.** A `[TEST]` todo declares the validation plan of
the task in `metadata.validationPlan` (see the section above) and the
recorded runs in the validation ledger decide whether the task is done:

- The task is **not** complete while the required final tier is pending.
- The task is **not** complete when the final tier failed, timed out or
  errored.
- A plan that requires a final tier but declares none is an error to
  report, not a plan to complete.
- A validation state that cannot be read is never a validation that
  passed.

So the order of a real task is: implement, review the diff, fix the
findings, run the tiers, record them, and only then report the task as
done.

---

### The vocabulary of a handoff (CRITICAL)

A handoff between two agents has a fixed vocabulary, and the agent that
receives one has to produce it.

**The delivery acknowledgement** is exactly one of `accepted`, `queued`,
`refused`, `failed` or `unknown`. A reply that carries a board describes
the work and never changes the meaning of the acknowledgement.

**The reply event** is one of `received`, `started`, `result`, `question`,
`blocked`, `completed`, `queued` or `failed`. A plan that waits is
reported as `queued` with the reason of the wait.

**An informational message** (`inform`) is recorded as delivered and
produces neither a todo nor a receipt.

**A blocked todo** carries three metadata keys: `blockedReason` (why the
work waits), `whoCanClear` (who may release it) and `nextAction` (what
unblocks it). The release of the blocker clears all three with `null`.

---

### Habit: Detect New Tasks from User Prompts (CRITICAL)

**When a new user prompt arrives with tasks that differ from the current in-progress task — add ALL new tasks to the todo list immediately.**

**Trigger**: User prompt arrives while current task is not completed.

**Rule**:
1. Compare new prompt tasks vs current in-progress task
2. If they are different/unrelated tasks → call `todo create` for EACH new task BEFORE starting work
3. Do NOT start working on new tasks until they are tracked

**Why**: Agents often start working on new prompts immediately and forget to track them. This habit ensures nothing slips through.

**Example**:
```text
User: "Also, can you check the logs for errors?"
# Current task: Building auth feature (in_progress)
# New task: Check logs for errors (DIFFERENT task)
# → MUST call todo create "Check logs for errors" FIRST
```

**Tip**: You may assign this habit to Jev to consider this strictly. If another prompt comes in before the current task is done, Jev should flag that new tasks need to be added to the todo list.

## The bounded review (CRITICAL)

A review runs in the background and nobody watches it while it works. A
review without a bound is therefore a run that ends only when the machine
is restarted. The bound is decided before the launch, never while the
reviewer is already running.

**The rule.** Every reviewer launch carries a positive finite deadline
(900000 ms by policy, or the timeout that the effective profile of the
reviewer declares) and the checkpoint that comes 120000 ms before the
deadline. A requested timeout that is not a positive integer is refused
before the dispatch. Waiting for a reply of the supervisor does not extend the deadline.
When the time is up, the review stays open: the checkpoint and the findings you have verified are kept, and only the scope you have not read is reviewed again.

**The composite.** The bound of the composite does not bound its children: every child carries its own deadline.
A child whose channel cannot carry a deadline and whose profile declares
none is a configuration gap: report it before the dispatch instead of
starting an unbounded run.

**The resume.** A resume inherits the deadline of the run it resumes, and a
resume of a run whose deadline has passed is refused.

**The dispatch boundary.** The boundary resolves the deadline and the
checkpoint, refuses a request that carries no positive bound, and names the
effective deadline in the instruction of the reviewer, so the reviewer knows
the bound it works under and the supervisor knows the bound it waits for.

The shared rule lives in `packages/multi-phase-review/src/review-launch.ts`
and the deadline policy in `packages/multi-phase-review/src/review-deadline.ts`.

## Remote Server Commands (SSH)

**ALWAYS use detached SSH pattern to prevent long hangs.**

### Anti-Pattern (blocks SSH, hangs ~2000s)

```bash
# WRONG - SSH blocks waiting for background process
ssh user@host "kill old; sleep 2; uvicorn ... &"
# SSH never returns because it waits for uvicorn
```

### Correct Pattern (fast exit, process stays on server)

```bash
# CORRECT - SSH exits fast, process continues on server
ssh -o BatchMode=yes user@host \
  "kill -9 917094 970065 2>/dev/null; sleep 1; \
   cd ~/amos-saas/backend/services/api && \
   nohup .venv/bin/uvicorn amos_api.main:app --host 0.0.0.0 --port 8100 \
   > /tmp/uvicorn.log 2>&1 & \
   echo 'UVICORN_STARTED'"
```

**Key changes:**

- `nohup ... &` — detaches from SSH session
- `> /tmp/uvicorn.log 2>&1` — captures output to file
- `echo 'UVICORN_STARTED'` — SSH exits fast with confirmation
- `-o BatchMode=yes` — non-interactive, fails fast on auth issues

**Why this matters**: A bare `&` in SSH keeps the shell open. `nohup` + redirect + `echo` ensures SSH exits immediately while the process runs on the server.

**For long-running commands**, add a timeout guard:

```bash
timeout 60s ssh -o BatchMode=yes user@host "long-command; echo DONE"
```

### Status files

The `.harness-status` file is consumed by the pi host, which adds its own UI. Keep daemon output plain ASCII:

```
# ✅ Good — plain ASCII with compact flags
[P] planning  |  MiniMax: 5h: 89% left
[W] coding    |  MiniMax: 5h: 89% left

# ❌ Bad — emoji in machine-readable files (CJK alignment issues)
🧭 planning  |  MiniMax: 5h: 89% left
✍️  coding   |  MiniMax: 5h: 89% left
```

---

## Bounded Probes (a command that must always return)

**A probe of a program answers in bounded time, and the bound is absolute.**

### The three mistakes that break a probe

- **A wait per read is not a deadline.** `select()` with a 0.5 s timeout waits for the *next* chunk, not for the end of the program. A program that repaints forever keeps the loop alive, so the loop never ends and the tool call never returns.
- **The output never extends the deadline.** The deadline is measured on the monotonic clock (`time.monotonic()`). Every iteration compares the clock against the deadline, and more output does not postpone the end.
- **Ctrl+Q is not a quit.** The quit of an application belongs to the application, and a terminal may consume the keystroke (the flow control of `IXON` swallows Ctrl+Q). A keystroke is never the way a probe ends: the probe ends the process it owns with a signal.

### The shape of a safe probe

```python
import os, select, signal, subprocess, time

DEADLINE = time.monotonic() + 30.0      # absolute, monotonic
MAX_BYTES = 64 * 1024                   # the captured output is bounded
child = subprocess.Popen(cmd, start_new_session=True)   # the probe owns the group

captured = bytearray()
try:
    while True:
        if time.monotonic() >= DEADLINE:            # the deadline is absolute
            raise TimeoutError("the deadline of the probe was reached")
        ready, _, _ = select.select([child.stdout], [], [], 0.5)
        if ready:
            chunk = child.stdout.read(4096)
            if not chunk:
                break
            room = MAX_BYTES - len(captured)
            captured.extend(chunk[:room])             # the bytes beyond the cap are counted
        if child.poll() is not None:                  # the exit is checked without blocking
            break
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)         # only the group of the probe
        try:
            child.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()                              # the reap
```

The rules of the shape:

- The deadline is absolute and monotonic, and the output never extends it.
- The captured output is bounded by bytes, and the bytes that the bound cuts are counted and reported.
- The exit of the child is checked without blocking (`poll()`), so the probe never waits for a child that already died.
- The cleanup runs in `finally` and ends only the process group that the probe created (`start_new_session=True` gives the child its own group). Never `pkill`, never a pattern of a name, never a negative pid that the probe did not create.
- The child is reaped (`wait`), so no zombie is left behind.
- The timeout of the host tool call is a backstop, not the cleanup: a child in its own session can survive the timeout of the shell of the host, so the probe owns and reaps it.

### The helper of the harness

The harness ships the same shape in TypeScript: `harness/pty-probe.ts` (`runPtyProbe`). It takes its bounds from the budget of the tool call (`harness/tool-budget.ts`), runs the command under a pseudo terminal when the machine has `script(1)`, caps the captured output, ends only the group it created and reports what it proved.

```ts
import { runPtyProbe } from "./harness/pty-probe.ts";
import { decideToolBudget } from "./harness/tool-budget.ts";

const result = await runPtyProbe({
    command: "python3 probe.py",
    budget: decideToolBudget({ kind: "probe" }),
});
if (result.outcome !== "exited") {
    // The truth: the probe did not get a clean exit.
    console.error(result.reason);
}
```

### The elapsed time of a user interface is not the proof that a process lives

A time on a screen is not a proof. A program can print its own status and then hang, and a program can repaint forever. The proof that a process ended is the exit of the child, observed with `poll()` and `wait()`. The proof that a child is gone is a reap.

---

## Default Habits

These habits are automatically enforced by the harness:

### 1. Policy Acknowledgment
On session start, if `[POLICY REQUIRED]` appears:
```
1. Run: harness_rules({ action: "manifest" })
2. Then run: harness_rules({ action: "acknowledge", revision: "..." })
```
This is a one-time step per session.

### 2. Pre-Commit Checklist
BEFORE any `git commit`, `git push`, or `bench build`:
1. Run `bd ready` to check for pending tasks
2. Mark completed todos with `bd close <id>`
3. Ensure all blockers are tracked in bd

### 3. Context-Mode Tool Priority
Use tools in this order (highest to lowest priority):
1. **`ctx_batch_execute`** — Multiple commands with queries in one call
2. **`ctx_execute`** — Single command or data derivation
3. **`ctx_execute_file`** — Read/analyze file before editing
4. **`ctx_search`** — Query indexed knowledge base

**File operations**: Always use `ctx_execute_file` to read/analyze files before editing.

### 4. Secret Management
- **Never hardcode secrets** in source code
- Store secrets in `~/.pi-harness-runtime/keys/`
- Use key file pattern: `~/.pi-harness-runtime/keys/<service>-api-key.txt`
- Reference keys via `key-loader.ts` helper

### 5. Document-Only Changes
- Wiki/documentation changes go in `wiki/` (gitignored)
- API keys, tokens, credentials: **never commit**

### Key Files That Need `sudo` (CRITICAL)

The startup summary names every key file that other accounts on the machine can
read. The harness repairs the permissions itself whenever it can, and a file it
cannot repair is reported with the reason and with the command.

**When the startup report offers a `sudo` command:**

- **Ask the user once.** Offer the command that is in the report: "May I run
  this command for you?" The user decides.
- **Run it with `sudo -n`.** The agent never waits for a password: `sudo -n`
  fails immediately when a password is required.
- **Never ask for a password in the chat.** A password belongs in the terminal
  of the user. When `sudo -n` fails, tell the user to run the command in their
  own terminal.
- **Never run `sudo` without the answer of the user.** The harness repairs what
  it owns; everything else needs the permission of the user.

---

## React Best Practices (CRITICAL)

Agents MUST follow these React composition rules. Violations trigger warnings and require explicit override.

### 6. Component Size Limits

| Threshold | Action |
|-----------|--------|
| 0-150 lines | ✅ Green - No action needed |
| 150-300 lines | 🟡 Yellow - Consider extracting sub-components |
| 300+ lines | 🔴 Red - MUST extract before committing |

**Before writing any React component >150 lines, ALWAYS ask:**
- "Can I extract this into smaller, focused components?"
- "What are the logical sub-sections that could be their own component?"

### 7. Component Extraction Checklist

When a component exceeds 150 lines, extract the following into separate components:

- [ ] **Sub-section with distinct purpose** → Extract to `<SubComponent />`
- [ ] **Repeated JSX structure** → Extract to `<ListItem />` or `<Card />`
- [ ] **Complex stateful logic** → Extract to custom hook `useXxx()`
- [ ] **Large JSX block (>20 lines)** → Extract to `<RenderXxx />` or separate component
- [ ] **Props interface >5 props** → Consider compound components or children-as-function
- [ ] **Conditional rendering block** → Extract to `<XxxView />` or `<Show when={...} />`

### 8. Composition Patterns (Prefer These)

**GOOD - Compound Components:**
```tsx
<Dialog>
  <Dialog.Header>Title</Dialog.Header>
  <Dialog.Body>Content</Dialog.Body>
  <Dialog.Footer><Button>Close</Button></Dialog.Footer>
</Dialog>
```

**GOOD - Children as Content:**
```tsx
<Card>
  <Card.Header title="Info" />
  <Card.Body>Details here</Card.Body>
</Card>
```

**GOOD - Custom Hooks for Logic:**
```tsx
const { isLoading, error, data } = useDataFetch(url);
// NOT: all logic inline in component
```

**BAD - God Components:**
```tsx
// ❌ DON'T: Single file with 500+ lines
// ❌ DON'T: 15+ props on one component
// ❌ DON'T: Multiple unrelated state variables
// ❌ DON'T: Deeply nested conditional rendering
```

### 9. File Naming Convention

```
ComponentName/
├── index.tsx          # Main component (keep <150 lines)
├── ComponentName.tsx  # Re-export from index
├── SubComponent.tsx   # Extracted sub-components
├── useComponent.ts    # Custom hooks
├── types.ts           # TypeScript interfaces
└── ComponentName.test.tsx
```

### 10. Pre-Write Check

**BEFORE starting any React feature, plan the component structure:**

```
Feature: UserDashboard
├── components/
│   ├── UserDashboard/index.tsx      (entry, <100 lines)
│   ├── UserDashboard/StatsCard.tsx   (extracted)
│   ├── UserDashboard/UserList.tsx    (extracted)
│   └── UserDashboard/useUserData.ts  (custom hook)
```

**This prevents the "write big file, then extract" anti-pattern.**

---

## Dev PC vs Production Build Rules

### 11. When to Build vs Run Dev

**Dev PC (hot-reload available):**
```bash
# ✅ DO: Use bun run dev (hot reload, no build needed)
bun run dev

# ❌ DON'T: Run build unless specifically asked
# bun run build   # Wasteful - dev server compiles on-demand
```

**Why?**
- Hot-reload: Code changes reflect immediately
- RAM savings: No parallel build + dev consuming memory
- Speed: Faster iteration cycle

**When on Dev PC with limited RAM (16GB or less):**
- NEVER run both `build` AND `dev` simultaneously
- Only run `dev` - it compiles on-demand
- Explicitly asked to build only when needed

**Production/CI/Server:**
```bash
# ✅ DO: Build before running
bun run build
bun run start

# ✅ DO: Build in CI pipelines
bun run build && bun run test
```

### 12. RAM-Aware Command Decision

**Before running any command, consider:**

| Scenario | Action |
|----------|--------|
| Dev PC, any RAM | `bun run dev` only (no build) |
| Dev PC, 16GB RAM | Never run build + dev together |
| CI/Production | Always build first |
| Server deployment | Build, then run compiled |
| Explicit "build" request | Build as requested |

**Detection:**
- Check for `bun run dev` or `npm run dev` in package.json scripts
- If `dev` script exists, prefer it on Dev PC
- If no `dev` script, fall back to build

### 13. Quick Reference

```bash
# Dev PC (THIS IS THE DEFAULT for local development)
bun run dev        # ✅ Correct - hot reload, saves RAM

# Production/Server/CI
bun run build      # ✅ Correct - pre-compile
bun run start      # ✅ Correct - run compiled

# Explicit workflows
bun run build && bun run test    # CI pipeline
bun run build && bun run start   # Server deployment
```

### 14. Workspace Environment Auto-Detection

**At session start, the harness auto-detects:**
- `.env` / `.env.*` file variables → Dev environment evidence
- `package.json` `dev` script → Hot reload capability
- The environment variable, in this order: the `NODE_ENV` of the process env
  (it decides, also when it names no known mode), then the dotenv files of the
  workspace: `NODE_ENV`, an environment shaped key whose value names a known
  mode (`*_ENV`, `*_ENVIRONMENT`, `*_MODE`, `*_STAGE`, e.g. `AMOS_ENV`), then
  any other environment shaped key - and only then an environment shaped key
  of the process env → development/production/test
- The facts about a Frappe bench (when no variable names a KNOWN mode) → the
  bench is the runtime of a site: its facts name the mode
- The facts about the repository (when no variable names a KNOWN mode) → a
  published source repository without a runtime of its own is a development
  checkout; a `develop`/`development` branch is the fallback
- System RAM → Low RAM warning (<4GB free, or a small machine (<16GB total)
  with less than 6GB free). The warning is about the headroom that is
  actually free, not about the size of the machine: a 15GB laptop with 6.5GB
  free can build, a 32GB server with 3GB free cannot.
- Running processes → dev/build server status

The dotenv files are read from the WORKSPACE (not from the current working
directory), the template files (`.env.example`, `.env.sample`,
`.env.template`, ...) are ignored and a file bigger than 256 kB is not read.
A value that is not provably harmless is masked (`<set>`): only the
`NODE_ENV` of the process env and a value that IS the name of the mode are
shown. A key that only looks like a branch (`BRANCH=production`) never
decides the mode.

**Session variables of a desktop are not environment selectors.**
`GNOME_SHELL_SESSION_MODE`, `XDG_*`, `DESKTOP_*`, `DBUS_*`, ... name the
desktop session, never the environment of a workspace. Some of them end in
`_MODE` or `_ENV`, so they are excluded from the candidates by NAMESPACE,
not by value: their value ("ubuntu", "wayland") says nothing about the mode.

**The repository tier (never production).** It runs when no variable names a
KNOWN mode. A variable whose value names no known mode does not decide: a
virtualenv path (`VIRTUAL_ENV=/home/user/.venvs/app`) and a value this
detector does not know ("staging") say nothing about the environment of the
workspace, so the shape of the checkout may still name the mode. An explicit
`NODE_ENV` keeps deciding - a deliberate "staging" is not replaced by the
shape of the checkout. A published package (a
`package.json` with a name, a version and declared content - `files`,
`bin` or `publishConfig`) without a deployment configuration (no Dockerfile,
compose file, Procfile, fly.toml, render.yaml, railway.json, vercel.json,
netlify.toml, serverless.yml, app.yaml, pm2 ecosystem file, no deploy
workflow) and without a running server is SOURCE CODE that the user runs on
their own machine → `DEVELOPMENT (source-only repository)`. A branch named
`develop` or `development` is the fallback → `DEVELOPMENT (git branch
develop)`. A production branch is NEVER a development checkout, and this
tier never claims production.

**The Frappe bench tier comes before the repository.** A bench is the runtime
of a Frappe site, so it says more about the environment than the shape of a
checkout. The bench is the workspace itself, one of its parents (a bench
holds its apps) or one of its children. The signals are weighed:

| Signal | Names | Weight |
|--------|-------|--------|
| supervisor manages the bench, nginx serves it | production | strong |
| a development server of the bench runs (`bench serve`) | development | strong |
| `developer_mode` on, `live_reload` on, a development branch | development | medium |
| a site in maintenance mode, `bench start` runs, a deployment configuration | production | medium |
| `developer_mode` off | production | weak |
| the scheduler is paused (`pause_scheduler`) | development | weak |

A strong signal decides, unless a strong signal of the other kind contradicts
it - then no mode is claimed. Otherwise the weights decide, and a tie is no
claim. `developer_mode` is deliberately NOT a strong signal: a production
bench with the flag left on is still a production bench, and a development
bench with the flag off is still a development bench. The label names the
deciding signals: `DEVELOPMENT (frappe bench: live reload on, git branch
develop)`.

**The repository is found in the workspace, in its parents, or in a child.**
`git rev-parse` walks up, so a folder inside a repository (a package of a
monorepo) finds the repository of its parent. When the workspace is not in a
repository at all, the children are searched (two levels deep, the heavy
directories are skipped, the first repository in a stable order wins): the
workspace is often the folder above the repository - the root of a monorepo, a
directory of applications, a directory of workspaces.

**The label names what decided.** A mode that came from the repository says
so: `DEVELOPMENT (source-only repository)`. When a variable was seen but did
not decide, the label names it too:
`DEVELOPMENT (source-only repository; VIRTUAL_ENV names no known mode)`.

**This info is shown in UI and delivered to agent context:**
```text
Workspace: ~/pi-harness-runtime | OS: Linux | mode: DEVELOPMENT (from AMOS_ENV in .env) | dev server: running | dev script: available | build script: available | RAM: 10/16
```

The mode words are exactly what the detector emits: `DEVELOPMENT`, `PRODUCTION`,
`TEST` or `UNKNOWN` (with its reason, e.g.
`UNKNOWN (no NODE_ENV or environment variable found)` or
`UNKNOWN (AMOS_ENV in .env names no known mode)`). A known mode also
names its source: `DEVELOPMENT (from AMOS_ENV in .env)` or
`DEVELOPMENT (source-only repository)`.
A dev/build script is a CAPABILITY, not a state: `dev script: available` means
the script exists, not that a server runs. The server state is separate and
never claims more than it knows: `running`, `not detected` (a check ran and
found nothing) or `not checked` (no check was possible, e.g. no `pgrep`).

The OS is part of the line because it decides which command prints the
working directory: `pwd` on Linux/macOS, `(pwd).Path` or `$pwd.Path` in
PowerShell (the plain `pwd` there prints a "Path: " header), `cd` or
`echo %cd%` in the Windows command prompt. The agent context names the
command to use.

**IMPORTANT Rules:**

| State | Action |
|-------|--------|
| `mode: UNKNOWN (…)` | Explicitly ask user before build |
| `mode: DEVELOPMENT` | Use `dev` mode, don't auto-build |
| `mode: PRODUCTION` | Build allowed, but confirm with user |
| `Low RAM` | Never run parallel build + dev |
| `Dev server running` | Reuse it, don't restart |

The status line states the build permission with its reason: `Build allowed:
yes`, `no - low memory` (not enough free memory) or `no - requires explicit
request` (the mode is unknown, so the environment has to be investigated
first). In development mode the permission follows the free memory (a build
needs ~2GB), not the size of the machine.

**Decision flow:**
```text
Check process.env.NODE_ENV first (it decides, also when it names no known mode)
Check the .env and .env.* files of the workspace second
  (NODE_ENV, then an environment shaped key whose value names a mode,
   then any other environment shaped key)
Only then an environment shaped key of the process env (e.g. AMOS_ENV)
A variable whose value names no known mode does not decide
  (VIRTUAL_ENV, a path, a value this detector does not know)
Only then the facts about a Frappe bench
  (the bench is the runtime of a site: its signals decide)
Only then the facts about the repository
  (a published source repository without a runtime of its own,
   or a develop/development branch)
The repository is found in the workspace, in its parents, or in a child
Presence of dev script = capability, not proof of mode
UNKNOWN requires investigation, not auto-build
Production detection ≠ deployment authorization
```


**SQLite stored at:**
```
~/.pi-harness-runtime/workspace-env.sqlite
```

## Single Published App

**`pi-harness-runtime` is the only npm package a user installs.** Every internal app
(logging, jev-judge, contracts, relay, skills, todo-bd-sync, ...) lives in
`packages/<name>/`, is compiled into `packages/<name>/dist/` and ships inside that one
tarball. A user never runs `npm install @pi-harness/<anything>`.

- A runtime **value** import may only point at a built artifact
  (`../packages/<name>/dist/...`). A `packages/<name>/src/<file>.js` specifier only
  exists when somebody compiled a package in place and is never valid in shipped code.
- A package manifest points at the built output (`main`/`exports` -> `./dist/...`).
  There is no exception: a package that ships compiled JavaScript has no buildable
  entry point, so it is not a package.
- Compiled JavaScript never lives next to a TypeScript source: Bun resolves the
  literal `.js` file first, so a stale artifact silently shadows the current source.
- `bun scripts/build-packages.ts` builds every package and fails when a published
  entry point is missing. `bun scripts/verify-package-contents.ts --pack` proves the
  npm tarball contains every runtime import target. Both run in CI and before a
  publish.
- The manifest of the published package names only what it ships, so it has no
  `test`, `build` or `typecheck` script: a consumer that runs them would get a
  broken command. The repository commands are therefore direct invocations:
  ```bash
  bun scripts/build-packages.ts                                  # build every package
  bun scripts/verify-package-contents.ts --pack                  # verify the tarball
  node scripts/typecheck-packages.mjs                            # type check
  node scripts/run-root-tests.mjs                                # the root suite (bun)
  node scripts/run-node-tests.mjs                                # the node suite
  node scripts/run-langchain-tests.mjs                           # the harness suite
  ```

## Centralized Application Logging

All application logs can be shipped to the **unified webhook server** (ingest path),
which is the only component that writes to **Cloudflare R2** (durable archive). The
pipeline lives in `packages/logging` (`@pi-harness/logging`); the harness uses the
process-wide singleton from it.

**Client side** (first success wins, the rest are skipped - a fallback chain by
default, never a broadcast):

```text
producer -> classify -> redact -> sample -> buffer -> webhook -> local spool (~/.pi-harness-runtime/logs/spool)
```

`PI_LOG_DELIVERY=fanout` switches to **broadcast** semantics: every configured
transport receives every batch, each transport tracks its own success, and the batch
is spooled only when *every* transport failed. Fallback stays the default because it
never stores the same batch twice; fanout is the explicit opt-in for "the archive and
the live path must both have it".

**Server side** (durable hand-off, then an independent upload):

```text
POST /api/logs -> authenticate -> validate -> durable outbox -> 202
                                              |
                                              v
                                    worker -> R2 -> done
```

- The local spool is the fallback: if every transport fails the batch is written to
  disk as NDJSON and re-shipped on the next successful flush. Nothing is lost, only delayed.
- The local log files (`~/.pi-harness-runtime/logs/*.jsonl`, `harness/*.log`) stay the
  source of truth. The centralized pipeline is a copy for the archive.
- **Only the server writes to R2.** In `auto` mode the webhook is preferred when
  `PI_LOG_WEBHOOK_URL` is set, so client machines need no R2 credentials.

**What may leave the machine** (`classify`): an event allowlist decides, not a
denylist. Structured service/session/validation events are remote; the catch-all
`harness.log` mirror of a local log line, prompts, responses and command output stay
local. A message only travels when it looks sanitized (one line, short, no path, no
URL with a query string), and fields with a private key name (`prompt`, `output`,
`path`, `url`, `user`, ...) are dropped. `PI_LOG_DIAGNOSTIC=1` relaxes the message rule
for a user who explicitly asked for more - it never widens the event allowlist.

**Configuration** (environment first, then `~/.pi-harness-runtime/keys/`):

| Variable | Meaning | Default |
|----------|---------|---------|
| `PI_LOG_SINK` | `off` \| `auto` \| `r2` \| `webhook` \| `r2+webhook` | `auto` |
| `PI_LOG_DELIVERY` | `fallback` (first transport wins) \| `fanout` (every transport gets the batch) | `fallback` |
| `PI_LOG_LEVEL` | Minimum level that is shipped | `info` |
| `PI_LOG_SAMPLE_RATE` | Share of `debug` records kept (0..1) | `0.1` |
| `PI_LOG_RATE_LIMIT` | Max records per source+event per minute | `60` |
| `PI_LOG_BATCH_SIZE` | Records per batch | `100` |
| `PI_LOG_BUFFER_SIZE` | Records held in memory | `1000` |
| `PI_LOG_FLUSH_INTERVAL_MS` | Automatic flush interval | `15000` |
| `PI_LOG_WEBHOOK_URL` | Ingest URL of the webhook server | unset |
| `PI_LOG_WEBHOOK_TOKEN` | Bearer token for the ingest endpoint | unset |
| `PI_LOG_APP_VERSION` | Version reported with every batch | unset |
| `PI_LOG_INSTALLATION_ID` | Stable id of this installation | generated once |
| `PI_LOG_DIAGNOSTIC` | `1` allows raw messages (events stay allowlisted) | unset |
| `PI_LOG_R2_BUCKET` / `PI_LOG_R2_ENDPOINT` / `PI_LOG_R2_ACCESS_KEY_ID` / `PI_LOG_R2_SECRET_ACCESS_KEY` | R2 credentials | key files |
| `PI_LOG_SPOOL_DIR` | Local spool directory | `~/.pi-harness-runtime/logs/spool` |

R2 credentials are read from the key files `r2-bucket-name.txt`, `r2-endpoint.txt`,
`r2-access-key-id.txt`, `r2-secret-access-key.txt` and `r2-account-id.txt`.

**Rules for producers:**

- Emit through the singleton: `centralInfo/centralWarn/centralError(source, event, message?, fields?)`.
  The `source` identifies the component, the `event` is a dotted name.
- The event name decides whether a record may leave the machine. Use one of the
  allowlisted shapes (`service.*`, `session.*`, `validation.*`, `harness.service-diagnostics.*`,
  `harness.planner.decision`, `harness.glm-quota.quota`, ...) or a `warn`/`error` level.
  An unknown event stays local.
- Redaction is automatic (key names, credential patterns, truncation), but producers must
  not pass user content: prompts, raw model output and message bodies are dropped by the
  redactor, so shipping them is pointless.
- Never put a credential in a log message. The redactor is a safety net, not a licence.
- Prefer a structured event over mirroring a local log line. The `logToFile()` mirror
  (`harness.log`) stays local on purpose - the local file is the source of truth.

**Server endpoints** (all require an ingest credential):

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/logs` | POST | Accept a batch. `202` only after the durable write, `503` when the endpoint is not configured or the queue is unavailable (the client keeps its spool). |
| `/api/logs/query` | POST | Read-only, tenant-scoped metadata query (installation, session, time range, level, source, event). Bounded and paginated; never returns message text. |
| `/api/logs/incidents` | POST | Read-only, tenant-scoped query of the derived incidents (severity, source, event, time range). Bounded. |
| `/api/logs/health` | GET | Queue depth, oldest pending age, failure count, last error. |

**Incidents** (server side, versioned):

A log record is a moment, an incident is a recurring problem. The server derives
the incidents from the records it accepts:

- The schema is versioned (`schemaVersion: 1`). The collection is `log_incidents_v1`,
  so a schema change means a new collection and a reader always knows the shape.
- The `fingerprint` is stable: the same failure produces the same fingerprint even
  when the message carries a changing timestamp, id, path or number.
- The `tenant_id` is **server derived** from the ingest credential, never from the
  request body, and it is the filter of every query.
- The durable source of truth is plain NDJSON
  (`~/.pi-harness-runtime/logs/incidents/<tenant>/incidents-<day>.ndjson`); Qdrant
  holds the searchable view (`IncidentQdrantWriter`).

**Ingest credentials** (server side):

- The endpoint **fails closed**: without a credential every write is refused with `503`.
- `LOG_INGEST_TOKEN` (or `keys/log-ingest-token.txt`) is a shared token for a
  single-tenant deployment; `LOG_INGEST_TENANT` names its tenant.
- `keys/log-ingest-credentials.json` holds scoped credentials, one per installation:
  `{ "id", "tenantId", "label", "scopes", "tokenHash", "createdAt", "revokedAt" }`.
  Tokens are stored as SHA-256 hashes; the tenant is derived from the credential and
  never from the request body.
- Rotate by adding an entry and revoking the old one (`revokedAt`).
