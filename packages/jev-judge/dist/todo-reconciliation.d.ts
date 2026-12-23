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
import type { TodoItem } from "./todo-provider.js";
import type { ValidationState } from "./validation-plan.js";
/**
 * The reminder the agent receives before a continuation or a completion.
 *
 * The text is fixed: it is the checkpoint that the agent has to pass, and a
 * varying wording would let a continuation slip past it.
 */
export declare const TODO_RECONCILIATION_REMINDER: string;
/**
 * The shape of a todo item as the reconciliation reads it.
 *
 * The provider numbers its items, and the session may hand the items over
 * without a number at all. The reconciliation therefore reads the identity
 * of an item in a way that accepts both, and it reads the metadata of an
 * item from the one bag the provider and the session both write.
 */
export interface ReconciliationTodo {
    /** The identity of the item, when the list gives one. */
    id?: number | string;
    /** The subject of the item. */
    subject?: string;
    /** The status of the item. */
    status?: string;
    /** The metadata of the item: the contract of the blocker. */
    metadata?: Record<string, unknown> | null;
    /**
     * The items this item waits for.
     *
     * A dependency that is not done holds the item that waits for it.
     */
    blockedBy?: readonly (number | string)[];
    /** The validation state of the item, when the item declares one. */
    validation?: ValidationState;
    /**
     * Why the item waits, when the list already resolved the blocker.
     *
     * The metadata is the contract; the flat fields are the same facts in
     * the shape the provider hands them over in. A list that carries one of
     * them says the same thing as a list that carries the other.
     */
    blockedReason?: string;
    /**
     * The check that makes the item complete.
     *
     * The condition is written by the agent when the item is created, so
     * that the item decides itself and nobody has to guess what "done"
     * means for it.
     */
    completionCondition?: string;
    /**
     * Who can clear the blocker of the item.
     *
     * The owner of a blocker decides what the request waits for, so the
     * name of the owner travels with the reason.
     */
    whoCanClear?: string;
    /**
     * The exact next action that clears the blocker of the item.
     */
    nextAction?: string;
}
/**
 * The open items of a request, with what the agent needs to compare them.
 */
export interface TodoReconciliationItem extends ReconciliationTodo {
    id: number | string;
    subject: string;
    status: string;
}
/**
 * The metadata key that carries the reason an item waits.
 *
 * The provider knows no status for a blocked item, so the reason is
 * metadata of the item. The checkpoint reads this key, and the agent is
 * told to write it: a blocked item without a reason cannot be reported.
 */
export declare const TODO_BLOCKED_REASON_METADATA_KEY = "blockedReason";
/**
 * The metadata key that holds the completion condition of an item.
 *
 * The condition is the check that makes the item complete. It is written by
 * the agent when the item is created, so that the item decides itself and
 * nobody has to guess what "done" means for it.
 */
export declare const TODO_COMPLETION_CONDITION_METADATA_KEY = "completionCondition";
/**
 * The metadata key that holds who can clear the blocker of an item.
 *
 * The owner of a blocker decides what the request waits for, so the name of
 * the owner travels beside the reason.
 */
export declare const TODO_BLOCKER_OWNER_METADATA_KEY = "whoCanClear";
/**
 * The metadata key that holds the exact next action of a blocker.
 */
export declare const TODO_BLOCKER_NEXT_ACTION_METADATA_KEY = "nextAction";
/**
 * The shape of a structured blocker in the metadata.
 *
 * The value of the one blocker key is either a plain string (a Todo that was
 * written before the structured form) or this object.
 */
export interface TodoBlockerMetadata {
    /** Why the item waits. */
    reason?: string;
    /** Who can clear the blocker. */
    whoCanClear?: string;
    /** The exact next action that clears the blocker. */
    nextAction?: string;
}
/**
 * The carrier of the metadata of an item.
 *
 * The provider of the list and the harness of the session both keep the
 * metadata of an item in a plain bag, so the contract of the blocker has
 * exactly one reader.
 */
export interface TodoMetadataSource {
    /** The metadata of the item. */
    metadata?: Record<string, unknown> | null;
}
/**
 * The reason an item waits, when the item declares one.
 *
 * The metadata of the provider is untyped, so the value is read defensively:
 * a reason that is not a string is no reason at all.
 */
export declare function blockedReasonOf(item: TodoMetadataSource): string | undefined;
/**
 * The completion condition of an item, when it declares one.
 */
export declare function completionConditionOf(item: TodoMetadataSource): string | undefined;
/**
 * The blocker of an item, in the shape the reconciliation reads it.
 *
 * The blocker is the reason the item waits, the party that can clear it and
 * the exact next action that clears it. The provider of the list has no
 * blocked status, so an item that waits is pending and carries the blocker
 * in its metadata; the label of the blocker is derived from it.
 */
