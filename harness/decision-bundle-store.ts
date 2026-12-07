/**
 * The durable state of the decisions of a session.
 *
 * The state of a bundle (which decision was dispatched, which one was
 * acknowledged and when the window of the owner ends) has to survive a
 * reload of the harness: a decision that was dispatched must never be
 * dispatched again, and the window of the owner must not start again.
 *
 * The store is a plain file per session under the directory of the harness.
 * A file that cannot be read or written never breaks the work: the session
 * keeps its state in the memory and the run continues.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFileSync } from "../packages/cookie-sanitizer/dist/index.js";
import type {
	DecisionBundlePersistedState,
	DecisionBundlePersistence,
} from "./decision-bundle.ts";

/** The root of the state of the decisions. */
export const DEFAULT_DECISION_STATE_ROOT = join(
	homedir(),
	".pi-harness-runtime",
);

/** The directory that holds the state of the decisions. */
export const DEFAULT_DECISION_STATE_DIR = join(
	DEFAULT_DECISION_STATE_ROOT,
	"decision-bundles",
);

/**
 * The name of the file of a session.
 *
 * The id of a session may hold any character, so the name is a hash of it:
 * the name is short, it is safe and it is stable for the same session.
 */
export function decisionStateFileName(sessionId: string): string {
	const digest = createHash("sha256").update(sessionId).digest("hex");
	return `${digest.slice(0, 32)}.json`;
}

/** Read a JSON file, or nothing when it cannot be read. */
function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

/**
 * The durable state of the decisions.
 *
 * The write is atomic: the file is renamed over its target, so a reader
 * never sees a half written state.
 */
export class DecisionBundleStore implements DecisionBundlePersistence {
	/** The directory that holds the files of the sessions. */
	private readonly directory: string;

	constructor(root: string = DEFAULT_DECISION_STATE_ROOT) {
		this.directory = join(root, "decision-bundles");
	}

	/** The path of the file of a session. */
	pathOf(sessionId: string): string {
		return join(this.directory, decisionStateFileName(sessionId));
	}

	/**
	 * The state of the session, when it is known.
	 *
	 * A file that is broken or that holds another shape is not state: the
	 * session starts over rather than failing.
	 */
	load(sessionId: string): DecisionBundlePersistedState | undefined {
		const state = readJson<DecisionBundlePersistedState>(
			this.pathOf(sessionId),
		);
		if (!state) return undefined;
		if (!Number.isFinite(state.generation)) return undefined;
		if (!Array.isArray(state.dispatched)) return undefined;
		if (!Array.isArray(state.acknowledged)) return undefined;
		if (!Array.isArray(state.failed)) return undefined;
		return {
			generation: state.generation,
			dispatched: state.dispatched.filter((id) => typeof id === "string"),
			acknowledged: state.acknowledged.filter((id) => typeof id === "string"),
			failed: state.failed.filter((id) => typeof id === "string"),
			deadlines: state.deadlines ?? {},
		};
	}

	/** The state of the session is kept. */
	save(sessionId: string, state: DecisionBundlePersistedState): void {
		try {
			atomicWriteFileSync(
				this.pathOf(sessionId),
				JSON.stringify(state, null, 2),
			);
		} catch {
			// A state that cannot be kept is not a reason to stop the work:
			// the session keeps its state in the memory.
		}
	}
}
