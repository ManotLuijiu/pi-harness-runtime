/**
 * Who wrote the files of a review.
 *
 * A review is worth something when the reviewer did not write the code it
 * reviews. The harness therefore knows the families that wrote the files
 * of the scope: the family of the session that wrote the task, and the
 * families of the workers of another vendor that contributed edits.
 *
 * The knowledge is not perfect, and the harness says so. A family that is
 * not known does not become an author: it becomes an unknown, and a
 * review without a known author is a second opinion with an unverified
 * independence, not an independent review.
 *
 * The registry is local: it holds the names of the files and the names of
 * the families, and it holds no content of the user.
 */

import {
	existsSync,
	mkdirSync,
	openSync,
	closeSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ConsultTarget } from "../types.ts";

/**
 * The families of the harness.
 *
 * The family of a worker is the name of the worker: the CLI of the vendor
 * is the family. The family of the session is the model family of the
 * session, for example "minimax".
 */
export type ReviewFamily = string;

/**
 * The time a session waits for the lock of the registry.
 *
 * The wait is long enough for the write of another session to end, and
 * short enough that a session does not wait for a lock that will never
 * be released.
 */
const LOCK_WAIT_MS = 2000;

/**
 * The state of the registry.
 */
interface RegistryState {
	/** The families that wrote every file that is known. */
	files: Record<string, ReviewFamily[]>;
	/**
	 * The families that worked on a task.
	 *
	 * The family of the session is read at the moment of the review, and
	 * a session that switches its model between the writing and the
	 * review would lose the family that wrote the code. The registry
	 * therefore remembers the families of every task that was worked on.
	 */
	tasks: Record<string, ReviewFamily[]>;
}

/**
 * The independence of a review.
 */
export type IndependenceStatus = "independent" | "same-family" | "unverified";

/**
 * The decision about the independence of a review.
 */
export interface IndependenceDecision {
	/** May the review run? */
	allowed: boolean;
	/** The independence of the review. */
	independence: IndependenceStatus;
	/** The families that are known to have written the scope. */
	authors: ReviewFamily[];
	/** The reason of the decision. */
	reason: string;
}

/**
 * Decide whether a reviewer may review a scope.
 *
 * A reviewer that is a known author of the scope may not review it: the
 * answer of a reviewer about its own code is not a second pair of eyes.
 * A scope without a known author may be reviewed, but the review is a
 * second opinion with an unverified independence.
 */
export function decideIndependence(options: {
	reviewer: ReviewFamily;
	authors: readonly ReviewFamily[];
	/**
	 * The files of the scope whose author is unknown.
	 *
	 * A file without a known author may have been written by the family
	 * of the reviewer, so the independence of such a review cannot be
	 * verified. The plan asks for that limitation to be visible.
	 */
	uncovered?: readonly string[];
	/**
	 * Is the registry of the authorship incomplete?
	 *
	 * A registry that lost a write does not hold every author: the
	 * authorship of a file that an outside worker wrote may be unknown
	 * to this session. The independence of a review of such a scope
	 * cannot be verified.
	 */
	incomplete?: boolean;
}): IndependenceDecision {
	const authors = [...new Set(options.authors.filter((family) => family.length > 0))];
	if (authors.includes(options.reviewer)) {
		return {
			allowed: false,
			independence: "same-family",
			authors,
			reason: `the ${options.reviewer} worker is a known author of the scope, so it may not review it`,
		};
	}
	if (options.incomplete) {
		return {
			allowed: true,
			independence: "unverified",
			authors,
			reason:
				"the registry of the authorship could not be written, so the authors of the scope are not fully known and the review is a second opinion with an unverified independence",
		};
	}
	if (authors.length === 0) {
		return {
			allowed: true,
			independence: "unverified",
			authors,
			reason:
				"the authorship of the scope is unknown, so the review is a second opinion with an unverified independence",
		};
	}
	const uncovered = options.uncovered ?? [];
	if (uncovered.length > 0) {
		// The authorship of a part of the scope is unknown: the review is
		// a second opinion, and its independence is not verified.
		return {
			allowed: true,
			independence: "unverified",
			authors,
			reason: `the author of ${uncovered.length} file(s) of the scope is unknown (${uncovered
				.slice(0, 5)
				.join(", ")}), so the review is a second opinion with an unverified independence`,
		};
	}
	return {
		allowed: true,
		independence: "independent",
		authors,
		reason: `the authors of the scope are ${authors.join(", ")}`,
	};
}

/**
 * The families of the reviewers.
 *
 * The family of a reviewer is the vendor of its CLI: the CLI of Codex is
 * the CLI of OpenAI, and the CLI of Claude is the CLI of Anthropic. A
 * session of the same vendor does not review itself through the CLI of
 * that vendor.
 */