export interface TodoBlocker {
    /** Why the item waits. */
    reason: string;
    /** Who can clear the blocker. */
    whoCanClear?: string;
    /** The exact next action that clears the blocker. */
    nextAction?: string;
}
/**
 * The blocker of an item, when the item declares one.
 *
 * The reason lives under the one key the provider already knows, so a Todo
 * that was written before this rule keeps its blocker and the structured
 * parts of the blocker are read from the keys beside it.
 */
export declare function blockerOf(item: TodoMetadataSource): TodoBlocker | undefined;
/**
 * The open items of a task list (pending and in_progress).
 *
 * A completed item is not open, and a deleted one is not work either. The
 * validation state is not derived here: it comes from the ledger of the
 * runs, so the caller attaches it.
 */
export declare function todoReconciliationItems(tasks: TodoItem[]): TodoReconciliationItem[];
/**
 * The text that rides along with a continuation: the reminder and the open
 * items, one per line, with their validation state.
 *
 * The block is empty when there is no open item: a request without open work
 * has nothing to reconcile.
 */
/**
 * The shape of an item that the messages about the list read.
 *
 * The messages read the plain items of the provider and the classified
 * items of the classifier: both name the work of the request the same way.
 */
export interface ReconciliationBlockItem {
    /** The identity of the item, when the list gives one. */
    id?: number | string;
    /** The stable identity of the item. */
    key?: string;
    /** The subject of the item. */
    subject: string;
    /** The status of the item. */
    status: string;
    /** The validation state of the item, when the list carries one. */
    validation?: ValidationState;
}
export declare function buildTodoReconciliationBlock(open: readonly ReconciliationBlockItem[]): string;
/**
 * The evidence of an item, in the words that decide whether it may close.
 *
 * The evidence is what the agent compares the work with: the state of the
 * validation and the fact that the item waits for something. Two items
 * with the same subject but a different evidence are not the same state.
 */
export declare function reconciliationEvidenceOf(item: TodoReconciliationItem): string;
/**
 * The counts of the open work, from a fresh snapshot.
 *
 * The counts come from the list that was just read, never from the prose
 * of a message and never from a truncated list: a count that is guessed is
 * a count that lies about what is still open.
 */
export interface ReconciliationCounts {
    /** Every item that is still open. */
    open: number;
    /** The open items that wait for something outside the work. */
    blocked: number;
    /** The open items that have no blocker and may be closed. */
    closable: number;
}
/**
 * The shape of an item that the counts read.
 *
 * The counts are read from the classified items and from the open items of
 * the plain list: both say the same thing about a blocked item.
 */
export interface ReconciliationCountItem {
    /** The reason the item waits, in the plain shape of the provider. */
    blockedReason?: string;
    /** What the item needs, in the classified shape. */
    classification?: ReconciliationClass;
}
/**
 * The counts of the open items.
 *
 * An item that waits for a blocker is not closable: closing it would
 * claim a proof that never happened.
 */
export declare function reconciliationCounts(open: readonly ReconciliationCountItem[]): ReconciliationCounts;
/**
 * What an item of the list needs.
 *
 * - "ready": the work of the item is done and proven. The agent records
 *   the evidence and marks the item complete.
 * - "actionable": an authorized next step is available. The request
 *   continues with that item.
 * - "blocked": the item needs approval, deployment or external evidence.
 *   It stays open and shows what it waits for.
 * - "uncertain": the evidence about the item is missing or unreadable. The
 *   item stays open and names the exact check that is still needed.
 */
export type ReconciliationClass = "ready" | "actionable" | "blocked" | "uncertain";
/**
 * The state of the validation of an item, as the ledger reports it.
 *
 * The projection keeps what decides: the status of the tier that counts,
 * whether the final tier is still pending and whether the tier failed.
 */
export interface ReconciliationValidation {
    /** Does the item declare a validation plan? */
    hasPlan?: boolean;
    /** Is the final tier still pending? */
    finalTierPending?: boolean;
    /** Did the tier that counts fail? */
    finalTierFailed?: boolean;
    /** Is the plan itself defective? */
    planIncomplete?: boolean;
    /** Why the plan is defective. */
    planIncompleteReasons?: readonly string[];
    /** The status of the tier that counts. */
    tierStatus?: string;
}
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
export declare function validationFactsOf(item: ReconciliationTodo): ReconciliationValidation | undefined;
/**
 * The identity of an item, for the comparison of two lists.
 *
 * The identity is stable: an item that has a number keeps it, and an item
 * without one keeps its subject. A fingerprint that changed with the shape
 * of the list would ask again for the very same work.
 */
