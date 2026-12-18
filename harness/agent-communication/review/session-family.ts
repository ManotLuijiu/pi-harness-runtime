/**
 * The family of the session, remembered for the task of the session.
 *
 * The family of the session is an author of the task it works on: the
 * session wrote the change. The registry of the authorship holds that
 * fact, so a review of the task may not go to a reviewer of the same
 * family.
 *
 * The record is written when the family and the task are both known,
 * and not only when the session changes its model. A session that
 * starts under one model and is resumed under another keeps the family
 * that wrote the change: the model of the first turn is the model that
 * wrote the patch, and the fact that the task was not known yet in that
 * turn does not erase it.
 */

import {
	familyOfProvider,
	type AuthorshipRegistry,
	type ReviewFamily,
} from "./authorship.ts";

/**
 * The family that is active, and the task it was active for.
 */
interface ActiveFamily {
	/** The family of the session. */
	family: ReviewFamily;
	/** The task the family was active for, when it was known. */
	taskId: string | undefined;
}

/**
 * A family that wrote a task, and the task it wrote.
 */
interface PendingFamily {
	/** The family of the session. */
	family: ReviewFamily;
	/** The task the family wrote. */
	taskId: string;
}

/**
 * The recorder of the family of the session.
 */
export class SessionFamilyRecorder {
	/**
	 * The registry of the authorship.
	 *
	 * The registry does not exist before the consultation is registered,
	 * so the recorder asks for it every time: the family of the session
	 * is remembered from the first turn, and the consultation may be
	 * registered after that turn.
	 */
	private readonly registry: () => AuthorshipRegistry | undefined;

	/** The family that is active now. */
	private active: ActiveFamily | undefined;

	/**
	 * The pairs that were written to the registry.
	 *
	 * A pair is written once: the registry is on the disk, and a write
	 * for every turn of a session is a write that nobody reads.
	 */
	private readonly written = new Set<string>();

	/**
	 * The pairs that are not written yet.
	 *
	 * A pair is written when the family and the task are both known. The
	 * registry may not exist yet, and the pair waits here until it does:
	 * a pair that was not written is not a pair that was seen.
	 */
	private readonly pending = new Map<string, PendingFamily>();

	constructor(registry: () => AuthorshipRegistry | undefined) {
		this.registry = registry;
	}

	/**
	 * The family of the session, and the task of the session.
	 *
	 * The family of the session is an author of the task, so it is
	 * written to the registry as soon as the task is known. The family
	 * that was active before a switch of the model stays an author of
	 * the task it was active for: it wrote part of the change.
	 */
	note(provider: string | null | undefined, taskId: string | undefined): void {
		const family = familyOfProvider(provider);
		if (!family) return;
		const previous = this.active;
		if (previous && previous.family !== family) {
			// The family changed: the family before the switch wrote the
			// change of the task it was active for, and the new family is
			// an author of the task of this turn.
			this.remember(previous.family, previous.taskId ?? taskId);
		} else if (previous && previous.taskId !== taskId) {
			// The same family is still active, but the task changed: the
			// family wrote the change of the task it was active for, and
			// it writes the change of the task of this turn.
			this.remember(previous.family, previous.taskId);
		}
		this.active = { family, taskId };
		this.remember(family, taskId);
		this.flush();
	}

	/**
	 * The families that were written for a task.
	 *
	 * The answer is read from the registry, so it also holds the
	 * families that another session wrote.
	 */
	families(taskId: string): ReviewFamily[] {
		return this.registry()?.taskFamilies(taskId) ?? [];
	}

	/**
	 * Remember a family that wrote a task.
	 */
	private remember(family: ReviewFamily, taskId: string | undefined): void {
		if (!taskId) return;
		const key = this.key(family, taskId);
		if (this.written.has(key)) return;
		this.pending.set(key, { family, taskId });
	}

	/**
	 * Write the pairs that are waiting for the registry.
	 *
	 * A pair that could not be written stays pending: the registry may
	 * appear later, and a pair that was not written is not a pair that
	 * was seen.
	 */
	private flush(): void {
		const authors = this.registry();
		if (!authors) return;
		for (const [key, entry] of this.pending) {
			authors.noteTask(entry.taskId, entry.family);
			this.written.add(key);
			this.pending.delete(key);
		}
	}

	/**
	 * The key of a pair of a family and a task.
	 */
	private key(family: ReviewFamily, taskId: string): string {
		return `${taskId} ${family}`;
	}
}