export const REVIEWER_FAMILIES: Record<ConsultTarget, string> = {
	codex: "openai",
	claude: "anthropic",
};

/**
 * The family of the provider of a model.
 *
 * The provider of a model is its vendor. The provider of Codex is OpenAI
 * too, so it names the same family.
 */
export function familyOfProvider(
	provider: string | null | undefined,
): string | undefined {
	if (typeof provider !== "string") return undefined;
	const name = provider.trim().toLowerCase();
	if (name.length === 0) return undefined;
	if (name === "openai-codex") return "openai";
	return name;
}

/**
 * Merge two maps of families.
 *
 * The families of a key are the families of both maps: a write that
 * another session recorded is not lost by a write of this session.
 */
function mergeFamilies(
	left: Record<string, ReviewFamily[]>,
	right: Record<string, ReviewFamily[]>,
): Record<string, ReviewFamily[]> {
	const merged: Record<string, ReviewFamily[]> = { ...left };
	for (const [key, families] of Object.entries(right)) {
		const all = new Set([...(merged[key] ?? []), ...families]);
		merged[key] = [...all].sort((a, b) => a.localeCompare(b));
	}
	return merged;
}

/**
 * The key of a file in the registry.
 *
 * A file is written in a workspace and in a task: the same path in
 * another workspace is another file, and a worker that wrote it there
 * did not write the file of this review. The registry therefore names
 * the workspace and the task with the path.
 */
function fileKey(
	path: string,
	context?: { workspace?: string; taskId?: string },
): string {
	const workspace = context?.workspace ?? "";
	const taskId = context?.taskId ?? "";
	return `${workspace}::${taskId}::${path}`;
}

/**
 * The registry of the authorship.
 *
 * The registry names the families that wrote the files. It is written
 * once per change and read by every review, so a review knows who worked
 * on the code it reviews.
 */
export class AuthorshipRegistry {
	/** The file of the registry. */
	private readonly path: string;
	/** The state in memory, read once. */
	private state?: RegistryState;
	/**
	 * Was a write of the registry lost?
	 *
	 * A registry that could not be written does not hold every author:
	 * the authorship that was recorded in it is known to this session,
	 * but the other sessions of the machine do not see it. A review
	 * that trusts such a registry alone claims an independence it
	 * cannot prove.
	 */
	private incomplete = false;

	constructor(root: string) {
		this.path = join(root, "agent-authors.json");
	}