export declare function reconciliationKeyOf(item: ReconciliationTodo): string;
/**
 * What one item of the request needs.
 *
 * The item is generic over the shape of the list it came from: the
 * provider of the list and the session of the harness hand over different
 * shapes, and the classifier must not care which one it reads. The item
 * keeps its source, so the caller keeps the identity of the original.
 */
export interface ReconciliationItem<T extends ReconciliationTodo = ReconciliationTodo> {
    /** The stable identity of the item. */
    key: string;
    /** The identity of the item, when the list gives one. */
    id?: number | string;
    /** The subject of the item. */
    subject: string;
    /** The status of the item. */
    status: string;
    /** What the item needs. */
    classification: ReconciliationClass;
    /** Why the item needs the attention it needs. */
    reason: string;
    /** The check that decides the item, when it is recorded. */
    completionCondition?: string;
    /** The blocker of the item, when it waits for something outside. */
    blocker?: TodoBlocker;
    /** The exact next action of the item. */
    nextAction?: string;
    /** The items the item waits for that are not done yet. */
    pendingDependencies?: readonly (number | string)[];
    /** The state of the validation of the item, when the list carries one. */
    validation?: ValidationState;
    /** The facts of the validation that decided the item. */
    facts?: ReconciliationValidation;
    /**
     * The priority of the item: a lower number is a higher priority.
     *
     * The number comes from the metadata of the item, and an item without
     * a usable number keeps the default.
     */
    priority?: number;
    /** The item itself, so the caller keeps the identity of the original. */
    source: T;
}
/**
 * The item the report selected, with its priority.
 *
 * The selection is the work that may run now, ordered by the priority
 * rule: the highest priority wins, and at equal priority the work that
 * is in progress continues first.
 */
export interface ReconciliationSelection<T extends ReconciliationTodo = ReconciliationTodo> {
    /** The stable identity of the item. */
    key: string;
    /** The identity of the item, when the list gives one. */
    id?: number | string;
    /** The subject of the item. */
    subject: string;
    /** The priority of the item: a lower number is a higher priority. */
    priority: number;
    /** The item itself. */
    source: T;
}
/**
 * The item of a higher priority that the gates hold back.
 *
 * The item is named with the gate that holds it: an item that waits for
 * an approval, a dependency, or evidence that could not be read. The
 * report says what holds the work that matters most, so the blocker is
 * never invisible.
 */
export interface ReconciliationHeld<T extends ReconciliationTodo = ReconciliationTodo> {
    /** The stable identity of the item. */
    key: string;
    /** The identity of the item, when the list gives one. */
    id?: number | string;
    /** The subject of the item. */
    subject: string;
    /** The priority of the item: a lower number is a higher priority. */
    priority: number;
    /** The gate that holds the item. */
    gate: string;
    /** Why the gate holds the item. */
    reason: string;
    /** The item itself. */
    source: T;
}
/**
 * The counts of the items, one bucket per class.
 */
export interface ReconciliationClassCounts {
    /** Every item that was classified. */
    open: number;
    /** The items whose work is done and proven. */
    ready: number;
    /** The items the request may continue with. */
    actionable: number;
    /** The items that wait for something outside the agent. */
    blocked: number;
    /** The items whose evidence is missing or unreadable. */
    uncertain: number;
    /**
     * The work that can run now.
     *
     * The count is what makes a large pending total actionable: the agent
     * sees how much work it may do now, and how much of the rest waits for
     * an owner or for the outside.
     */
    runnable: number;
    /**
     * The items that wait for an owner or for something outside.
     *
     * The count names the blockers that a human or an outside system has
     * to clear, so they stay visible instead of disappearing into the
     * total.
     */
    externalBlockers: number;
}
/**
 * The reconciliation of the open items of a request.
 */
export interface ReconciliationReport<T extends ReconciliationTodo = ReconciliationTodo> {
    /** Every classified item. */
    items: ReconciliationItem<T>[];
    /** The items whose work is done and proven. */
    ready: ReconciliationItem<T>[];
    /** The items the request may continue with. */
    actionable: ReconciliationItem<T>[];
    /** The items that wait for something outside the agent. */
    blocked: ReconciliationItem<T>[];
    /** The items whose evidence is missing or unreadable. */
    uncertain: ReconciliationItem<T>[];
    /** The blocker that leads the report. */
    leading?: ReconciliationItem<T>;
    /**
     * The item the report selected, with its priority.
     *
     * The Priority habit names the work that comes next: the selected item
     * and the priority that selected it.
     */
    selected?: ReconciliationSelection<T>;
    /**
     * The item of a higher priority that the gates hold back.
     *
     * The item stays visible: a release blocker that waits for an approval
     * is named with the gate that holds it, so the report never looks like
     * a report of ordinary work.
     */
    held?: ReconciliationHeld<T>;
    /** The state of the items, seen as one thing. */
    fingerprint: string;
    /** The counts of the items, one bucket per class. */
    counts: ReconciliationClassCounts;
}
/**
 * The state the reconciliation reads the list in.
 */
