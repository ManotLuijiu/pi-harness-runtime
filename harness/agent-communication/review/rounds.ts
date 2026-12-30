/**
 * The rounds of a task and the rule of the owner for the third one.
 *
 * A task is reviewed by a reviewer of another vendor, at most three times.
 * The first round asks the whole question, the second round asks whether
 * the findings of the first one are fixed, and the third round asks the
 * same about the second one. A fourth round is refused: a new full
 * review in every round finds new things every time and never ends.
 *
 * The state of the rounds is durable. A session that asked for a review
 * may be gone when the answer arrives, and the rounds of the task are
 * still a fact of the machine.
 *
 * After the third round there is no approval any more, and the rule of
 * the owner decides. The rule is read, not decided by the agent: the
 * reviewer gives every open finding two fields - `impact` and
 * `comparedWithDevelop` - and the code reads them. A missing field, an
 * unknown value and an unreadable answer all mean the same thing: the
 * owner decides.
 *
 * The rule of the owner (2026-12-28):
 *
 * | What is still open | What happens |
 * |---|---|
 * | Lost data, a security hole, a crash, or anything worse than the current `develop` | not committed; the todo waits on its own branch with a decision card, and the next todo starts |
 * | Only rare problems that are no worse than the current `develop` | commit, push to `develop`, one `bd` issue for each finding, and one message that names them |
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../../../packages/cookie-sanitizer/dist/index.js";

/**
 * The number of rounds a task may have.
 *
 * The rounds count the reviews of the reviewer and never the test runs of
 * the writer: a red test is fixed before the next round and it does not
 * use up a round.
 */
export const MAX_REVIEW_ROUNDS = 3;

/**
 * What a finding of the third round can do.
 *
 * The reviewer names it: the agent may not fill it in and may not change
 * it. The code only reads it.
 */
export const OWNER_RULE_IMPACTS = ["data-loss", "security", "crash", "other"] as const;

/** The impact of a finding, as the reviewer named it. */
export type OwnerRuleImpact = (typeof OWNER_RULE_IMPACTS)[number];

/**
 * How a finding compares with the code of `develop`.
 */
export const COMPARISONS_WITH_DEVELOP = ["worse", "not-worse", "unknown"] as const;

/** The comparison of a finding, as the reviewer named it. */
export type ComparedWithDevelop = (typeof COMPARISONS_WITH_DEVELOP)[number];

/**
 * One finding, as the reviewer of the third round named it.
 */
export interface OwnerRuleFinding {
	/** The id of the finding inside the review. */
	id: string;
	/** How bad the finding is. */
	severity: string;
	/** What the finding can do. */
	impact?: string;
	/** How the finding compares with the code of `develop`. */
	comparedWithDevelop?: string;
	/** The words of the finding, for the issue and for the message. */
	evidence?: string;
}

/**
 * What the rule of the owner decides.
 *
 * - `release`: the code may be committed and pushed to `develop`. One
 *   issue for each finding, one message that names them.
 * - `escalate`: nothing is pushed. The owner decides, the todo waits on
 *   its own branch with a decision card, and the next todo starts.
 */
export type OwnerRuleOutcome =
	| { action: "release"; reason: string; findings: OwnerRuleFinding[] }
	| { action: "escalate"; reason: string; findings: OwnerRuleFinding[] };

/**
 * The rule of the owner for the third round.
 *
 * The function reads the fields of the reviewer and nothing else:
 *
 * - An impact of `data-loss`, `security` or `crash` escalates.
 * - A comparison of `worse` escalates.
 * - A missing field, a value that is not in the list and an unknown
 *   comparison escalate: the owner decides what the agent cannot judge.
 * - Only findings that are `other` and `not-worse` may be released.
 *
 * A round without a finding to judge escalates as well: the agent may
 * not release a code that no one judged.
 */
