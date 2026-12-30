/**
 * The identity of the task of a session.
 *
 * The ledger of the validation runs lives outside the repository and is
 * shared by every session of the machine, while the ids of the items are
 * session-local: the run 42 of one session and the run 42 of another
 * session are two different runs. A run is therefore evidence of the work
 * of a task only when it names the task it belongs to.
 *
 * The recorder of the runs runs in the shell of the agent, and the shell
 * knows nothing about the session that runs it. The harness publishes the
 * identity of its task here, and the recorder reads it.
 *
 * The file is keyed by the workspace, so two workspaces never share an
 * identity and the recorder of one workspace never reads the identity of
 * another one.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The identity of the task of a session. */
export interface TaskIdentity {
	/** The workspace the task works in. */
	workspace: string;
	/** The session that runs the task. */
	sessionId: string;
	/** The workflow the task belongs to. */
	workflowId: string;
}

/**
 * The home of the machine.
 *
 * The environment comes first: a runtime that caches the home of the
 * process would otherwise ignore the home that a caller named.
 *
 * @returns {string}
 */
function homeOf(): string {
	const named = process.env.HOME;
	if (typeof named === "string" && named !== "") return named;
	return homedir();
}

/**
 * The directory the identity files live in.
 *
 * The directory is resolved when it is needed and not when the module is
 * loaded: a test that moves the home of the machine expects the file to
 * follow it.
 *
 * @returns {string}
 */
export function taskIdentityDir(): string {
	return join(homeOf(), ".pi-harness-runtime", "logs", "task-identity");
}

/**
 * The path of the identity of a workspace.
 *
 * @param {string} workspace
 * @returns {string}
 */
export function taskIdentityPath(workspace: string): string {
	const key = createHash("sha256").update(workspace).digest("hex").slice(0, 32);
	return join(taskIdentityDir(), `${key}.json`);
}

/**
 * Publish the identity of the task of the session.
 *
 * A file that cannot be written is a missing identity: the run that
 * names no identity is no evidence, and nothing else breaks.
 *
 * @param {TaskIdentity} identity
 * @returns {boolean} Whether the identity was published.
 */
export function writeTaskIdentity(identity: TaskIdentity): boolean {
	if (
		typeof identity?.workspace !== "string" ||
		identity.workspace === "" ||
		typeof identity.sessionId !== "string" ||
		identity.sessionId === "" ||
		typeof identity.workflowId !== "string" ||
		identity.workflowId === ""
	) {
		return false;
	}
	try {
		mkdirSync(taskIdentityDir(), { recursive: true });
		const path = taskIdentityPath(identity.workspace);
		const temporary = `${path}.${process.pid}.tmp`;
		writeFileSync(
			temporary,
			`${JSON.stringify({ ...identity, at: new Date().toISOString() })}\n`,
			"utf-8",
		);
		renameSync(temporary, path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Read the identity that the harness published for a workspace.
 *
 * A file that cannot be read, a file of another workspace and a file that
 * names no session are all the same thing: no identity.
 *
 * @param {string} workspace
 * @returns {TaskIdentity | undefined}
 */
export function readTaskIdentity(
	workspace: string,
): TaskIdentity | undefined {
	if (typeof workspace !== "string" || workspace === "") return undefined;
	try {
		const path = taskIdentityPath(workspace);
		if (!existsSync(path)) return undefined;
		const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
		if (!raw || typeof raw !== "object") return undefined;
		const record = raw as Record<string, unknown>;
		const named = record.workspace;
		const session = record.sessionId;
		const workflow = record.workflowId;
		if (typeof named !== "string" || named !== workspace) return undefined;
		if (typeof session !== "string" || session === "") return undefined;
		if (typeof workflow !== "string" || workflow === "") return undefined;
		return { workspace: named, sessionId: session, workflowId: workflow };
	} catch {
		return undefined;
	}
}
