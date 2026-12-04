/**
 * The ownership of a request.
 *
 * A request is owned by the session that runs it and by a token that
 * belongs to that request alone. The number of the request is a counter:
 * it is a number that a human can read, and it starts again at zero in
 * every process.
 *
 * The counter alone cannot own a queued advisory. An advisory waits in
 * the queue of the next turn, and the session file keeps it: when the
 * session is resumed, the advisory of a request that nobody asks for any
 * more comes back. The counter of the new process is the counter of the
 * old one, so an advisory of an old request survives a comparison of
 * counters that happen to be equal.
 *
 * The token is minted per request with a random suffix, so two requests
 * of two processes never share one. It is persisted with the session, so
 * a session that is resumed restores the owner of the request that was
 * running, instead of inferring it from a number that starts again at
 * zero. A session that is not restored owns nothing of the old one.
 *
 * The state holds an id, a token and a number. It never holds the text
 * of a request and never holds a credential.
 */

import { randomBytes } from "node:crypto";
import {
	existsSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFileSync } from "../packages/cookie-sanitizer/dist/index.js";

/**
 * The owner of a request.
 *
 * Every field is optional: a field that is not known is unknown, and
 * unknown is not a difference. Two owners differ only when a field that
 * both of them know says so.
 */
export interface IntakeOwner {
	/** The session that runs the request. */
	session?: string | undefined;
	/** The token of the request: it belongs to that request alone. */
	request?: string | undefined;
	/** The number of the request: a counter, never an identity. */
	generation?: number | undefined;
}

/**
 * The directory the owners of the requests live in.
 *
 * The directory is resolved when it is used and not when the module is
 * loaded: a process that changes its home directory after the module is
 * loaded (a test of the store, for example) must not write into the
 * store of another home directory. The variable PI_INTAKE_OWNER_DIR names
 * the directory of the store, so a test of the store never touches the
 * store of the machine.
 */
export function intakeOwnerDirectory(): string {
	const override = process.env.PI_INTAKE_OWNER_DIR;
	if (override) return override;
	return join(homedir(), ".pi-harness-runtime", "intake-ownership");
}

/** The number of sessions the record keeps. The older ones are pruned. */
export const MAX_OWNER_FILES = 50;

/**
 * A token for a request.
 *
 * The number of the request is part of the token, so a human can read
 * which request it belongs to, and the random part is what makes it
 * unique: two processes never mint the same one.
 */
export function mintRequestToken(generation: number): string {
	return `${generation}-${randomBytes(8).toString("hex")}`;
}

/**
 * Do the two owners tell of different requests?
 *
 * A field that only one of them knows is unknown, and unknown is not a
 * difference: an advisory of an older version carries no token, and it
 * is not removed because of that alone.
 */
export function ownersDiffer(left: IntakeOwner, right: IntakeOwner): boolean {
	if (
		left.session !== undefined &&
		right.session !== undefined &&
		left.session !== right.session
	) {
		return true;
	}
	if (
		left.request !== undefined &&
		right.request !== undefined &&
		left.request !== right.request
	) {
		return true;
	}
	if (
		left.generation !== undefined &&
		right.generation !== undefined &&
		left.generation !== right.generation
	) {
		return true;
	}
	return false;
}

/**
 * The name of the file that holds the owner of a session.
 */
export function ownerFileName(session: string): string {
	const safe = session.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
	return `${safe}.json`;
}

/**
 * The owner that a session carried.
 *
 * `undefined` is an unknown owner: the session never carried one, or the
 * file could not be read. An unknown owner owns nothing, and the owner
 * of the request that runs now is minted afresh.
 */
export function readIntakeOwner(session: string): IntakeOwner | undefined {
	if (!session) return undefined;
	const file = join(intakeOwnerDirectory(), ownerFileName(session));
	try {
		if (!existsSync(file)) return undefined;
		return decodeOwner(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		// The file could not be read: the owner is unknown, and an unknown
		// owner is not a difference that removes a message.
		return undefined;
	}
}

/**
 * Decode the owner that a file carries.
 *
 * The file is written by the harness, but it is read back from the disk,
 * so its shape is decoded and not assumed: a field that does not have the
 * shape of the owner is not part of the owner.
 */
function decodeOwner(value: unknown): IntakeOwner | undefined {
	if (!isRecord(value)) return undefined;
	const owner: IntakeOwner = {};
	const session = value.session;
	const request = value.request;
	const generation = value.generation;
	if (typeof session === "string" && session) owner.session = session;
	if (typeof request === "string" && request) owner.request = request;
	if (typeof generation === "number" && Number.isFinite(generation)) {
		owner.generation = generation;
	}
	if (!owner.session && !owner.request && owner.generation === undefined) {
		return undefined;
	}
	return owner;
}

/**
 * Is the value a record of fields?
 *
 * The owner is read back from the disk, so the value that comes from the
 * parser is unknown and its fields are checked one by one.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Keep the owner of a session.
 *
 * The write is atomic: the file is written beside the old one and moved
 * into its place, so a process that stops in the middle never leaves a
 * half-written owner behind.
 */
export function writeIntakeOwner(owner: IntakeOwner): void {
	if (!owner.session) return;
	try {
		const file = join(intakeOwnerDirectory(), ownerFileName(owner.session));
		atomicWriteFileSync(
			file,
			JSON.stringify({
				session: owner.session,
				request: owner.request ?? null,
				generation: owner.generation ?? null,
				updatedAt: new Date().toISOString(),
			}),
		);
		pruneOwnerFiles();
	} catch {
		// The owner could not be kept: the request keeps the owner it has
		// in memory, and a session that is resumed starts with an unknown
		// owner rather than with a wrong one.
	}
}

/**
 * Keep the record of the owners bounded.
 *
 * The record holds one file per session. A session that is old is not
 * resumed any more, and its owner is of no use.
 */
function pruneOwnerFiles(): void {
	try {
		const files = readdirSync(intakeOwnerDirectory()).filter((name) =>
			name.endsWith(".json"),
		);
		if (files.length <= MAX_OWNER_FILES) return;
		const dated = files
			.map((name) => {
				const file = join(intakeOwnerDirectory(), name);
				let changed = 0;
				try {
					changed = statSync(file).mtimeMs;
				} catch {
					changed = 0;
				}
				return { file, changed };
			})
			.sort((left, right) => right.changed - left.changed);
		for (const entry of dated.slice(MAX_OWNER_FILES)) {
			try {
				rmSync(entry.file, { force: true });
			} catch {
				// The file stays: a file that cannot be removed is not a
				// reason to fail the request that is running.
			}
		}
	} catch {
		// The directory cannot be read: nothing is pruned.
	}
}
