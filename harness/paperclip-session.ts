/**
 * Which tasks of Paperclip belong to this session?
 *
 * Several Pi sessions run at the same time, in different projects. A task
 * may start only in the folder of its own project, and only one session may
 * take it.
 *
 * The owner writes the folder of each Paperclip project into
 * ~/.pi-harness-runtime/paperclip-projects.json:
 *
 *   { "<id of the Paperclip project>": "/home/me/my-app" }
 *
 * A project that is not in the file is served by nobody, and so is a task
 * without a project.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { acquireLock } from "../packages/plan-handoff/dist/lock.js";

/** How long to wait for another session. The wait blocks, so it is short. */
const LOCK_WAIT_MS = 50;

/** The projects whose folder holds this workspace. */
export function projectsOfWorkspace(
	folders: Record<string, unknown>,
	workspace: string,
): string[] {
	const here = realpathSync(workspace);
	return Object.entries(folders)
		.filter(([, folder]) => {
			if (typeof folder !== "string" || !existsSync(folder)) return false;
			const root = realpathSync(folder);
			return here === root || here.startsWith(root.endsWith(sep) ? root : root + sep);
		})
		.map(([project]) => project);
}

export interface PaperclipSessionOptions {
	/** ~/.pi-harness-runtime */
	runtimeDir: string;
	/** The folder of this session. */
	workspace: () => string;
	log: (message: string) => void;
}

/** The projects of this session, and the lock for taking one of their tasks. */
export class PaperclipSession {
	private readonly options: PaperclipSessionOptions;
	private lastProblem = "";

	constructor(options: PaperclipSessionOptions) {
		this.options = options;
	}

	/** Read again for each poll, so a change of the file needs no restart. */
	projects(): string[] {
		const file = join(this.options.runtimeDir, "paperclip-projects.json");
		try {
			if (!existsSync(file)) {
				this.problem(`no task is taken: ${file} does not exist`);
				return [];
			}
			const folders: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (typeof folders !== "object" || folders === null || Array.isArray(folders)) {
				throw new Error("the file has to map project ids to folders");
			}
			const projects = projectsOfWorkspace(
				folders as Record<string, unknown>,
				this.options.workspace(),
			);
			this.problem(projects.length === 0 ? "no task is taken: no Paperclip project names this folder" : "");
			return projects;
		} catch (error) {
			this.problem(`no task is taken: ${file} cannot be used: ${String(error)}`);
			return [];
		}
	}

	/**
	 * Keep the other sessions of this machine away while a task is taken.
	 *
	 * The lock is held for the few requests of one task and never while the
	 * session waits or works. The lock of a session that crashed is free.
	 *
	 * @returns the function that ends it, or undefined when the lock is not
	 *   free
	 */
	reserve(project: string): (() => void) | undefined {
		const name = createHash("sha256").update(project).digest("hex").slice(0, 32);
		try {
			const lock = acquireLock(join(this.options.runtimeDir, "paperclip-sessions", name), {
				timeoutMs: LOCK_WAIT_MS,
				label: "Paperclip project",
			});
			return () => lock.release();
		} catch (error) {
			// Usually another session takes a task now. The error says so, or
			// names the folder that cannot be written.
			this.options.log(`no task of the project ${project} is taken now: ${String(error)}`);
			return undefined;
		}
	}

	/** Every poll would repeat the same line, so only a change is written. */
	private problem(message: string): void {
		if (message && message !== this.lastProblem) this.options.log(message);
		this.lastProblem = message;
	}
}