	/**
	 * The state of the registry.
	 */
	private read(): RegistryState {
		if (this.state) return this.state;
		if (!existsSync(this.path)) {
			this.state = { files: {}, tasks: {} };
			return this.state;
		}
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8")) as RegistryState;
			this.state = {
				files:
					parsed && typeof parsed.files === "object" && parsed.files
						? (parsed.files as Record<string, ReviewFamily[]>)
						: {},
				// A registry that was written before the tasks were known
				// still reads: the missing part is an empty map.
				tasks:
					parsed && typeof parsed.tasks === "object" && parsed.tasks
						? (parsed.tasks as Record<string, ReviewFamily[]>)
						: {},
			};
		} catch {
			this.state = { files: {}, tasks: {} };
		}
		return this.state;
	}

	/**
	 * Hold the lock of the registry.
	 *
	 * The lock is a file that only one session can create. A session
	 * that cannot take the lock waits for the other one. A lock whose
	 * owner is gone is an abandoned lock: it is removed, because the
	 * session that held it will never release it.
	 *
	 * The lock is not taken by force: a session that waits too long does
	 * not write, because a write without the lock loses the authorship
	 * of the session that holds it.
	 */
	private holdLock(): (() => void) | null {
		const path = `${this.path}.lock`;
		const waited = 100;
		for (let attempt = 0; attempt < waited; attempt++) {
			try {
				const handle = openSync(path, "wx");
				// The lock holds the pid of its owner: a session that
				// died while it held the lock leaves it behind, and a
				// later session has to be able to tell that the owner
				// is gone.
				writeFileSync(handle, `${process.pid}\n`, "utf8");
				closeSync(handle);
				return () => {
					try {
						unlinkSync(path);
					} catch {
						// The lock of another session is not ours to
						// remove.
					}
				};
			} catch {
				// The lock is held by another session.
			}
			// The owner of the lock may be gone: a session that died
			// while it held the lock leaves it behind, and every later
			// write would wait for it forever.
			if (this.lockIsAbandoned(path)) {
				try {
					unlinkSync(path);
				} catch {
					// Another session removed it first.
				}
				continue;
			}
			sleep(LOCK_WAIT_MS / waited);
		}
		return null;
	}

	/**
	 * Is the lock of the registry held by a session that is gone?
	 *
	 * The lock holds the pid of its owner. A pid that no process holds
	 * any more cannot release the lock, so the lock is abandoned. A lock
	 * that holds no pid belongs to a session that is not known: it is
	 * abandoned when it is older than the whole wait, because a session
	 * holds the lock only for the time of one write.
	 */
	private lockIsAbandoned(path: string): boolean {
		let owner: string;
		try {
			owner = readFileSync(path, "utf8").trim();
		} catch {
			// The lock is gone already: it is not abandoned, it is free.
			return false;
		}
		const pid = Number.parseInt(owner, 10);
		if (!Number.isInteger(pid) || pid <= 0) {
			// The owner is not known: the lock is abandoned when it is
			// older than the time a session may hold it.
			try {
				const age = Date.now() - statSync(path).mtimeMs;
				return age > LOCK_WAIT_MS;
			} catch {
				return false;
			}
		}
		try {
			// A signal of 0 asks the process whether it exists, and it
			// changes nothing.
			process.kill(pid, 0);
			return false;
		} catch (error) {
			// The process does not exist: the lock is abandoned. A
			// signal that the process may not receive is a permission
			// problem and not an abandoned lock.
			return (error as { code?: string }).code === "ESRCH";
		}
	}

	/**
	 * Write the state of the registry.
	 *
	 * The state on the disk is read again before it is written: another
	 * session of the same machine may have written the registry in the
	 * meantime, and a write that replaces its entries loses the
	 * authorship that the other session recorded.
	 */
	private write(state: RegistryState): void {
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			// The state is read and written under a lock: two sessions of
			// the same machine would otherwise read the same state, add
			// their authors and write it back, and the second write would
			// lose the authors of the first.
			const released = this.holdLock();
			if (!released) {
				// The lock of another session could not be taken: the
				// state is not written, because a write without the lock
				// loses the authorship of the session that holds it. The
				// authorship stays in the memory of this session, and
				// the registry says that it is not complete.
				this.incomplete = true;
				this.state = this.mergedWithDisk(state);
				return;
			}
			try {
				const onDisk = this.readFromDisk();
				const merged: RegistryState = {
					files: mergeFamilies(onDisk.files, state.files),
					tasks: mergeFamilies(onDisk.tasks, state.tasks),
				};
				this.state = merged;
				// The write is atomic: a reader never reads half a file.
				const temporary = `${this.path}.${process.pid}.tmp`;
				writeFileSync(
					temporary,
					`${JSON.stringify(merged, null, 2)}\n`,
					"utf8",
				);
				renameSync(temporary, this.path);
				// The write holds the authorship that a failed write
				// lost: the registry is complete again.
				this.incomplete = false;
			} finally {
				released();
			}
		} catch {
			// A registry that cannot be written is a registry that is not
			// known: the reviews that follow say that their independence
			// is unverified. The authorship that the write carried stays
			// in the memory of this session, and the disk keeps what it
			// held.
			this.incomplete = true;
			this.state = this.mergedWithDisk(state);
		}
	}

	/**
	 * The state of the disk with the authorship of this session.
	 */
	private mergedWithDisk(state: RegistryState): RegistryState {
		const onDisk = this.readFromDisk();
		return {
			files: mergeFamilies(onDisk.files, state.files),
			tasks: mergeFamilies(onDisk.tasks, state.tasks),
		};
	}

	/**
	 * Is the registry complete?
	 *
	 * A registry that lost a write does not hold every author: the
	 * authorship that was recorded is known to this session, but the
	 * other sessions of the machine do not see it. A review of a scope
	 * whose authorship is not fully known is a second opinion with an
	 * unverified independence.
	 */
	isComplete(): boolean {
		return !this.incomplete;
	}

	/**
	 * The state that is known: the disk and the memory.
	 *
	 * The memory holds the authorship that a failed write could not
	 * store. A record that the disk does not hold is still known to
	 * this session, and a review that does not see it may let a
	 * reviewer of that family review its own code.
	 */
	private knownState(): RegistryState {
		const onDisk = this.readFromDisk();
		if (!this.state) return onDisk;
		return {
			files: mergeFamilies(onDisk.files, this.state.files),
			tasks: mergeFamilies(onDisk.tasks, this.state.tasks),
		};
	}

	/**
	 * The state of the registry on the disk, without the memory.
	 */
	private readFromDisk(): RegistryState {
		if (!existsSync(this.path)) return { files: {}, tasks: {} };
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8")) as RegistryState;
			return {
				files:
					parsed && typeof parsed.files === "object" && parsed.files
						? (parsed.files as Record<string, ReviewFamily[]>)
						: {},
				tasks:
					parsed && typeof parsed.tasks === "object" && parsed.tasks
						? (parsed.tasks as Record<string, ReviewFamily[]>)
						: {},
			};
		} catch {
			return { files: {}, tasks: {} };
		}
	}

	/**
	 * Record that a family worked on a task.
	 *
	 * The family of the session is a fact of the session, not of a
	 * request: it is recorded when the session asks for a review, so a
	 * session that switches its model keeps the family that wrote the
	 * code in the authors of the task.
	 */
	noteTask(taskId: string, family: ReviewFamily): void {
		if (!family || !taskId) return;
		const state = this.read();
		const families = new Set(state.tasks[taskId] ?? []);
		families.add(family);
		this.write({
			files: { ...state.files },
			tasks: {
				...state.tasks,
				[taskId]: [...families].sort((a, b) => a.localeCompare(b)),
			},
		});
	}

	/**
	 * The families that worked on a task.
	 */
	taskFamilies(taskId: string): ReviewFamily[] {
		// The state is read from the disk: another session of the same
		// machine may have written the registry in the meantime, and a
		// review that does not see it does not know its authors. The
		// memory of this session is added to it: a write that failed
		// keeps its authorship here and nowhere else.
		const state = this.knownState();
		return [...(state.tasks[taskId] ?? [])].sort((a, b) => a.localeCompare(b));
	}

	/**
	 * Record that a family wrote files.
	 *
	 * The family of a worker is also an author of the task it wrote
	 * for: the file it wrote may be renamed before it is staged, and
	 * the path of the file it wrote is then no path of the task. The
	 * task keeps the family, so a review of the task does not go to the
	 * family that worked on it.
	 */
	note(
		family: ReviewFamily,
		files: readonly string[],
		context?: { workspace?: string; taskId?: string },
	): void {
		if (!family) return;
		const state = this.read();
		const next: RegistryState = {
			files: { ...state.files },
			tasks: { ...state.tasks },
		};
		for (const file of files) {
			if (!file) continue;
			const key = fileKey(file, context);
			const families = new Set(next.files[key] ?? []);
			families.add(family);
			next.files[key] = [...families].sort((a, b) => a.localeCompare(b));
		}
		const taskId = context?.taskId;
		if (taskId) {
			const families = new Set(next.tasks[taskId] ?? []);
			families.add(family);
			next.tasks[taskId] = [...families].sort((a, b) => a.localeCompare(b));
		}
		this.write(next);
	}

	/**
	 * The families that are known to have written every file of a set.
	 *
	 * The answer is a map: a file without an entry has no known author,
	 * and the review of a scope that holds such a file is a second
	 * opinion with an unverified independence.
	 */
	authorsByFile(
		files: readonly string[],
		context?: { workspace?: string; taskId?: string },
	): Map<string, ReviewFamily[]> {
		const state = this.knownState();
		const byFile = new Map<string, ReviewFamily[]>();
		for (const file of files) {
			const keys = [
				fileKey(file, context),
				fileKey(file, { workspace: context?.workspace }),
				fileKey(file),
			];
			const families = new Set<ReviewFamily>();
			for (const key of keys) {
				for (const family of state.files[key] ?? []) families.add(family);
			}
			if (families.size > 0) byFile.set(file, [...families].sort((a, b) => a.localeCompare(b)));
		}
		return byFile;
	}

	/**
	 * The families that are known to have written the files.
	 */
	authorsOf(
		files: readonly string[],
		context?: { workspace?: string; taskId?: string },
	): ReviewFamily[] {
		// The state is read from the disk: another session of the same
		// machine may have written the registry in the meantime, and a
		// review that does not see it does not know its authors. The
		// memory of this session is added to it: a write that failed
		// keeps its authorship here and nowhere else.
		const state = this.knownState();
		const families = new Set<ReviewFamily>();
		for (const file of files) {
			// The file of this workspace and this task, and the file of
			// this workspace whose task was not known when it was
			// written: a write of another workspace is a write of another
			// file.
			const keys = [
				fileKey(file, context),
				fileKey(file, { workspace: context?.workspace }),
				// A write whose workspace was not known is a write of
				// the path: the review that reads it is refused rather
				// than allowed, and a refusal is the safe side.
				fileKey(file),
			];
			for (const key of keys) {
				for (const family of state.files[key] ?? []) families.add(family);
			}
		}
		return [...families].sort((a, b) => a.localeCompare(b));
	}
}

/**
 * Wait a moment.
 *
 * The wait is short and bounded: the lock of the registry is not worth
 * a long wait.
 */
function sleep(ms: number): void {
	const shared = new SharedArrayBuffer(4);
	Atomics.wait(new Int32Array(shared), 0, 0, ms);
}
