/**
 * The push of a change that the rule of the owner released.
 *
 * The rule of the owner of round 3 (2026-12-28): after three rounds, a
 * finding that the reviewer left open may still be of the kind `other`
 * and of the measure `not-worse`. The rule of the owner then releases
 * the change for `develop`, one issue for each finding, and the owner
 * is told.
 *
 * The release is not an approval: the reviewer did not approve the
 * code. The record of the push carries its own kind,
 * `released-by-owner-rule`, and never `approved`.
 *
 * The release is bound to the code it cleared. It names the task, the
 * digest of the code that was reviewed and tested, and the branch it
 * authorizes. A commit that carries another code, or a push to another
 * branch, is not covered by it.
 *
 * The service decides and records, and it never pushes: the harness has
 * no path that runs `git push`, and the caller that owns the commit
 * pushes it and names the commit.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { atomicWriteFileSync } from "../../../packages/cookie-sanitizer/dist/index.js";
import type { ChangedFile } from "./risk.ts";
import type { OwnerRuleFinding, ReleaseRecord } from "./rounds.ts";

/**
 * The name every push of the rule of the owner carries.
 *
 * It is never `approved`: the reviewer did not approve the code.
 */
export const OWNER_RELEASE_KIND = "released-by-owner-rule";

/**
 * The record of a push that the rule of the owner released.
 */
export interface OwnerReleasePush {
	/** The id of the record. */
	id: string;
	/** The kind of the record. The store owns it. */
	kind: string;
	/** Whether the record waits for the review of Codex. */
	status: "open" | "reviewed";
	/** The commit that was pushed. */
	commit: string;
	/** The digest of the code that the commit carries. */
	digest: string;
	/** The task the change belongs to. */
	taskId: string;
	/** The branch the push went to. */
	branch: string;
	/** The round that was released. */
	round: number;
	/** Why the owner allowed it. */
	reason: string;
	/** The findings that stay open. */
	findings: OwnerRuleFinding[];
	/** When the push was recorded. */
	time: string;
	/** The result of the review of Codex, when it came. */
	result?: string;
}

/**
 * The state of the records of the pushes of the rule of the owner.
 */
export interface OwnerReleaseState {
	/** The records that wait for the review of Codex. */
	open: OwnerReleasePush[];
	/** The reason the records could not be read, when they could not. */
	unreadable?: string;
}

/**
 * The store of the pushes that the rule of the owner released.
 *
 * The records live outside the repository: they are a fact of the
 * machine and not of the code.
 */
export class OwnerReleaseStore {
	private readonly path: string;

	/**
	 * The store of a root outside the repository.
	 */
	constructor(root: string) {
		this.path = join(root, "owner-releases.json");
	}

	/**
	 * The path of the file of the records.
	 */
	get file(): string {
		return this.path;
	}

	/**
	 * The records, oldest first.
	 *
	 * A file that exists and cannot be read is an error: the records of
	 * the pushes that wait are not known, and a caller that treats them
	 * as absent lets a push go that a push of a known state would have
	 * refused.
	 */
	list(): OwnerReleasePush[] {
		return this.read().sort((a, b) => a.time.localeCompare(b.time));
	}

	/**
	 * The records that wait for the review of Codex.
	 */
	open(): OwnerReleasePush[] {
		return this.list().filter((record) => record.status === "open");
	}