export interface ReconciliationContext<T extends ReconciliationTodo = ReconciliationTodo> {
    /**
     * The items of the list that are already done.
     *
     * A dependency that is done does not hold the item that waits for it.
     */
    completedItems?: readonly T[];
    /**
     * The state of the validation of an item.
     *
     * `undefined` means that the ledger does not know the item: the state
     * of its validation is unknown, and an unknown state is never a passed
     * validation.
     */
    validationState?: (item: T) => ReconciliationValidation | undefined;
    /** Is the ledger of the validation readable at all? */
    validationAvailable?: boolean;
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
export declare function classifyReconciliationItem<T extends ReconciliationTodo>(item: T, context?: ReconciliationContext<T>): ReconciliationItem<T>;
/**
 * The reconciliation of the open items of a request.
 *
 * The report is the state of the items seen as one thing: what every item
 * needs, what leads the report and the fingerprint of the state.
 */
export declare function reconcileTodos<T extends ReconciliationTodo>(items: readonly T[], context?: ReconciliationContext<T>): ReconciliationReport<T>;
/**
 * The items that the request may continue now.
 *
 * The eligible set is built once, so the report and the lifecycle of the
 * request read the same set and name the same work. The work whose
 * validation cannot be read is eligible: the work continues, it only waits
 * for its own check. The work that waits for a person or for the outside
 * is not eligible. The work that is ready for closure follows the work
 * that still has to be done, and the rule of the priority orders both
 * groups.
 */
export declare function eligibleReconciliationItems<T extends ReconciliationTodo>(report: ReconciliationReport<T>): T[];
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
export declare function reconciliationFingerprint(items: readonly ReconciliationItem[]): string;
/**
 * The label of the leading blocker of a report.
 *
 * A blocker that names the owner waits for the approval of the owner. Any
 * other blocker waits for evidence that comes from outside.
 */
export declare function reconciliationLabel<T extends ReconciliationTodo>(report: ReconciliationReport<T>): string;
/**
 * The row of the status of the task list.
 *
 * The row names the counts and the blocker that leads them, so that the
 * reason of the stop of Pi is visible without reading the list.
 */
export declare function reconciliationStatusText<T extends ReconciliationTodo>(report: ReconciliationReport<T>): string;
/**
 * The marker of the instruction of the reconciliation.
 *
 * The lifecycle recognizes the instruction it already sent, so the agent
 * is not told twice about the same state of the list.
 */
export declare const RECONCILIATION_INSTRUCTION_MARKER = "[harness:request-reconciliation]";
/**
 * The instruction of the reconciliation.
 *
 * The instruction names the items and the reason each one needs the
 * attention it needs. It asks the agent to verify the evidence before it
 * closes an item, and it leaves an item that waits for someone else open.
 */
export declare function buildReconciliationInstruction<T extends ReconciliationTodo>(report: ReconciliationReport<T>): string;
/**
 * The wording of a partial completion.
 *
 * A request whose implementation is done but whose live proof is blocked
 * is not complete and not broken: it is partially complete, and the
 * blocked checks are named with the reason they wait. The wording is
 * fixed, so two runs of the harness report the same state the same way.
 */
export declare const TODO_PARTIAL_COMPLETION_REMINDER: string;
/**
 * The shape of an item that the request of the reconciliation reads.
 *
 * The blocker of an item is read from the plain field of the provider and
 * from the classified blocker: both name the reason the item waits.
 */
export interface ReconciliationRequestItem extends ReconciliationBlockItem {
    /** The reason the item waits, in the plain shape of the provider. */
    blockedReason?: string;
    /** The blocker of the item, in the classified shape. */
    blocker?: TodoBlocker;
}
/**
 * The request that asks the agent to reconcile the list before the wait.
 *
 * It names the open items with their evidence, the accurate counts of a
 * fresh snapshot, and the reason every blocked item waits. The agent
 * closes what it verified with the real todo tool; the harness never
 * closes an item by itself.
 */
export declare function buildReconciliationRequest(open: readonly ReconciliationRequestItem[], counts: ReconciliationCounts): string;
//# sourceMappingURL=todo-reconciliation.d.ts.map