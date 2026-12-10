/**
 * The reconciliation of the todos before a continuation or a completion.
 *
 * A request owns a list of todos. The agent finishes the work of an item and
 * the item keeps the status `in_progress`, because closing a todo needs the
 * todo tool of the agent. The controller then steers the same item again and
 * the work loops forever.
 *
 * The reconciliation checkpoint breaks that loop: the agent is asked to
 * compare every open item with the work and the validation that already
 * happened, and to close the verified items with the real todo tool. The
 * reminder never closes anything by itself - only the agent may, and only
 * after it compared the item with the work.
 */
/**
 * The reminder the agent receives before a continuation or a completion.
 *
 * The text is fixed: it is the checkpoint that the agent has to pass, and a
 * varying wording would let a continuation slip past it.
 */
export const TODO_RECONCILIATION_REMINDER = "Before continuing or reporting completion, reconcile this request's open todos with the work already performed. Update completed items using the todo tool. Preserve unfinished checks and blockers. Do not repeat completed work or start unrelated backlog items.";
/**
 * The metadata key that carries the reason an item waits.
 *
 * The provider knows no status for a blocked item, so the reason is
 * metadata of the item. The checkpoint reads this key, and the agent is
 * told to write it: a blocked item without a reason cannot be reported.
 */
export const TODO_BLOCKED_REASON_METADATA_KEY = "blockedReason";
/**
 * The metadata key that holds the completion condition of an item.
 *
 * The condition is the check that makes the item complete. It is written by
 * the agent when the item is created, so that the item decides itself and
 * nobody has to guess what "done" means for it.
 */
export const TODO_COMPLETION_CONDITION_METADATA_KEY = "completionCondition";
/**
 * The metadata key that holds who can clear the blocker of an item.
 *
 * The owner of a blocker decides what the request waits for, so the name of
 * the owner travels beside the reason.
 */
export const TODO_BLOCKER_OWNER_METADATA_KEY = "whoCanClear";
/**
 * The metadata key that holds the exact next action of a blocker.
 */
export const TODO_BLOCKER_NEXT_ACTION_METADATA_KEY = "nextAction";
/** The statuses of an item that is still open. */
const OPEN_STATUSES = new Set(["pending", "in_progress"]);
/**
 * The reason an item waits, when the item declares one.
 *
 * The metadata of the provider is untyped, so the value is read defensively:
 * a reason that is not a string is no reason at all.
 */