	/**
	 * The state of the records.
	 *
	 * An unknown state is not an empty state: the caller of the state
	 * has to fail closed on it.
	 */
	state(): OwnerReleaseState {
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
	 * The record of the same commit and digest is written once: a
	 * caller that asks twice gets the record it already has.
	 */
	add(
		push: Omit<OwnerReleasePush, "id" | "kind" | "status">,
	): OwnerReleasePush {
		const records = this.read();
		const id = createHash("sha256")
			.update(`${push.commit} ${push.digest}`)
			.digest("hex")
			.slice(0, 32);
		const existing = records.find((record) => record.id === id);
		if (existing) return existing;
		const record: OwnerReleasePush = {
			...push,
			id,
			kind: OWNER_RELEASE_KIND,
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
	 *
	 * A file that does not exist has no records. A file that exists and
	 * cannot be read is an error: an unknown state is not an empty
	 * state.
	 */
	private read(): OwnerReleasePush[] {
		if (!existsSync(this.path)) return [];
		const text = readFileSync(this.path, "utf8");
		const parsed = JSON.parse(text) as unknown;
		if (!Array.isArray(parsed)) {
			throw new Error(
				`the records of the releases of the owner are not a list: ${this.path}`,
			);
		}
		return parsed as OwnerReleasePush[];
	}

	/**
	 * Write the records of the file.
	 *
	 * The write is atomic: a reader never reads half a file.
	 */
	private write(records: OwnerReleasePush[]): void {
		atomicWriteFileSync(this.path, `${JSON.stringify(records, null, 2)}\n`);
	}
}

/**
 * The candidate of a push that the rule of the owner may authorize.
 */
export interface OwnerReleaseCandidate {
	/** The task the change belongs to. */
	taskId: string;
	/** The branch the push goes to. */
	target: string;
	/**
	 * The digest of the code that the commit carries.
	 *
	 * The digest is unknown when the commit cannot be resolved or when a
	 * file of it cannot be read, and an unknown digest is never the
	 * digest of the code that the rule of the owner cleared.
	 */
	digest: string | undefined;
}

/**
 * The decision of the machine about a push of the rule of the owner.
 */
export interface OwnerReleaseDecision {
	/** Whether the push may go. */
	allowed: boolean;
	/** Why the push may or may not go. */
	reasons: string[];
}

/**
 * Decide whether the rule of the owner releases a candidate.
 *
 * The release is bound to the task, to the code and to the branch:
 *
 * 1. The task of the release is the task of the candidate.
 * 2. The digest of the code of the release is the digest of the code
 *    that the commit carries. A change that was made after the rule
 *    cleared the code is not covered by the release.
 * 3. The branch of the release is the branch of the push. The rule of
 *    round 3 is for `develop` only: `main` belongs to the owner.
 *
 * A release that is not there releases nothing.
 */
export function decideOwnerRelease(
	release: ReleaseRecord | undefined,
	candidate: OwnerReleaseCandidate,
): OwnerReleaseDecision {
	const reasons: string[] = [];
	if (!release) {
		return {
			allowed: false,
			reasons: ["the rule of the owner did not release this task"],
		};
	}
	if (release.taskId !== candidate.taskId) {
		reasons.push(
			`the release is for the task "${release.taskId}" and not for "${candidate.taskId}"`,
		);
	}
	if (release.branch !== candidate.target) {
		reasons.push(
			`the rule of the owner releases "${release.branch}" and not "${candidate.target}"`,
		);
	}
	if (candidate.digest === undefined) {
		reasons.push(
			"the digest of the code that the commit carries is unknown, so the release covers no code",
		);
	} else if (release.digest !== candidate.digest) {
		reasons.push(
			"the code changed after the rule of the owner cleared it, so the release covers another code",
		);
	}
	return { allowed: reasons.length === 0, reasons };
}

/**
 * The facts of the world the service cannot know by itself.
 */
export interface OwnerReleaseWorld {
	/**
	 * The release of the task, when the rule of the owner released it.
	 */
	release(taskId: string): ReleaseRecord | undefined;
	/**
	 * The digest of the code that a commit carries, over the paths of
	 * the change.
	 */
	pushDigestOfCommit(commit: string, paths: readonly string[]): string | undefined;
}

/**
 * The request of a push that the rule of the owner may release.
 */
export interface OwnerReleaseRequest {
	/** The task the change belongs to. */
	taskId: string;
	/** The commit the caller pushes. */
	commit: string;
	/** The branch the push goes to. */
	target: string;
	/** The changed files of the change. */
	files: readonly ChangedFile[];
}

/**
 * What the service decided.
 */
export type OwnerReleaseOutcome =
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
			record: OwnerReleasePush;
	  };

/**
 * The service of a push that the rule of the owner released.
 */
export class OwnerReleaseService {
	private readonly store: OwnerReleaseStore;
	private readonly world: OwnerReleaseWorld;
	private readonly now: () => number;
	private readonly log: (message: string) => void;

	constructor(options: {
		/** The records of the pushes that the rule of the owner released. */
		store: OwnerReleaseStore;
		/** The facts of the world the service cannot know by itself. */
		world: OwnerReleaseWorld;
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
	 * The decision about a push, without a record.
	 *
	 * The decision is a pure reading of the world: the caller may ask
	 * for it before the commit exists, and nothing is written.
	 */
	decide(request: OwnerReleaseRequest): OwnerReleaseDecision {
		const release = this.world.release(request.taskId);
		return decideOwnerRelease(release, {
			taskId: request.taskId,
			target: request.target,
			digest: this.digestOf(request),
		});
	}

	/**
	 * The digest of the code that the commit of the request carries.
	 *
	 * The digest is read once: the decision and the record that belongs
	 * to it are made of the same reading of the world.
	 */
	private digestOf(request: OwnerReleaseRequest): string | undefined {
		return this.world.pushDigestOfCommit(
			request.commit,
			request.files.map((file) => file.path),
		);
	}

	/**
	 * Decide a push and record it when the rule of the owner releases
	 * it.
	 *
	 * The record is never an approval, and the store owns its kind and
	 * its state.
	 */
	authorize(request: OwnerReleaseRequest): OwnerReleaseOutcome {
		const release = this.world.release(request.taskId);
		const digest = this.digestOf(request);
		const decision = decideOwnerRelease(release, {
			taskId: request.taskId,
			target: request.target,
			digest,
		});
		if (!decision.allowed || !release || digest === undefined) {
			return { kind: "refused", reasons: decision.reasons };
		}
		const record = this.store.add({
			commit: request.commit,
			digest,
			taskId: request.taskId,
			branch: request.target,
			round: release.round,
			reason: release.reason,
			findings: release.findings,
			time: new Date(this.now()).toISOString(),
		});
		this.log(
			`[review] the push ${record.commit} of ${record.taskId} goes to ${record.branch} by the rule of the owner (${OWNER_RELEASE_KIND})`,
		);
		return { kind: "authorized", reasons: decision.reasons, record };
	}
}
