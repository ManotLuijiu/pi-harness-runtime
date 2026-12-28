/**
 * The push of a change that no reviewer saw.
 *
 * The owner decided on 2026-12-28: when Codex is not available for more
 * than six hours, or the time is unknown, and the change is low risk,
 * the change goes to `develop` as an unreviewed push, the owner is told
 * on Telegram, and the record of the push lives outside the repository.
 *
 * The record is never an approval: its kind is `released-unreviewed`
 * from the first second, and it keeps that name when the review of
 * Codex comes later. `main` belongs to the owner: a release is refused
 * while an unreviewed push is open.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import type { RiskVerdict } from "./risk.ts";

/**
 * The name every unreviewed push carries. It is never `approved`.
 */
export const UNREVIEWED_KIND = "released-unreviewed";

/**
 * The facts of the decision of an unreviewed push.
 */
export interface UnreviewedFacts {
	/** The digest of the code that the suites and the type checks ran on. */
	validationDigest: string;
	/** Whether the suites and the type checks passed. */
	validationPassed: boolean;
	/** The digest of the code that would be pushed. */
	pushDigest: string;
	/** The open findings of the own reviewer of the writer. */
	ownOpenFindings: number;
	/** Whether Codex already asked for changes on this todo. */
	codexRequestedChanges: boolean;
	/** The number of unreviewed pushes that are open. */
	openUnreviewedPushes: number;
	/** The branch the push goes to. */
	target: string;
	/** The verdict of the classifier of the risk. */
	risk: RiskVerdict;
}

/**
 * The decision of the machine about an unreviewed push.
 */
export interface UnreviewedDecision {
	/** Whether the push may go. */
	allowed: boolean;
	/** Why the push may or may not go. */
	reasons: string[];
}

/**
 * The number of unreviewed pushes that are open before everything waits.
 */
export const MAX_OPEN_UNREVIEWED_PUSHES = 3;

/**
 * Decide whether a change may go to `develop` without a reviewer.
 *
 * The conditions of the owner, in the order of the plan:
 *
 * 1. All suites and type checks pass on exactly that code (same digest).
 * 2. The own reviewer of the writer has no open finding.
 * 3. Codex did not already ask for changes on this todo.
 * 4. Fewer than three unreviewed pushes are open.
 * 5. The target is `develop`.
 *
 * A dangerous change never goes: the owner decides about it.
 */
export function decideUnreviewedPush(facts: UnreviewedFacts): UnreviewedDecision {
	const reasons: string[] = [];
	if (facts.risk.dangerous) {
		reasons.push(
			`the change is dangerous: ${facts.risk.reasons.join("; ")}`,
		);
	}
	if (!facts.validationPassed) {
		reasons.push("the suites or the type checks did not pass on this code");
	} else if (
		facts.validationDigest !== facts.pushDigest ||
		facts.validationDigest === ""
	) {
		reasons.push(
			"the suites and the type checks did not pass on exactly this code (the digests differ)",
		);
	}
	if (facts.ownOpenFindings > 0) {
		reasons.push(
			`the own reviewer of the writer has ${facts.ownOpenFindings} open finding(s)`,
		);
	}
	if (facts.codexRequestedChanges) {
		reasons.push("Codex already asked for changes on this todo");
	}
	if (facts.openUnreviewedPushes >= MAX_OPEN_UNREVIEWED_PUSHES) {
		reasons.push(
			`${facts.openUnreviewedPushes} unreviewed pushes are open: at ${MAX_OPEN_UNREVIEWED_PUSHES} everything waits for Codex or the owner`,
		);
	}
	if (facts.target !== "develop") {
		reasons.push(
			`the target is ${facts.target}: main belongs to the owner and never gets unreviewed code`,
		);
	}
	return { allowed: reasons.length === 0, reasons };
}

/**
 * The record of an unreviewed push.
 */
export interface UnreviewedPush {
	/** The id of the record: the hash of the commit and the digest. */
	id: string;
	/** The name every unreviewed push carries. Never `approved`. */
	kind: typeof UNREVIEWED_KIND;
	/** The commit that was pushed. */
	commit: string;
	/** The digest of the code that was pushed. */
	digest: string;
	/** Why the reviewer was not available. */
	reason: string;
	/** When the push happened. */
	time: string;
	/** The result of the classifier of the risk. */
	risk: RiskVerdict;
	/** The todo the push belongs to. */
	todoId: string;
	/** Whether the review of Codex came. */
	status: "open" | "reviewed";
	/** The result of the review of Codex, when it came. */
	result?: string;
}

/**
 * The record of a push that no reviewer saw.
 */
export class UnreviewedPushStore {
	private readonly path: string;

	/**
	 * The store of a root outside the repository.
	 */
	constructor(root: string) {
		this.path = join(root, "unreviewed-pushes.json");
	}

	/**
	 * The path of the file of the records.
	 */
	get file(): string {
		return this.path;
	}

	/**
	 * The records, oldest first.
	 */
	list(): UnreviewedPush[] {
		const records = this.read();
		return records.sort((a, b) => a.time.localeCompare(b.time));
	}

	/**
	 * The records that wait for the review of Codex.
	 */
	open(): UnreviewedPush[] {
		return this.list().filter((record) => record.status === "open");
	}

	/**
	 * Record a push.
	 */
	add(
		push: Omit<UnreviewedPush, "id" | "kind" | "status">,
	): UnreviewedPush {
		const records = this.read();
		const id = createHash("sha256")
			.update(`${push.commit} ${push.digest}`)
			.digest("hex")
			.slice(0, 32);
		const existing = records.find((record) => record.id === id);
		if (existing) return existing;
		const record: UnreviewedPush = {
			...push,
			id,
			kind: UNREVIEWED_KIND,
			status: "open",
		};
		records.push(record);
		this.write(records);
		return record;
	}

	/**
	 * Close a record with the result of the review of Codex.
	 */
	close(id: string, result: string): boolean {
		const records = this.read();
		const record = records.find((entry) => entry.id === id);
		if (!record) return false;
		record.status = "reviewed";
		record.result = result;
		this.write(records);
		return true;
	}

	/**
	 * The records of the file.
	 */
	private read(): UnreviewedPush[] {
		try {
			if (!existsSync(this.path)) return [];
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			return Array.isArray(parsed) ? (parsed as UnreviewedPush[]) : [];
		} catch {
			return [];
		}
	}

	/**
	 * Write the records of the file.
	 */
	private write(records: UnreviewedPush[]): void {
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, `${JSON.stringify(records, null, 2)}\n`, "utf8");
	}
}

/**
 * Why a release is refused, when it is.
 *
 * `main` belongs to the owner: a release is refused while an unreviewed
 * push is open, and an unreviewed push never goes to `main`.
 */
export function releaseRefusal(
	target: string,
	openPushes: readonly UnreviewedPush[],
): string | undefined {
	if (target === "main" && openPushes.length > 0) {
		return `a release to main is refused while ${openPushes.length} unreviewed push(es) are open`;
	}
	if (target !== "develop" && target !== "main") {
		return `a release goes to develop or to main, not to ${target}`;
	}
	if (openPushes.length > 0) {
		return `a release is refused while ${openPushes.length} unreviewed push(es) are open`;
	}
	return undefined;
}