export function blockedReasonOf(item) {
    const raw = item.metadata?.[TODO_BLOCKED_REASON_METADATA_KEY];
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    if (raw && typeof raw === "object") {
        const reason = raw.reason;
        if (typeof reason !== "string")
            return undefined;
        const trimmed = reason.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    return undefined;
}
/**
 * The completion condition of an item, when it declares one.
 */
export function completionConditionOf(item) {
    const raw = item.metadata?.[TODO_COMPLETION_CONDITION_METADATA_KEY];
    if (typeof raw !== "string")
        return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
/**
 * A text of the metadata, when the metadata holds one.
 */
function metadataText(metadata, key) {
    const raw = metadata?.[key];
    if (typeof raw !== "string")
        return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
/**
 * The blocker of an item, when the item declares one.
 *
 * The reason lives under the one key the provider already knows, so a Todo
 * that was written before this rule keeps its blocker and the structured
 * parts of the blocker are read from the keys beside it.
 */
export function blockerOf(item) {
    const reason = blockedReasonOf(item);
    if (!reason)
        return undefined;
    const raw = item.metadata?.[TODO_BLOCKED_REASON_METADATA_KEY];
    const structured = raw && typeof raw === "object" ? raw : undefined;
    const metadata = item.metadata;
    const whoCanClear = metadataText(metadata, TODO_BLOCKER_OWNER_METADATA_KEY) ??
        (typeof structured?.whoCanClear === "string"
            ? structured.whoCanClear.trim() || undefined
            : undefined);
    const nextAction = metadataText(metadata, TODO_BLOCKER_NEXT_ACTION_METADATA_KEY) ??
        (typeof structured?.nextAction === "string"
            ? structured.nextAction.trim() || undefined
            : undefined);
    const blocker = { reason };
    if (whoCanClear)
        blocker.whoCanClear = whoCanClear;
    if (nextAction)
        blocker.nextAction = nextAction;
    return blocker;
}
/**
 * A credential in free text: the name of the secret and its value.
 */
const CREDENTIAL_PATTERN = /\b(api[_-]?key|apikey|secret|token|password|passwd|credential|authorization|bearer)\b(\s*[:=]\s*)(\S+)/gi;
/** An absolute path: it names a place on the machine, not the work. */
const ABSOLUTE_PATH_PATTERN = /(^|\s)(\/[^\s]*)/g;
/**
 * Remove what must not leave the machine: a credential and an absolute path.
 *
 * The subject of a todo is written by the agent, so it can hold anything.
 * The block only needs the name of the work.
 */
function sanitizeText(value) {
    const flattened = value.replace(/\s+/g, " ").trim();
    return flattened
        .replace(CREDENTIAL_PATTERN, "$1$2<redacted>")
        .replace(ABSOLUTE_PATH_PATTERN, "$1<path>");
}
/**
 * The open items of a task list (pending and in_progress).
 *
 * A completed item is not open, and a deleted one is not work either. The
 * validation state is not derived here: it comes from the ledger of the
 * runs, so the caller attaches it.
 */
export function todoReconciliationItems(tasks) {
    return tasks
        .filter((task) => OPEN_STATUSES.has(task.status))
        .map((task) => {
        const blocker = blockerOf(task);
        const completionCondition = completionConditionOf(task);
        const blockedBy = task.blockedBy && task.blockedBy.length > 0 ? task.blockedBy : undefined;
        const entry = {
            id: task.id,
            subject: task.subject,
            status: task.status,
        };
        if (blocker)
            entry.blockedReason = blocker.reason;
        if (blocker?.whoCanClear)
            entry.whoCanClear = blocker.whoCanClear;
        if (blocker?.nextAction)
            entry.nextAction = blocker.nextAction;
        if (completionCondition)
            entry.completionCondition = completionCondition;
        if (blockedBy)
            entry.blockedBy = blockedBy;
        return entry;
    });
}
/**
 * The validation state of an item, in words.
 *
 * An item without validation evidence names the missing validation instead
 * of hiding it: the agent has to see that the check never ran.
 */
function describeValidation(validation) {
    if (!validation || !validation.hasPlan) {
        return "validation: no evidence (the validation of this item never ran)";
    }
    const parts = [`fast=${validation.fast.status}`, `full=${validation.full.status}`];
    if (validation.finalTierRequired && validation.finalTierPending) {
        parts.push("final tier pending");
    }
    if (validation.planIncomplete) {
        const reasons = validation.planIncompleteReasons && validation.planIncompleteReasons.length > 0
            ? validation.planIncompleteReasons.join("; ")
            : "the plan requires a final tier but declares none";
        parts.push(`plan incomplete: ${reasons}`);
    }
    return `validation: ${parts.join(", ")}`;
}
export function buildTodoReconciliationBlock(open) {
    if (open.length === 0)
        return "";
    const lines = [TODO_RECONCILIATION_REMINDER, "", "Open todos of this request:"];
    for (const item of open) {
        lines.push(`- #${item.id ?? item.key} (${item.status}) ${sanitizeText(item.subject)} - ${describeValidation(item.validation)}`);
    }
    return lines.join("\n");
}
/**
 * The evidence of an item, in the words that decide whether it may close.
 *
 * The evidence is what the agent compares the work with: the state of the
 * validation and the fact that the item waits for something. Two items
 * with the same subject but a different evidence are not the same state.
 */
export function reconciliationEvidenceOf(item) {
    const validation = item.validation;
    const state = validation
        ? `${validation.fast.status}/${validation.full.status}/${validation.finalTierPending ? "final-pending" : "final-settled"}/${validation.planIncomplete ? "plan-incomplete" : "plan-complete"}`
        : "no-validation";
    const blocked = item.blockedReason ? "blocked" : "not-blocked";
    return `${state}/${blocked}`;
}
/**
 * The fingerprint of the open work and its evidence.
 *
 * The checkpoint asks the agent to reconcile the list. It must ask again
 * when the work or the evidence changed materially, and it must not ask
 * again for the very same state: a repeated request is a repeated
 * completion message that nobody reads.
 *
 * The fingerprint of the state lives with the classifier below, because
 * the state of a request is the state of its classified items. There is
 * exactly one fingerprint, and every surface of the harness reads it.
 */
/** The order of two texts, so a fingerprint does not depend on the order. */
function compareText(left, right) {
    if (left < right)
        return -1;
    if (left > right)
        return 1;
    return 0;
}
/**
 * The counts of the open items.
 *
 * An item that waits for a blocker is not closable: closing it would
 * claim a proof that never happened.
 */
export function reconciliationCounts(open) {
    const blocked = open.filter((item) => item.classification === "blocked" || item.blockedReason !== undefined).length;
    return { open: open.length, blocked, closable: open.length - blocked };
}
/** The statuses of a tier that did not pass. */
const FAILED_TIER_STATUSES = new Set(["failed", "timeout", "error"]);
/**
 * The state of the validation of an item, from the state of the plan.
 *
 * The package holds the state of the plan, the harness holds the
 * projection of the ledger. Both name the same facts, so the classifier
 * reads one shape and never has to know who produced it.
 *
 * The tier that counts decides: a failed fast tier behind a passed full
 * tier does not hold an item that the full tier proves.
 */
export function validationFactsOf(item) {
    const validation = item.validation;
    if (!validation)
        return undefined;
    const tierStatus = validation.finalTierRequired
        ? validation.full.status
        : validation.full.status !== "not-run"
            ? validation.full.status
            : validation.fast.status;
    return {
        hasPlan: Boolean(validation.hasPlan),
        finalTierPending: Boolean(validation.finalTierPending),
        finalTierFailed: FAILED_TIER_STATUSES.has(tierStatus),
        planIncomplete: Boolean(validation.planIncomplete),
        planIncompleteReasons: validation.planIncompleteReasons,
        tierStatus,
    };
}
/**
 * The identity of an item, for the comparison of two lists.
 *
 * The identity is stable: an item that has a number keeps it, and an item
 * without one keeps its subject. A fingerprint that changed with the shape
 * of the list would ask again for the very same work.
 */
export function reconciliationKeyOf(item) {
    if (item.id === undefined || item.id === null) {
        return `subject:${(item.subject ?? "").trim()}`;
    }
    return `id:${item.id}`;
}
/**
 * The blocker of an item, in the shape the classifier reads it.
 *
 * The metadata is the contract of the blocker; the flat fields are the
 * same facts in the shape the provider hands them over in. A list that
 * carries one of them says the same thing as a list that carries the
 * other.
 */
function blockerOfItem(item) {
    const fromMetadata = blockerOf(item);
    if (fromMetadata)
        return fromMetadata;
    const reason = item.blockedReason?.trim();
    if (!reason)
        return undefined;
    const blocker = { reason };
    if (item.whoCanClear)
        blocker.whoCanClear = item.whoCanClear;
    if (item.nextAction)
        blocker.nextAction = item.nextAction;
    return blocker;
}
/**
 * The completion condition of an item, in the shape the classifier reads
 * it.
 */
function completionConditionOfItem(item) {
    const fromMetadata = completionConditionOf(item);
    if (fromMetadata)
        return fromMetadata;
    const flat = item.completionCondition?.trim();
    return flat ? flat : undefined;
}
/**
 * The dependencies of an item that are not done yet.
 */
function pendingDependenciesOf(item, context) {
    const done = new Set((context.completedItems ?? []).map(reconciliationKeyOf));
    return (item.blockedBy ?? []).filter((id) => !done.has(`id:${id}`));
}
/**
 * The facts of the validation of an item.
 *
 * A ledger that throws is a ledger that could not be read: the facts are
 * unknown then, and an unknown state is never a passed validation.
 */
function factsFor(item, context) {
    if (!context.validationState)
        return validationFactsOf(item);
    try {
        return context.validationState(item);
    }
    catch {
        return undefined;
    }
}
/**
 * What the validation of an item decides.
 *
 * - "unknown": the ledger could not be read, or it does not know the item.
 * - "failed": the tier that counts failed.
 * - "pending": the tier that counts has not passed yet.
 * - "passed": the tier that counts passed.
 * - "none": the item declares no validation, so it has no tier to wait for.
 */
function verdictOf(facts, validationAvailable) {
    if (!validationAvailable)
        return "unknown";
    if (!facts)
        return "unknown";
    if (facts.planIncomplete)
        return "unknown";
    if (facts.finalTierFailed)
        return "failed";
    if (facts.finalTierPending)
        return "pending";
    if (!facts.hasPlan)
        return "none";
    const status = (facts.tierStatus ?? "").trim().toLowerCase();
    if (status === "passed")
        return "passed";
    if (FAILED_TIER_STATUSES.has(status))
        return "failed";
    return "pending";
}
/**
 * Classify one item of the list.
 *
 * The rules, in the order they decide:
 *
 * 1. A declared blocker makes the item blocked, even when its validation
 *    is also pending: the item waits for a person, not for a test.
 * 2. A dependency that is not done blocks the item that waits for it.
 * 3. A validation state that cannot be read is uncertain: the evidence is
 *    missing, and a missing evidence never closes an item.
 * 4. A failed tier is uncertain: the check ran and it did not pass.
 * 5. A pending tier is actionable: the next step is to run the tier.
 * 6. A passed tier is ready: the work is done and proven. Only a passed
 *    tier makes an item ready; a plan without a passed tier never does.
 * 7. An item without a declared plan is actionable: the work of the item
 *    is the next step.
 */
export function classifyReconciliationItem(item, context = {}) {
    const key = reconciliationKeyOf(item);
    const subject = (item.subject ?? "").trim();
    const status = (item.status ?? "").trim();
    const condition = completionConditionOfItem(item);
    const blocker = blockerOfItem(item);
    const dependencies = pendingDependenciesOf(item, context);
    const facts = factsFor(item, context);
    const verdict = verdictOf(facts, context.validationAvailable !== false);
    const classified = {
        key,
        subject,
        status,
        classification: "actionable",
        reason: "the item continues as work of the request",
        source: item,
    };
    if (item.id !== undefined && item.id !== null)
        classified.id = item.id;
    if (condition)
        classified.completionCondition = condition;
    if (facts)
        classified.facts = facts;
    if (item.validation)
        classified.validation = item.validation;
    if (blocker) {
        classified.classification = "blocked";
        classified.reason = `it waits for ${blocker.reason}`;
        classified.blocker = blocker;
        if (blocker.nextAction)
            classified.nextAction = blocker.nextAction;
        return classified;
    }
    if (dependencies.length > 0) {
        classified.classification = "blocked";
        classified.reason = `it waits for the item(s) ${dependencies.join(", ")}`;
        classified.nextAction =
            "the item can start when the item(s) it depends on are done";
        classified.pendingDependencies = dependencies;
        return classified;
    }
    if (verdict === "unknown") {
        classified.classification = "uncertain";
        classified.reason = reasonWithAcceptance("the state of its required validation could not be read, so the check that decides it cannot be named", condition);
        return classified;
    }
    if (verdict === "failed") {
        classified.classification = "uncertain";
        classified.reason = reasonWithAcceptance("the required validation of the item failed, so the check that decides it must pass first", condition);
        return classified;
    }
    if (verdict === "passed") {
        classified.classification = "ready";
        classified.reason = reasonWithAcceptance("the work of the item is proven by its validation", condition);
        classified.nextAction = "record the evidence and mark the item complete";
        return classified;
    }
    if (verdict === "pending") {
        classified.classification = "actionable";
        classified.reason = reasonWithAcceptance("the work of the item continues: its required validation has not passed yet", condition);
        return classified;
    }
    classified.reason = reasonWithAcceptance("the item continues as work of the request", condition);
    return classified;
}
/**
 * The reason of an item, with the acceptance of the item when it declares
 * one.
 *
 * The acceptance is the check that makes the item complete. The agent has
 * to know it while it works on the item, and not only when the item is
 * already done.
 */
function reasonWithAcceptance(reason, condition) {
    return condition ? `${reason}; its acceptance is: ${condition}` : reason;
}
/**
 * The reconciliation of the open items of a request.
 *
 * The report is the state of the items seen as one thing: what every item
 * needs, what leads the report and the fingerprint of the state.
 */
export function reconcileTodos(items, context = {}) {
    const classified = items.map((item) => classifyReconciliationItem(item, context));
    const ready = classified.filter((entry) => entry.classification === "ready");
    const actionable = classified.filter((entry) => entry.classification === "actionable");
    const blocked = classified.filter((entry) => entry.classification === "blocked");
    const uncertain = classified.filter((entry) => entry.classification === "uncertain");
    // The blocker that leads the report is the first one of the items of
    // the request, in the order of the list: the list is the order of the
    // work, and the report names the blocker the human clears first.
    const leading = blocked[0] ?? uncertain[0];
    return {
        items: classified,
        ready,
        actionable,
        blocked,
        uncertain,
        leading,
        fingerprint: reconciliationFingerprint(classified),
        counts: {
            open: classified.length,
            ready: ready.length,
            actionable: actionable.length,
            blocked: blocked.length,
            uncertain: uncertain.length,
        },
    };
}
/**
 * The fingerprint of the state of the items.
 *
 * The fingerprint is what decides whether the state changed: the identity
 * of the item, its status, its class, its dependencies, the condition that
 * completes it, the facts of its blocker and the facts of its validation.
 * The wording of an item is NOT part of it: the agent rewrites a subject
 * while it reconciles the list, and a rewritten sentence is not a new
 * state.
 */
export function reconciliationFingerprint(items) {
    return items
        .map((entry) => {
        const dependencies = (entry.pendingDependencies ?? [])
            .map((dependency) => String(dependency))
            .sort(compareText)
            .join(",");
        const blocker = entry.blocker
            ? `${entry.blocker.reason}|${entry.blocker.whoCanClear ?? ""}|${entry.blocker.nextAction ?? ""}`
            : "";
        const facts = entry.facts
            ? [
                entry.facts.tierStatus ?? "",
                entry.facts.hasPlan ? "planned" : "unplanned",
                entry.facts.finalTierPending ? "pending" : "settled",
                entry.facts.finalTierFailed ? "failed" : "passed",
                entry.facts.planIncomplete ? "incomplete" : "complete",
            ].join("|")
            : "";
        return [
            entry.key,
            entry.status,
            entry.classification,
            dependencies,
            entry.completionCondition ?? "",
            blocker,
            facts,
        ].join(":");
    })
        .sort(compareText)
        .join("|");
}
/**
 * The label of the leading blocker of a report.
 *
 * A blocker that names the owner waits for the approval of the owner. Any
 * other blocker waits for evidence that comes from outside.
 */
export function reconciliationLabel(report) {
    const who = report.leading?.blocker?.whoCanClear?.toLowerCase() ?? "";
    if (who.includes("owner"))
        return "Waiting for owner approval";
    return "Waiting for external evidence";
}
/**
 * The row of the status of the task list.
 *
 * The row names the counts and the blocker that leads them, so that the
 * reason of the stop of Pi is visible without reading the list.
 */
export function reconciliationStatusText(report) {
    const blocked = report.blocked.length;
    const actionable = report.actionable.length + report.ready.length;
    return `[TASK] ${reconciliationLabel(report)} · ${blocked} blocked · ${actionable} actionable`;
}
/**
 * The marker of the instruction of the reconciliation.
 *
 * The lifecycle recognizes the instruction it already sent, so the agent
 * is not told twice about the same state of the list.
 */
export const RECONCILIATION_INSTRUCTION_MARKER = "[harness:request-reconciliation]";
/**
 * The instruction of the reconciliation.
 *
 * The instruction names the items and the reason each one needs the
 * attention it needs. It asks the agent to verify the evidence before it
 * closes an item, and it leaves an item that waits for someone else open.
 */
export function buildReconciliationInstruction(report) {
    const lines = [
        `${RECONCILIATION_INSTRUCTION_MARKER} The task list of this request holds open items that need a decision.`,
    ];
    for (const entry of report.items) {
        const identity = entry.id !== undefined && entry.id !== null
            ? String(entry.id)
            : entry.key;
        const subject = entry.subject.length > 0 ? entry.subject : identity;
        lines.push(`- ${identity} (${entry.classification}): ${subject} - ${entry.reason}`);
        if (entry.nextAction)
            lines.push(`  the next action: ${entry.nextAction}`);
    }
    lines.push("Verify the evidence of every item before you close it, and record that evidence in the item.", "Close an item only when its acceptance is met, and leave an item that waits for someone else open with its blocker.", "Do not start, resume or expand any other work, and do not look for other tasks.");
    return lines.join("\n");
}
/**
 * The wording of a partial completion.
 *
 * A request whose implementation is done but whose live proof is blocked
 * is not complete and not broken: it is partially complete, and the
 * blocked checks are named with the reason they wait. The wording is
 * fixed, so two runs of the harness report the same state the same way.
 */
export const TODO_PARTIAL_COMPLETION_REMINDER = "Partially complete—live verification blocked. Report this request as partially complete: name the work that is finished, name every check that is still blocked with the reason it waits, and give the number of items that remain open. Do not report a blocked check as done, and do not close an item whose validation has not passed.";
/**
 * The request that asks the agent to reconcile the list before the wait.
 *
 * It names the open items with their evidence, the accurate counts of a
 * fresh snapshot, and the reason every blocked item waits. The agent
 * closes what it verified with the real todo tool; the harness never
 * closes an item by itself.
 */
export function buildReconciliationRequest(open, counts) {
    if (open.length === 0)
        return "";
    const lines = [
        TODO_RECONCILIATION_REMINDER,
        "",
        `This request has ${counts.open} open item(s): ${counts.blocked} blocked, ${counts.closable} ready to close.`,
        "",
        "Open todos of this request:",
    ];
    for (const item of open) {
        const reason = item.blockedReason ?? item.blocker?.reason;
        const blocked = reason ? ` - blocked: ${sanitizeText(reason)}` : "";
        lines.push(`- #${item.id ?? item.key} (${item.status}) ${sanitizeText(item.subject)} - ${describeValidation(item.validation)}${blocked}`);
    }
    lines.push("", TODO_PARTIAL_COMPLETION_REMINDER);
    return lines.join("\n");
}
//# sourceMappingURL=todo-reconciliation.js.map