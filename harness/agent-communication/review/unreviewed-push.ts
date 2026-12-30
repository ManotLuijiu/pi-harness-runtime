/**
 * The service of an unreviewed push.
 *
 * The plan of the owner (2026-12-28): when Codex is not available for
 * more than six hours, or the time is unknown, and the change is low
 * risk, the change goes to `develop` without a reviewer. The owner is
 * told on Telegram, and the record of the push lives outside the
 * repository.
 *
 * The service decides and records. It never pushes: the harness has no
 * path that runs `git push`, the push of a change is done by the caller
 * that owns the commit. The caller names the commit it pushes, and the
 * service answers with the decision of the machine.
 *
 * The rules are the rules of the owner, not the guess of a model:
 *
 * 1. A known return within six hours keeps the review in the queue. The
 *    reviewer comes back, and the change waits for it.
 * 2. An unknown return, or a return that is more than six hours away,
 *    opens the unreviewed path. The path is taken only when the change
 *    is low risk.
 * 3. A dangerous change never goes: the owner decides about it.
 * 4. The other conditions of the owner are the conditions of
 *    `decideUnreviewedPush`: the suites pass on exactly that code, the
 *    own reviewer has no open finding, Codex did not ask for changes,
 *    fewer than three unreviewed pushes are open, and the target is
 *    `develop`.
 *
 * A record of an unreviewed push is never an approval. Its kind is
 * `released-unreviewed` from the first second, and the store owns it.
 */

import type { ChangedFile, RiskVerdict } from "./risk.ts";
import {
	decideUnreviewedPush,
	UNREVIEWED_KIND,
	UnreviewedPushStore,
	type UnreviewedDecision,
	type UnreviewedFacts,
	type UnreviewedPush,
} from "./unreviewed.ts";

/**
 * How long a known return of the reviewer keeps the review in the
 * queue.
 */
export const UNREVIEWED_WAIT_MS = 6 * 60 * 60 * 1000;

/**
 * The facts of the world the service cannot know by itself.
 *
 * Every fact is a function: the service reads the world when it
 * decides, so a decision is made of the world of the moment and not of
 * a snapshot that a caller took before.
 */
export interface UnreviewedPushWorld {
	/**
	 * The digest of the code the suites and the type checks ran on, and
	 * whether they passed.
	 *
	 * The validation belongs to a todo: the run of the final tier is
	 * the run of one work item, and another todo has another run.
	 */
	validation(todoId: string): { digest: string; passed: boolean };
	/**
	 * The digest of the code that would be pushed.
	 *
	 * It is the digest of the worktree, and it is a preview: the code
	 * of a commit is the code of its tree, and the tree is not the
	 * worktree.
	 *
	 * The digest is unknown when the code cannot be read, and an
	 * unknown digest is never the digest of the code that was validated.
	 */
	pushDigest(): string | undefined;
	/**
	 * The digest of the code that a commit carries, over the paths of
	 * the change.
	 *
	 * The caller owns the commit and names it, so the authorization is
	 * made of the code that is pushed and not of the code that the
	 * worktree happens to hold.
	 */
	pushDigestOfCommit(commit: string, paths: readonly string[]): string | undefined;
	/**
	 * The open findings of the own reviewer of the writer.
	 *
	 * The findings belong to a todo: a finding of another todo is not a
	 * finding of this one.
	 */
	ownOpenFindings(todoId: string): number;
	/**
	 * Whether Codex already asked for changes on this todo.
	 */
	codexRequestedChanges(todoId: string): boolean;
	/**
	 * The number of unreviewed pushes that are open.
	 */
	openUnreviewedPushes(): number;
	/**
	 * The verdict of the classifier of the risk of the changed files.
	 */
	risk(files: readonly ChangedFile[]): RiskVerdict;
	/**
	 * The availability of the reviewer, as the machine tracks it.
	 *
	 * The authorization reads it when it decides: a change does not go
	 * without a reviewer while the reviewer is healthy, and a caller
	 * cannot open the path by itself.
	 */
	reviewerAvailability(): {
		/** Whether the reviewer is away. */
		unavailable: boolean;
		/** Why the reviewer is away. */
		detail?: string;
		/** When the reviewer is back, when the machine knows it. */
		backAt?: string;
	};
	/**
	 * The files of the candidate commit, as the classifier of the risk
	 * reads them.
	 *
	 * The facts come from Git relative to the destination: the change
	 * that goes is the change of the commit, and not the change that the
	 * caller says it is. The digest, the risk and the validation cover
	 * these files and nothing else.
	 */
	candidateFiles(commit: string, target: string): ChangedFile[];
}

/**
 * The request of a decision about a push.
 *
 * A decision is made before the commit exists: the writer asks whether
 * the change may go to `develop` without a reviewer, and the answer is
 * a reading of the world. A decision writes nothing.
 */
