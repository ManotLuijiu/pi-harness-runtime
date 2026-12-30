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
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { atomicWriteFileSync } from "../../../packages/cookie-sanitizer/dist/index.js";
import { withFileLock } from "./file-lock.ts";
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
	/**
	 * The digest of the code that would be pushed.
	 *
	 * The digest is unknown when the code cannot be read, and an unknown
	 * digest is never the digest of the code that was validated.
	 */
	pushDigest: string | undefined;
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
		facts.pushDigest === undefined ||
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
 * The state of the records of the unreviewed pushes.
 */
export interface UnreviewedPushState {
	/** The records that wait for the review of Codex. */
	open: UnreviewedPush[];
	/**
	 * The reason the records could not be read, when they could not be
	 * read. The state is unknown then, and an unknown state refuses a
	 * release.
	 */
	unreadable?: string;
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
	/**
	 * Where the record stands.
	 *
	 * - "pending": the machine authorized the push, and the push of the
	 *   commit did not come yet.
	 * - "open": the push happened, and the review of Codex waits for it.
	 * - "reviewed": the review of Codex came.
	 */
	status: UnreviewedPushStatus;
	/** The result of the review of Codex, when it came. */
	result?: string;
	/**
	 * When the push of the commit was confirmed.
	 *
	 * The record is written when the machine authorizes the push. The
	 * confirmation is the fact that the push happened: a push that
	 * failed leaves a pending record, and a pending record is not a
	 * release.
	 */
	confirmedAt?: string;
}

/**
 * Where the record of an unreviewed push stands.
 */
export type UnreviewedPushStatus = "pending" | "open" | "reviewed";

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
	 * The path of the lock of the records.
	 *
	 * The records of the pushes are shared by the sessions of the
	 * machine, so every change of the file holds this lock.
	 */
	get lockFile(): string {
		return `${this.path}.lock`;
	}

	/**
	 * The records, oldest first.
	 *
	 * A file that exists and cannot be read is an error: the records of
	 * the pushes that wait are not known, and a caller that treats them
	 * as absent lets a release through that a release of a known state
	 * would have refused.
	 */
	list(): UnreviewedPush[] {
		const records = this.read();
		return records.sort((a, b) => a.time.localeCompare(b.time));
	}

	/**
	 * The records that wait: the pushes that were authorized and the
	 * pushes that happened.
	 *
	 * A pending record waits too: the push of its commit did not come,
	 * and the state of the pushes that wait is not known.
	 */
	open(): UnreviewedPush[] {
		return this.list().filter((record) => record.status !== "reviewed");
	}

	/**
	 * The records of the pushes that happened and wait for the review of
	 * Codex.
	 */
	confirmed(): UnreviewedPush[] {
		return this.list().filter((record) => record.status === "open");
	}

	/**
	 * The state of the records.
	 *
	 * The state names the records that wait, and it names the reason the
	 * records could not be read when they could not be read. An unknown
	 * state is not an empty state: the caller of the state has to fail
	 * closed on it.
	 */
	state(): UnreviewedPushState {
		try {
			return { open: this.open() };
		} catch (error) {
			return {
				open: [],
				unreadable:
					error instanceof Error ? error.message : String(error),
			};
		}
	}

	/**
	 * Record a push.
	 *
	 * The record is written when the machine authorizes the push, so a
	 * record is pending until the caller confirms that the push
	 * happened.
	 */
	add(
		push: Omit<UnreviewedPush, "id" | "kind" | "status">,
	): UnreviewedPush {
		const outcome = this.reserve(push);
		if ("refused" in outcome) {
			throw new Error(outcome.refused);
		}
		return outcome.record;
	}

	/**
	 * Reserve a push, when the machine has room for it.
	 *
	 * The room and the record are one transaction under the lock of the
	 * file: two sessions that reserve at the same time do not both see
	 * the same room, and the record that the last one writes holds every
	 * record of the other one.
	 */
	reserve(
		push: Omit<UnreviewedPush, "id" | "kind" | "status">,
	): { record: UnreviewedPush } | { refused: string } {
		return withFileLock(this.lockFile, () => {
			const records = this.read();
			const id = createHash("sha256")
				.update(`${push.commit} ${push.digest}`)
				.digest("hex")
				.slice(0, 32);
			const existing = records.find((record) => record.id === id);
			if (existing) return { record: existing };
			const unresolved = records.filter(
				(record) => record.status !== "reviewed",
			).length;
			if (unresolved >= MAX_OPEN_UNREVIEWED_PUSHES) {
				return {
					refused: `${unresolved} unreviewed push(es) are open: at ${MAX_OPEN_UNREVIEWED_PUSHES} everything waits for Codex or the owner`,
				};
			}
			const record: UnreviewedPush = {
				...push,
				id,
				kind: UNREVIEWED_KIND,
				status: "pending",
			};
			records.push(record);
			this.write(records);
			return { record };
		});
	}

	/**
	 * Confirm that the push of a commit happened.
	 *
	 * The record of an authorized push waits for the confirmation: a
	 * push that failed leaves a pending record, and a pending record is
	 * never a release.
	 */
	confirm(id: string, time: string = new Date().toISOString()): boolean {
		return withFileLock(this.lockFile, () => {
			const records = this.read();
			const record = records.find((entry) => entry.id === id);
			if (!record) return false;
			if (record.status !== "pending") return true;
			record.status = "open";
			record.confirmedAt = time;
			this.write(records);
			return true;
		});
	}

	/**
	 * Close a record with the result of the review of Codex.
	 */
	close(id: string, result: string): boolean {
		return withFileLock(this.lockFile, () => {
			const records = this.read();
			const record = records.find((entry) => entry.id === id);
			if (!record) return false;
			record.status = "reviewed";
			record.result = result;
			this.write(records);
			return true;
		});
	}

	/**
	 * The records of the file.
	 *
	 * A file that does not exist has no records. A file that exists and
	 * cannot be read is an error: an unknown state is not an empty
	 * state, and a caller that does not know the difference treats a
	 * push that waits as a push that never happened.
	 */
	private read(): UnreviewedPush[] {
		if (!existsSync(this.path)) return [];
		const text = readFileSync(this.path, "utf8");
		const parsed = JSON.parse(text) as unknown;
		if (!Array.isArray(parsed)) {
			throw new Error(
				`the records of the unreviewed pushes are not a list: ${this.path}`,
			);
		}
		return parsed.map((entry, index) => validateRecord(entry, index, this.path));
	}

	/**
	 * Write the records of the file.
	 *
	 * The write is atomic: a reader never reads half a file, and an
	 * interrupted write leaves the records of the moment before.
	 */
	private write(records: UnreviewedPush[]): void {
		atomicWriteFileSync(this.path, `${JSON.stringify(records, null, 2)}\n`);
	}
}