export function decideByOwnerRule(findings: readonly OwnerRuleFinding[]): OwnerRuleOutcome {
	if (findings.length === 0) {
		return {
			action: "escalate",
			reason: "the third round left no finding to judge, so nobody judged the code",
			findings: [],
		};
	}

	const blocking: string[] = [];
	for (const finding of findings) {
		const impact = finding.impact;
		const comparison = finding.comparedWithDevelop;

		if (!impact || !OWNER_RULE_IMPACTS.includes(impact as OwnerRuleImpact)) {
			blocking.push(`${finding.id}: the impact is missing or unknown`);
			continue;
		}
		if (impact === "data-loss" || impact === "security" || impact === "crash") {
			blocking.push(`${finding.id}: the impact is ${impact}`);
			continue;
		}
		if (!comparison || !COMPARISONS_WITH_DEVELOP.includes(comparison as ComparedWithDevelop)) {
			blocking.push(`${finding.id}: the comparison with develop is missing or unknown`);
			continue;
		}
		if (comparison === "worse" || comparison === "unknown") {
			blocking.push(
				comparison === "worse"
					? `${finding.id}: the code is worse than develop`
					: `${finding.id}: the reviewer could not compare the code with develop`,
			);
		}
	}

	if (blocking.length > 0) {
		return {
			action: "escalate",
			reason: `the owner decides: ${blocking.join("; ")}`,
			findings: [...findings],
		};
	}

	return {
		action: "release",
		reason: "only rare problems that are no worse than the current develop are open",
		findings: [...findings],
	};
}

/**
 * One round of a task.
 */
export interface RoundRecord {
	/** The number of the round, from 1 to 3. */
	round: number;
	/** The id of the job of the review. */
	jobId: string;
	/** The digest of the code the review was about. */
	digest: string;
	/** The verdict of the reviewer. */
	verdict: string;
	/** The findings of the round. */
	findings: OwnerRuleFinding[];
	/** When the round was recorded. */
	at: number;
	/**
	 * Was the code of the round changed while the reviewer was reading it?
	 *
	 * A round that is stale is about a code that is not there any more.
	 * The rule of the owner escalates such a round: nobody reviewed the
	 * code that would be committed, so the owner decides.
	 */
	stale?: boolean;
}

/**
 * A release by the rule of the owner.
 *
 * The release is not an approval: the reviewer did not approve the code.
 * The record says that the owner allowed it, and it names the findings
 * that are open, so that one issue and one message can name them.
 */
export interface ReleaseRecord {
	/** The round that was released. */
	round: number;
	/** Why the owner allowed it. */
	reason: string;
	/** The findings that are open. One issue for each of them. */
	findings: OwnerRuleFinding[];
	/** When the release was recorded. */
	at: number;
	/** The commit that carries the release, when it is known. */
	commit?: string;
	/**
	 * The task the release belongs to.
	 *
	 * A release is about the code of one task, and the task names the
	 * code: a release of another task is not a release of this one.
	 */
	taskId: string;
	/**
	 * The digest of the code that was reviewed and tested.
	 *
	 * The digest is the digest of the code, and not the fingerprint of
	 * the review input: the reader of the release compares it with the
	 * digest of the code that a commit carries, and a change that was
	 * made after the rule cleared the code is not covered by the
	 * release.
	 */
	digest: string;
	/**
	 * The branch the release authorizes.
	 *
	 * The rule of round 3 is for `develop` only: `main` belongs to the
	 * owner.
	 */
	branch: string;
}

/**
 * The branch the rule of the owner of round 3 is for.
 *
 * `main` belongs to the owner: a release of the rule never authorizes
 * a push to it.
 */
export const OWNER_RULE_BRANCH = "develop";

/**
 * A task that waits for the decision of the owner.
 */
export interface EscalationRecord {
	/** The round that escalated. */
	round: number;
	/** Why the owner has to decide. */
	reason: string;
	/** The findings that are open. */
	findings: OwnerRuleFinding[];
	/** When the escalation was recorded. */
	at: number;
}