export interface UnreviewedPushDecisionRequest {
	/**
	 * The todo the change belongs to.
	 */
	todoId: string;
	/**
	 * The branch the push goes to.
	 */
	target: string;
	/**
	 * Why the reviewer was not available.
	 */
	reason: string;
	/**
	 * The changed files of the change.
	 */
	files: readonly ChangedFile[];
	/**
	 * The time the reviewer is back, when the machine named one.
	 *
	 * A time that cannot be read is unknown, and an unknown time opens
	 * the unreviewed path.
	 */
	backAt?: string;
}

/**
 * The request of a push.
 *
 * The record of a push names the commit that was pushed, so the caller
 * that owns the commit names it here. The service never infers it: the
 * harness cannot observe the push of the agent.
 */
export interface UnreviewedPushRequest extends UnreviewedPushDecisionRequest {
	/**
	 * The commit the caller pushes.
	 */
	commit: string;
}

/**
 * What the service decided.
 *
 * The kinds are the three states of the rule of the owner:
 *
 * - "queued": the reviewer comes back within six hours. The review
 *   waits in the queue, and nothing is pushed unreviewed.
 * - "refused": the conditions of the owner are not met. The owner
 *   decides, and the next todo starts.
 * - "authorized": the push may go to `develop` without a reviewer, and
 *   the record of the push exists.
 */
export type UnreviewedPushOutcome =
	| {
			/** The reviewer comes back soon: the review waits. */
			kind: "queued";
			/** Why the review waits instead of going unreviewed. */
			reason: string;
	  }
	| {
			/** The push may not go. */
			kind: "refused";
			/** Why the push may not go. */
			reasons: string[];
	  }
	| {
			/** The push may go, and it is recorded. */
			kind: "authorized";
			/** Why the push may go. */
			reasons: string[];
			/** The record of the push. */
			record: UnreviewedPush;
	  };

/**
 * The decision of the service about a push, before it is recorded.
 */
export interface UnreviewedPushVerdict {
	/** Whether the push may go. */
	allowed: boolean;
	/** Why the push may or may not go. */
	reasons: string[];
	/**
	 * Whether the review keeps waiting in the queue.
	 *
	 * A known return within six hours keeps the review in the queue,
	 * and a queued review is never an unreviewed push.
	 */
	queued: boolean;
	/**
	 * Whether the change is dangerous.
	 *
	 * A dangerous change never goes without a reviewer: the owner
	 * decides about it. The verdict knows it when the world was read,
	 * and it does not know it when the review waits in the queue.
	 */
	dangerous?: boolean;
}

/**
 * Is the reviewer back within six hours?
 *
 * A time that cannot be read is unknown, and an unknown time is not a
 * known return: the review does not keep waiting for a time nobody
 * knows.
 */
export function backWithinSixHours(
	backAt: string | undefined,
	now: number,
): boolean {
	if (!backAt) return false;
	const at = Date.parse(backAt);
	if (Number.isNaN(at)) return false;
	return at - now <= UNREVIEWED_WAIT_MS;
}

/**
 * The service of an unreviewed push.
 */
export class UnreviewedPushService {
	private readonly store: UnreviewedPushStore;
	private readonly world: UnreviewedPushWorld;
	private readonly now: () => number;
	private readonly log: (message: string) => void;

	constructor(options: {
		/** The records of the pushes that no reviewer saw. */
		store: UnreviewedPushStore;
		/** The facts of the world the service cannot know by itself. */
		world: UnreviewedPushWorld;
		/** The clock of the service. */
		now?: () => number;
		/** The log of the harness. */
		log?: (message: string) => void;
	}) {
		this.store = options.store;
		this.world = options.world;
		this.now = options.now ?? (() => Date.now());
		this.log = options.log ?? (() => {});
	}

	/**
	 * The decision of the machine about a push, without a record.
	 *
	 * The decision is a pure reading of the world: the caller may ask
	 * for it before the change is committed, and nothing is written.
	 */
	decide(request: UnreviewedPushDecisionRequest): UnreviewedPushVerdict {
		const facts = this.factsOf(request);
		// The risk of the change is read before the wait of the
		// reviewer: a dangerous change never waits for the reviewer, the
		// owner decides about it.
		if (facts.risk.dangerous) {
			return {
				allowed: false,
				queued: false,
				reasons: [
					`the change is dangerous: ${facts.risk.reasons.join("; ")}`,
				],
				dangerous: true,
			};
		}
		if (backWithinSixHours(request.backAt, this.now())) {
			return {
				allowed: false,
				queued: true,
				reasons: [
					`the reviewer is back at ${request.backAt}: the review waits in the queue`,
				],
			};
		}
		const decision: UnreviewedDecision = decideUnreviewedPush(facts);
		return {
			allowed: decision.allowed,
			queued: false,
			reasons: decision.reasons,
			dangerous: facts.risk.dangerous,
		};
	}

