/**
 * The dispatch guard of a review.
 *
 * A review runs in the background: it reads, searches, reads again and
 * reports, and nothing observes it while it works. A review that starts
 * without a bound is therefore a run that only ends when the machine is
 * restarted - the reference run of this repository lasted 4h44m with no
 * timeout at all.
 *
 * The guard is the place where that is decided. It sits between the caller
 * that wants a review and the launch that starts one, and it answers one
 * question: does this launch carry a positive, finite deadline?
 *
 * The rules mirror the runtime of the launcher:
 *
 * - A direct launch carries its timeout at the top level of the launch, and
 *   the value has to be a positive integer.
 * - A resume carries its timeout as well, and it may inherit the absolute
 *   deadline of the run it resumes. An inherited deadline that already
 *   passed cannot be resumed: the runner refuses it.
 * - A composite child is different. The data-only children of a composite
 *   cannot carry a timeout of their own, so their bound comes from the
 *   profile of the child, and the bound of the composite does not bound the
 *   children. A child whose channel cannot carry a deadline and whose
 *   profile declares none is a configuration gap, and the gap is reported
 *   before the dispatch instead of starting an unbounded run.
 *
 * The module is dependency-free apart from the shared deadline policy of the
 * same package, so the dispatch boundary and the tests of the policy use the
 * same numbers.
 */
import type { ReviewProfile } from "./review-deadline.js";
/**
 * The kind of launch that is guarded.
 *
 * - `direct` starts a review from nothing.
 * - `resume` continues a review that already exists.
 * - `composite-child` starts one child of a composite run.
 */
export type ReviewLaunchKind = "direct" | "resume" | "composite-child";
/**
 * Why a launch was refused.
 *
 * - `invalid-timeout` - the requested timeout is not a positive integer.
 * - `configuration-gap` - the launch cannot carry a deadline and no
 *   declared deadline stands in for it.
 * - `expired-deadline` - the inherited deadline of a resume has passed.
 */
export type ReviewLaunchFailure = "invalid-timeout" | "configuration-gap" | "expired-deadline";
/**
 * Where the bound of a launch comes from.
 *
 * - `requested` - the caller asked for it.
 * - `profile` - the effective profile of the reviewer declares it.
 * - `config` - the configuration of the run declares it.
 * - `default` - the policy default stands in for it.
 * - `inherited` - the run that is resumed declared the absolute deadline.
 */
export type ReviewLaunchSource = "requested" | "profile" | "config" | "default" | "inherited";
/**
 * The launch that is about to happen.
 */
export interface ReviewLaunchRequest {
    /** The kind of launch. */
    kind: ReviewLaunchKind;
    /**
     * The timeout the caller asked for, in milliseconds.
     *
     * A value that is not a positive integer is refused: a timeout of zero
     * or a timeout of half a second is not a bound, and a timeout that is
     * not a number at all is a defect of the caller.
     */
    requestedTimeoutMs?: number;
    /**
     * The timeout the effective profile of the reviewer declares, in
     * milliseconds.
     *
     * This is the bound of a composite child whose channel cannot carry a
     * timeout of its own.
     */
    profileTimeoutMs?: number;
    /** The profiles of the launch, when the caller has them. */
    profiles?: ReviewProfile[];
    /** The name of the reviewer, when the caller has profiles. */
    agentName?: string;
    /**
     * The timeout the configuration of the run declares, in milliseconds.
     *
     * The runtime uses it for a child of a composite that declares no
     * timeout of its own.
     */
    configTimeoutMs?: number;
    /**
     * The absolute deadline a resume inherits, in milliseconds since the
     * epoch.
     *
     * The runner prefers an inherited deadline over the timeout of the
     * resume, so the guard does the same.
     */
    absoluteDeadlineAt?: number;
    /**
     * Whether the channel of the launch can carry a deadline of its own.
     *
     * A direct launch and a resume can. A child of a composite can only if
     * the child is scripted; the data-only children cannot, so the default
     * is `false`.
     */
    channelCarriesDeadline?: boolean;
    /** The current time, in milliseconds since the epoch. */
    now?: number;
    /** The default bound of a review, in milliseconds. */
    defaultTimeoutMs?: number;
    /**
     * The distance between the checkpoint and the deadline, in
     * milliseconds.
     */
    checkpointBeforeDeadlineMs?: number;
}
/**
 * A launch that carries a positive, finite deadline.
 */