/**
 * The state of the rounds of one task.
 */
export interface TaskRoundState {
	/** The task the rounds belong to. */
	taskId: string;
	/** The rounds, in the order they happened. */
	rounds: RoundRecord[];
	/** The release by the rule of the owner, when there was one. */
	release?: ReleaseRecord;
	/** The escalation to the owner, when there was one. */
	escalation?: EscalationRecord;
}

/**
 * The store of the rounds.
 *
 * Every task has its own file, so a state is never half written and a
 * reader never sees the rounds of a task without its state.
 */
export class RoundStore {
	/** The root of the store, the same root the reviews live in. */
	private readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	/** The directory of the states of the rounds. */
	private roundsDir(): string {
		return join(this.root, "review-rounds");
	}

	/**
	 * The file of the state of one task.
	 *
	 * The name of the task is hashed: a task id is a text of the agent,
	 * and a text is not a name of a file.
	 */
	private statePath(taskId: string): string {
		const name = createHash("sha256").update(taskId).digest("hex").slice(0, 32);
		return join(this.roundsDir(), `${name}.json`);
	}

	/**
	 * The state of the rounds of a task.
	 *
	 * A task without rounds has an empty state: the first round is the
	 * first one.
	 */
	read(taskId: string): TaskRoundState {
		const path = this.statePath(taskId);
		if (!existsSync(path)) return { taskId, rounds: [] };
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as TaskRoundState;
			if (!parsed || typeof parsed.taskId !== "string" || !Array.isArray(parsed.rounds)) {
				return { taskId, rounds: [] };
			}
			return parsed;
		} catch {
			return { taskId, rounds: [] };
		}
	}

	/**
	 * Write the state of the rounds of a task.
	 */
	write(state: TaskRoundState): void {
		mkdirSync(this.roundsDir(), { recursive: true });
		atomicWriteFileSync(this.statePath(state.taskId), JSON.stringify(state, null, 2));
	}

	/**
	 * The number of the next round of a task.
	 *
	 * `null` means that the task has had its three rounds and that a
	 * fourth one is refused.
	 */
	nextRound(taskId: string): number | null {
		const rounds = this.read(taskId).rounds;
		if (rounds.length >= MAX_REVIEW_ROUNDS) return null;
		return rounds.length + 1;
	}

	/**
	 * The refusal of a fourth round.
	 *
	 * The refusal is a fact and not an error: the rule of the owner
	 * decides what happens after the third round.
	 */
	refuseRound(taskId: string): { refused: true; reason: string } {
		const state = this.read(taskId);
		return {
			refused: true,
			reason:
				`the task had ${state.rounds.length} rounds and a task may have ` +
				`${MAX_REVIEW_ROUNDS}; the rule of the owner decides now`,
		};
	}

	/**
	 * Record a round of a task.
	 *
	 * A round that is already recorded is not recorded twice: the same
	 * review is one round.
	 */
	recordRound(taskId: string, record: RoundRecord): TaskRoundState {
		const state = this.read(taskId);
		const rounds = state.rounds.filter((round) => round.jobId !== record.jobId);
		rounds.push(record);
		rounds.sort((a, b) => a.round - b.round);
		const next: TaskRoundState = { ...state, taskId, rounds };
		this.write(next);
		return next;
	}

	/**
	 * Record a release by the rule of the owner.
	 *
	 * A release is never an approval: the reviewer did not approve the
	 * code, the owner allowed it.
	 */
	recordRelease(taskId: string, release: ReleaseRecord): TaskRoundState {
		const state = this.read(taskId);
		const next: TaskRoundState = { ...state, taskId, release };
		this.write(next);
		return next;
	}

	/**
	 * Record that the owner has to decide.
	 */
	recordEscalation(taskId: string, escalation: EscalationRecord): TaskRoundState {
		const state = this.read(taskId);
		const next: TaskRoundState = { ...state, taskId, escalation };
		this.write(next);
		return next;
	}
}