	/**
	 * The facts of the decision, read once.
	 *
	 * The facts are read in one place: a decision and the record that
	 * belongs to it are made of the same reading of the world, and the
	 * verdict of the classifier of the risk in the record is the verdict
	 * the decision was made of.
	 */
	private factsOf(request: UnreviewedPushDecisionRequest): UnreviewedFacts {
		const validation = this.world.validation(request.todoId);
		// A push names its commit, and the code of the push is the code
		// of the tree of that commit. A decision is made before the
		// commit exists, and it reads the worktree: it is a preview of
		// the push, and the authorization reads the commit itself.
		const named = request as UnreviewedPushDecisionRequest & { commit?: string };
		const commit = typeof named.commit === "string" ? named.commit : undefined;
		// The files of a push that names its commit come from Git: the
		// change that goes is the change of the commit against the
		// destination, and the description of the caller is not a fact
		// of the repository.
		const files =
			commit === undefined
				? request.files
				: this.world.candidateFiles(commit, request.target);
		return {
			validationDigest: validation.digest,
			validationPassed: validation.passed,
			pushDigest:
				commit === undefined
					? this.world.pushDigest()
					: this.world.pushDigestOfCommit(
							commit,
							files.map((file) => file.path),
						),
			ownOpenFindings: this.world.ownOpenFindings(request.todoId),
			codexRequestedChanges: this.world.codexRequestedChanges(request.todoId),
			openUnreviewedPushes: this.world.openUnreviewedPushes(),
			target: request.target,
			risk: this.world.risk(files),
		};
	}

	/**
	 * Decide a push and record it when it may go.
	 *
	 * The service records the push of the caller: the caller owns the
	 * commit and does the push. The record is never an approval, and
	 * the store owns its kind and its state.
	 */
	authorize(request: UnreviewedPushRequest): UnreviewedPushOutcome {
		// The availability of the reviewer is read at the moment of the
		// authorization: the caller does not decide that the reviewer is
		// away. A reviewer that is there refuses the push, whatever the
		// caller says about the time of its return.
		const availability = this.world.reviewerAvailability();
		if (!availability.unavailable) {
			return {
				kind: "refused",
				reasons: [
					"the reviewer codex is available: the change does not go without a review",
				],
			};
		}
		// The wait of the reviewer is the time the machine tracked. A
		// caller that names no time does not open the path: the path is
		// open only after an outage that the machine knows.
		const backAt = request.backAt ?? availability.backAt;
		// The world is read once: the decision and the record that
		// belongs to it are made of the same reading, and the digest
		// and the risk of the record are the ones the decision was made
		// of.
		const facts = this.factsOf(request);
		// A dangerous change never waits for the reviewer and never goes
		// without one: the owner decides about it.
		if (facts.risk.dangerous) {
			return {
				kind: "refused",
				reasons: [
					`the change is dangerous: ${facts.risk.reasons.join("; ")}`,
				],
			};
		}
		if (backWithinSixHours(backAt, this.now())) {
			return {
				kind: "queued",
				reason: `the reviewer is back at ${backAt}: the review waits in the queue`,
			};
		}
		const decision: UnreviewedDecision = decideUnreviewedPush(facts);
		if (!decision.allowed) {
			return { kind: "refused", reasons: decision.reasons };
		}
		if (facts.pushDigest === undefined) {
			// The digest of the code that would be pushed is unknown:
			// the code that was validated is not the code that would go,
			// and the push does not go.
			return {
				kind: "refused",
				reasons: [
					"the digest of the code that would be pushed is unknown: the push does not go without a reviewer",
				],
			};
		}
		// The room of the machine and the record of the push are one
		// transaction: two sessions that authorize at the same time do
		// not both fit in the room.
		const reservation = this.store.reserve({
			commit: request.commit,
			digest: facts.pushDigest,
			reason: request.reason,
			time: new Date(this.now()).toISOString(),
			risk: facts.risk,
			todoId: request.todoId,
		});
		if ("refused" in reservation) {
			return { kind: "refused", reasons: [reservation.refused] };
		}
		const record = reservation.record;
		this.log(
			`[review] the push ${record.commit} of ${record.todoId} goes to ${request.target} without a reviewer (${UNREVIEWED_KIND})`,
		);
		return { kind: "authorized", reasons: decision.reasons, record };
	}

	/**
	 * Confirm that the push of a commit happened.
	 *
	 * The record of an authorized push waits for the confirmation: a
	 * push that failed leaves a pending record, and a pending record is
	 * never a release.
	 */
	confirm(record: UnreviewedPush, time?: string): boolean {
		return this.store.confirm(record.id, time);
	}

	/**
	 * The records of the pushes, oldest first.
	 *
	 * A state that cannot be read is an empty list here: the caller of
	 * the records confirms a push, and a record that cannot be read
	 * cannot be confirmed.
	 */
	records(): UnreviewedPush[] {
		const state = this.store.state();
		if (state.unreadable) return [];
		return state.open;
	}

	/**
	 * Close the records of a task with the verdict of the review of
	 * Codex.
	 *
	 * The verdict that closes a record is the verdict of the review of
	 * the change of that task: the record of a push that no reviewer saw
	 * waits for the review that came later.
	 */
	closeRecordsOf(todoId: string, result: string): number {
		const state = this.store.state();
		if (state.unreadable) return 0;
		let closed = 0;
		for (const record of state.open) {
			if (record.todoId !== todoId) continue;
			if (this.store.close(record.id, result)) closed += 1;
		}
		return closed;
	}
}