export interface ReviewLaunchSuccess {
    ok: true;
    /** The kind of launch. */
    kind: ReviewLaunchKind;
    /** The effective bound of the run, in milliseconds. */
    timeoutMs: number;
    /** Where the bound comes from. */
    source: ReviewLaunchSource;
    /** The absolute time of the deadline, in milliseconds since the epoch. */
    deadlineAt: number;
    /** The absolute time of the checkpoint, in milliseconds since the epoch. */
    checkpointAt: number;
    /** The distance between the checkpoint and the deadline, in milliseconds. */
    checkpointBeforeDeadlineMs: number;
    /**
     * The options the launch has to carry.
     *
     * The timeout is absent when the channel of the launch cannot carry
     * one; the bound then comes from the profile of the reviewer.
     */
    launchOptions: {
        timeoutMs?: number;
        checkpointBeforeDeadlineMs: number;
    };
}
/**
 * A launch that was refused.
 */
export interface ReviewLaunchFailureResult {
    ok: false;
    /** The kind of launch. */
    kind: ReviewLaunchKind;
    /** Why the launch was refused. */
    failure: ReviewLaunchFailure;
    /** What the caller has to repair. */
    message: string;
}
/**
 * The answer of the guard.
 */
export type ReviewLaunchResolution = ReviewLaunchSuccess | ReviewLaunchFailureResult;
/**
 * Is the value a positive integer number of milliseconds?
 *
 * The runtime accepts a timeout only in this shape, and a bound that is
 * not one is no bound at all.
 */
export declare function isPositiveIntegerMs(value: unknown): value is number;
/**
 * The guard of a launch.
 *
 * The result is either a launch that carries a positive, finite deadline,
 * or the reason why the launch is refused. The caller of the guard has to
 * dispatch only a success.
 */
export declare function resolveReviewLaunch(request: ReviewLaunchRequest): ReviewLaunchResolution;
/**
 * The notice that names the signal of the supervisor.
 *
 * The supervisor can reply long after the deadline of a child has passed.
 * The wait for that reply is outside the bound of the child, so a reviewer
 * has to be told that waiting is not a way to extend the deadline.
 */
export declare const REVIEW_SUPERVISOR_SIGNAL_NOTICE = "Waiting for a reply of the supervisor does not extend the deadline.";
/**
 * The notice that names the recovery.
 *
 * The wording is the wording of the runtime: a review whose time is up
 * stays open, the findings that were verified are kept, and only the scope
 * that was not read is reviewed again.
 */
export declare const REVIEW_RECOVERY_NOTICE = "When the time is up, the review stays open: the checkpoint and the findings you have verified are kept, and only the scope you have not read is reviewed again.";
/**
 * The instruction that names the effective deadline to a reviewer.
 *
 * The reviewer has to know three things: how long it has, when the
 * checkpoint comes, and what happens when the time is up. The wording of
 * the recovery is the wording of the runtime, so a reviewer that reads the
 * instruction and a reviewer that is stopped by the runner are told the
 * same thing.
 */
export declare function buildReviewDeadlineInstruction(resolution: ReviewLaunchSuccess): string;
/**
 * The options of the requirement of a bounded review.
 */
export interface ReviewDeadlineRequirementOptions {
    /** The bound that the requirement names, in milliseconds. */
    timeoutMs?: number;
    /**
     * The distance between the checkpoint and the deadline, in
     * milliseconds.
     */
    checkpointBeforeDeadlineMs?: number;
}
/**
 * The requirement of a bounded review, in the words of a plan.
 *
 * A plan - the description of a review chunk, the instruction of a phase -
 * does not know the effective deadline of every launch yet, so it names the
 * rule instead of a number: every reviewer launch carries a positive
 * finite deadline, the checkpoint comes before the deadline, the signal of
 * the supervisor does not extend it, and the recovery keeps the findings
 * that were verified.
 *
 * The wording is the wording of the dispatch, so the plan of a chunk and
 * the launch of the review cannot drift apart.
 */
export declare function buildReviewDeadlineRequirement(options?: ReviewDeadlineRequirementOptions): string;
//# sourceMappingURL=review-launch.d.ts.map