/**
 * Is the record of an unreviewed push whole?
 *
 * A record that is damaged is not a record that waits: it is a state
 * the machine does not know, and a state that is not known refuses a
 * release. The reader never leaves a damaged record out of the list and
 * calls the rest the state of the machine.
 */
function validateRecord(
	entry: unknown,
	index: number,
	path: string,
): UnreviewedPush {
	const damaged = (what: string): never => {
		throw new Error(
			`the record ${index} of the unreviewed pushes is damaged (${what}): ${path}`,
		);
	};
	if (!entry || typeof entry !== "object") damaged("it is not an object");
	const record = entry as Partial<UnreviewedPush>;
	if (typeof record.id !== "string" || record.id === "") {
		damaged("the id is missing");
	}
	if (record.kind !== UNREVIEWED_KIND) {
		damaged(`the kind is ${String(record.kind)}`);
	}
	if (typeof record.commit !== "string" || record.commit === "") {
		damaged("the commit is missing");
	}
	if (typeof record.digest !== "string" || record.digest === "") {
		damaged("the digest is missing");
	}
	if (typeof record.reason !== "string") {
		damaged("the reason is missing");
	}
	if (typeof record.time !== "string" || record.time === "") {
		damaged("the time is missing");
	}
	if (typeof record.todoId !== "string" || record.todoId === "") {
		damaged("the todo is missing");
	}
	const risk = record.risk as Partial<RiskVerdict> | undefined;
	if (!risk || typeof risk !== "object") {
		damaged("the risk is missing");
	}
	if (typeof risk?.dangerous !== "boolean") {
		damaged("the risk has no verdict");
	}
	if (!Array.isArray(risk?.reasons)) {
		damaged("the risk has no reasons");
	}
	if (
		record.status !== "pending" &&
		record.status !== "open" &&
		record.status !== "reviewed"
	) {
		damaged(`the status is ${String(record.status)}`);
	}
	return record as UnreviewedPush;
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
